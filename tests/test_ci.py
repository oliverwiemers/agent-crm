from __future__ import annotations

from pathlib import Path
import re
from typing import Dict, List
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "verify.yml"
PR_TEMPLATE_PATH = REPO_ROOT / ".github" / "pull_request_template.md"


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


if __name__ == "__main__":
    unittest.main()
