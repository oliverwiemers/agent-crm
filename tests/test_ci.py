from __future__ import annotations

import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Dict, List
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "verify.yml"
PR_TEMPLATE_PATH = REPO_ROOT / ".github" / "pull_request_template.md"
MUTATION_CHECK_PATH = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "mutation-check.sh"
MUTANT_SHARD_COUNT = 3


def _extract_top_level_jobs(workflow_text: str) -> Dict[str, str]:
    """Extract raw text blocks for each job under top-level `jobs:` (no PyYAML)."""
    m = re.search(r"^jobs:\s*$", workflow_text, re.MULTILINE)
    if not m:
        return {}
    rest = workflow_text[m.end() :]
    jobs: Dict[str, str] = {}
    current_name: str | None = None
    buf: List[str] = []
    for line in rest.splitlines():
        if line and not line.startswith(" "):
            break
        job_match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if job_match:
            if current_name is not None:
                jobs[current_name] = "\n".join(buf)
            current_name = job_match.group(1)
            buf = [line]
        elif current_name is not None:
            buf.append(line)
    if current_name is not None:
        jobs[current_name] = "\n".join(buf)
    return jobs


def check_ci_files(workflow_text: str, template_text: str) -> List[str]:
    problems: List[str] = []

    on_match = re.search(r"^on:\s*\n((?:[ \t]+.*\n|\s*\n)*)", workflow_text, re.MULTILINE)
    on_block = on_match.group(1) if on_match else ""
    if not re.search(r"^\s+pull_request\s*:", on_block, re.MULTILINE):
        problems.append("Workflow must trigger on pull_request.")

    if not re.search(r"^concurrency:\s*\n(?:[ \t]+.*\n)*?[ \t]+cancel-in-progress:\s*true\s*$", workflow_text, re.MULTILINE):
        problems.append("Workflow must declare top-level concurrency with 'cancel-in-progress: true'.")

    jobs = _extract_top_level_jobs(workflow_text)
    for job_name, job_body in jobs.items():
        if not re.search(r"^\s+timeout-minutes:\s*\d+\s*$", job_body, re.MULTILINE):
            problems.append(f"Job '{job_name}' must set 'timeout-minutes'.")
    verify_job = jobs.get("verify", "")
    if not verify_job:
        problems.append("Workflow is missing the 'verify' job.")
    else:
        matrix_match = re.search(r"python-version:\s*\[([^\]]+)\]", verify_job)
        matrix_body = matrix_match.group(1) if matrix_match else ""
        if not re.search(r'["\']3\.9["\']', matrix_body):
            problems.append("verify job matrix must include Python \"3.9\".")
        if not re.search(r'["\']3\.15["\']', matrix_body):
            problems.append("verify job matrix must include Python \"3.15\".")
        if not re.search(r"^\s+run:\s*.*python -m unittest discover", verify_job, re.MULTILINE):
            problems.append("verify job must invoke 'python -m unittest discover'.")
        if not re.search(r"^\s+run:\s*.*verify-loop\.sh", verify_job, re.MULTILINE):
            problems.append("verify job must invoke 'verify-loop.sh'.")

        # Check upload-artifact step has if: always() in the same step block.
        steps = re.split(r"(?=^\s+-\s+name:)", verify_job, flags=re.MULTILINE)
        upload_steps = [s for s in steps if "actions/upload-artifact@" in s]
        if not upload_steps:
            problems.append("verify job must upload an evidence artifact with actions/upload-artifact.")
        elif not any(re.search(r"^\s+if:\s*always\(\)\s*$", s, re.MULTILINE) for s in upload_steps):
            problems.append("verify job upload-artifact step must specify 'if: always()'.")

    comment_job = jobs.get("evidence-comment", "")
    if not comment_job:
        problems.append("Workflow is missing the 'evidence-comment' job.")
    else:
        if not re.search(r"^\s+pull-requests:\s*write\s*$", comment_job, re.MULTILINE):
            problems.append("evidence-comment job must declare 'pull-requests: write'.")
        if "<!-- agent-crm-evidence -->" not in comment_job:
            problems.append("evidence-comment job must include sticky marker '<!-- agent-crm-evidence -->'.")
        if "github-actions[bot]" not in comment_job:
            problems.append("evidence-comment job must restrict sticky comment lookup to 'github-actions[bot]'.")

    if not re.search(r"^##\s+Evidence\s*$", template_text, re.MULTILINE):
        problems.append("PR template must contain a '## Evidence' heading.")
    if "all tasks PASS" in template_text:
        problems.append("PR template must not require 'all tasks PASS' (platform SKIPs are expected on Linux).")

    return problems


class CiConfigTest(unittest.TestCase):
    def test_workflow_and_pr_template_meet_contract(self) -> None:
        self.assertTrue(WORKFLOW_PATH.is_file(), f"Missing workflow file: {WORKFLOW_PATH}")
        self.assertTrue(PR_TEMPLATE_PATH.is_file(), f"Missing PR template: {PR_TEMPLATE_PATH}")
        problems = check_ci_files(
            WORKFLOW_PATH.read_text(encoding="utf-8"),
            PR_TEMPLATE_PATH.read_text(encoding="utf-8"),
        )
        if problems:
            self.fail("CI config validation failed:\n- " + "\n- ".join(problems))


def _list_mutants(shard: str | None, verify_timeout: str | None = None) -> "subprocess.CompletedProcess[str]":
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("MUTANT_SHARD", "MUTANT_LIST_ONLY", "MUTANT_VERIFY_TIMEOUT")
    }
    env["MUTANT_LIST_ONLY"] = "1"
    env["VERIFY_PYTHON"] = sys.executable
    if shard is not None:
        env["MUTANT_SHARD"] = shard
    if verify_timeout is not None:
        env["MUTANT_VERIFY_TIMEOUT"] = verify_timeout
    return subprocess.run(
        ["bash", str(MUTATION_CHECK_PATH)],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


class MutantShardTest(unittest.TestCase):
    def test_shards_partition_full_mutant_list(self) -> None:
        full_proc = _list_mutants(None)
        self.assertEqual(full_proc.returncode, 0, full_proc.stderr)
        full = full_proc.stdout.splitlines()
        self.assertTrue(full, "MUTANT_LIST_ONLY=1 printed no mutants")
        self.assertEqual(len(full), len(set(full)), "duplicate mutant names in full list")

        shards: List[List[str]] = []
        for k in range(1, MUTANT_SHARD_COUNT + 1):
            proc = _list_mutants(f"{k}/{MUTANT_SHARD_COUNT}")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            names = proc.stdout.splitlines()
            self.assertIn(f"shard {k}/{MUTANT_SHARD_COUNT}: {len(names)} of {len(full)} mutants", proc.stderr)
            self.assertEqual(names, full[k - 1 :: MUTANT_SHARD_COUNT])
            shards.append(names)

        for i in range(len(shards)):
            for j in range(i + 1, len(shards)):
                overlap = set(shards[i]) & set(shards[j])
                self.assertFalse(overlap, f"shards {i + 1} and {j + 1} overlap: {sorted(overlap)}")
        self.assertEqual(sorted(n for s in shards for n in s), sorted(full))

    def test_invalid_shard_exits_2(self) -> None:
        for raw in ("0/2", "3/2", "abc", "1/0", "1/3/3", "-1/3"):
            proc = _list_mutants(raw)
            self.assertEqual(proc.returncode, 2, f"MUTANT_SHARD={raw!r}: {proc.stderr}")
            self.assertIn("invalid MUTANT_SHARD", proc.stderr)
            self.assertEqual(proc.stdout, "")

    def test_invalid_verify_timeout_exits_2(self) -> None:
        for raw in ("0", "-1", "abc", "1.5", "010", " 5", "5s"):
            proc = _list_mutants(None, raw)
            self.assertEqual(proc.returncode, 2, f"MUTANT_VERIFY_TIMEOUT={raw!r}: {proc.stderr}")
            self.assertIn("invalid MUTANT_VERIFY_TIMEOUT", proc.stderr)
            self.assertEqual(proc.stdout, "")

    def test_valid_verify_timeout_accepted(self) -> None:
        for raw in ("", "1", "600", "3600"):
            proc = _list_mutants(None, raw)
            self.assertEqual(proc.returncode, 0, f"MUTANT_VERIFY_TIMEOUT={raw!r}: {proc.stderr}")
            self.assertTrue(proc.stdout.strip())

    def test_workflow_mutants_job_uses_three_shards_for_both_pythons(self) -> None:
        jobs = _extract_top_level_jobs(WORKFLOW_PATH.read_text(encoding="utf-8"))
        job = jobs.get("mutants", "")
        self.assertTrue(job, "Workflow is missing the 'mutants' job.")
        py = re.search(r"^\s+python-version:\s*\[([^\]]+)\]\s*$", job, re.MULTILINE)
        self.assertIsNotNone(py, "mutants job must define a python-version matrix")
        self.assertEqual(re.findall(r'["\']([^"\']+)["\']', py.group(1)), ["3.9", "3.15"])
        shard = re.search(r"^\s+shard:\s*\[([^\]]+)\]\s*$", job, re.MULTILINE)
        self.assertIsNotNone(shard, "mutants job must define a shard matrix")
        self.assertEqual([x.strip() for x in shard.group(1).split(",")], [str(k) for k in range(1, MUTANT_SHARD_COUNT + 1)])
        self.assertRegex(job, re.compile(r"^\s+MUTANT_SHARD:\s*\$\{\{\s*matrix\.shard\s*\}\}/" + str(MUTANT_SHARD_COUNT) + r"\s*$", re.MULTILINE))
        self.assertRegex(job, re.compile(r"^\s+name:\s*Mutation check.*\$\{\{\s*matrix\.shard\s*\}\}", re.MULTILINE))
        self.assertRegex(job, re.compile(r"^\s+timeout-minutes:\s*90\s*$", re.MULTILINE))


if __name__ == "__main__":
    unittest.main()
