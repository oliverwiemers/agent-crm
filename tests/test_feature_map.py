from __future__ import annotations

import importlib.util
from pathlib import Path
import re
import shutil
import sys
import tempfile
from types import ModuleType
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
FEATURES_DIR = REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "features"
EVIDENCE_REPORT_PATH = (
    REPO_ROOT / ".agents" / "skills" / "verify-agent-crm" / "scripts" / "evidence_report.py"
)

if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_docs  # noqa: E402


TASK_ID_RE = re.compile(r"^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_]*$")
REQUIRED_HEADERS = [
    "task",
    "an agent wants to",
    "command",
    "expected envelope",
    "proof step",
]


def _load_evidence_report_module() -> ModuleType:
    mod_name = "agent_crm_evidence_report_mod"
    if mod_name in sys.modules:
        return sys.modules[mod_name]
    spec = importlib.util.spec_from_file_location(mod_name, str(EVIDENCE_REPORT_PATH))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {EVIDENCE_REPORT_PATH}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod


def _parse_feature_table_strict(md_path: Path) -> Tuple[List[Dict[str, Any]], List[str]]:
    problems: List[str] = []
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()
    in_tasks = False
    header: Optional[List[str]] = None
    saw_separator = False
    rows: List[Dict[str, Any]] = []

    for lineno, line in enumerate(lines, start=1):
        if not in_tasks:
            if re.match(r"^## Tasks\s*$", line):
                in_tasks = True
            continue
        if re.match(r"^## ", line):
            break
        stripped = line.strip()
        if not (stripped.startswith("|") and stripped.endswith("|")):
            continue
        cells = [c.strip().replace(r"\|", "|") for c in re.split(r"(?<!\\)\|", stripped[1:-1])]
        if header is None:
            header = [c.lower() for c in cells]
            if header != REQUIRED_HEADERS:
                problems.append(
                    f"{md_path.name}:{lineno}: unexpected table header {header!r}; expected {REQUIRED_HEADERS!r}"
                )
            continue
        if not saw_separator and all(re.fullmatch(r":?-{3,}:?", c) for c in cells):
            saw_separator = True
            continue
        if len(cells) != 5:
            problems.append(f"{md_path.name}:{lineno}: expected 5 columns, got {len(cells)}")
            continue
        raw_task, wants_to, raw_cmd, expected_env, raw_proof = cells
        for col_name, col_val in zip(REQUIRED_HEADERS, cells):
            if not col_val.strip():
                problems.append(f"{md_path.name}:{lineno}: empty '{col_name}' cell")

        def strip_bt(s: str) -> str:
            s = s.strip()
            if len(s) >= 2 and s.startswith("`") and s.endswith("`") and s.count("`") == 2:
                return s[1:-1].strip()
            return s

        task_id = strip_bt(raw_task)
        cmd = strip_bt(raw_cmd)
        steps = [strip_bt(part) for part in raw_proof.split(",") if strip_bt(part)]
        if not task_id or not TASK_ID_RE.match(task_id):
            problems.append(
                f"{md_path.name}:{lineno}: invalid task ID {task_id!r} (expected '<feature>.<task>')"
            )
        if not steps:
            problems.append(f"{md_path.name}:{lineno}: task {task_id!r} has no proof steps")
        rows.append(
            {
                "file": md_path.name,
                "lineno": lineno,
                "task": task_id,
                "wants_to": wants_to,
                "command": cmd,
                "expected_envelope": expected_env,
                "proof_steps": steps,
            }
        )

    if not in_tasks:
        problems.append(f"{md_path.name}: missing '## Tasks' heading")
    elif not rows:
        problems.append(f"{md_path.name}: '## Tasks' table has no rows")
    return rows, problems


def check_feature_map(
    features_dir: Path,
    loop_steps: Sequence[str],
    commands: Dict[Tuple[str, ...], Any],
) -> List[str]:
    problems: List[str] = []
    if not features_dir.is_dir():
        return [f"Features directory does not exist: {features_dir}"]

    readme_path = features_dir / "README.md"
    feature_files = sorted(p for p in features_dir.glob("*.md") if p.name != "README.md")
    if not feature_files:
        return [f"No feature markdown files found in {features_dir}"]

    if not readme_path.is_file():
        problems.append(f"Missing index file: {readme_path}")
    else:
        readme_text = readme_path.read_text(encoding="utf-8")
        linked_files: Set[str] = set()
        for _lineno, block in test_docs._iter_markdown_blocks(readme_text):
            inline_targets, _refs = test_docs._scan_line_links(block)
            for target in inline_targets:
                path_part = target.split("#", 1)[0].split("?", 1)[0]
                if not path_part or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", path_part):
                    continue
                resolved = (features_dir / path_part).resolve()
                if resolved.parent == features_dir.resolve():
                    linked_files.add(resolved.name)
        for fpath in feature_files:
            if fpath.name not in linked_files:
                problems.append(
                    f"Feature file '{fpath.name}' is not linked from {readme_path.name}."
                )

    loop_step_set = set(loop_steps)
    cited_steps: Set[str] = set()
    seen_tasks: Dict[str, str] = {}
    all_rows: List[Dict[str, Any]] = []

    for fpath in feature_files:
        rows, file_problems = _parse_feature_table_strict(fpath)
        problems.extend(file_problems)
        for row in rows:
            tid = row["task"]
            if tid in seen_tasks:
                problems.append(
                    f"Duplicate task ID '{tid}' in {fpath.name} (already defined in {seen_tasks[tid]})."
                )
            else:
                seen_tasks[tid] = fpath.name
            for step in row["proof_steps"]:
                cited_steps.add(step)
                if step not in loop_step_set:
                    problems.append(
                        f"{fpath.name}:{row['lineno']}: task '{tid}' references unknown proof step '{step}' "
                        "(not found in verify-loop.sh record_step calls)."
                    )
        all_rows.extend(rows)

    # Reverse tie: every loop step extracted from verify-loop.sh must be cited by at least one row.
    for step in loop_steps:
        if step not in cited_steps:
            problems.append(
                f"Loop step '{step}' in verify-loop.sh is not cited by any feature map task."
            )

    # Every command in crm.COMMANDS must appear as `./crm <cmd>` at the start of some task's Command cell.
    for cmd_tokens in sorted(commands.keys()):
        prefix = "./crm " + " ".join(cmd_tokens)
        matched = False
        for row in all_rows:
            cmd = row["command"]
            if cmd == prefix or cmd.startswith(prefix + " "):
                matched = True
                break
        if not matched:
            problems.append(
                f"Command '{' '.join(cmd_tokens)}' in crm.COMMANDS does not appear as '{prefix}' "
                "at the start of any feature map task's Command cell."
            )

    return problems


class FeatureMapTest(unittest.TestCase):
    def test_feature_map_is_valid_and_tied_to_verify_loop(self) -> None:
        crm = test_docs._load_crm_module()
        loop_steps = test_docs._extract_verify_loop_step_names(test_docs.VERIFY_LOOP_PATH)
        self.assertTrue(loop_steps, "Expected verify-loop.sh to have recorded steps")
        problems = check_feature_map(FEATURES_DIR, loop_steps, crm.COMMANDS)
        if problems:
            self.fail("Feature map validation failed:\n- " + "\n- ".join(problems))

    def test_reverse_tie_fails_when_a_row_is_deleted(self) -> None:
        crm = test_docs._load_crm_module()
        loop_steps = test_docs._extract_verify_loop_step_names(test_docs.VERIFY_LOOP_PATH)
        tmpdir = Path(tempfile.mkdtemp(prefix="test-feature-map-rev."))
        try:
            copy_dir = tmpdir / "features"
            shutil.copytree(FEATURES_DIR, copy_dir)
            notes_md = copy_dir / "notes.md"
            lines = notes_md.read_text(encoding="utf-8").splitlines()
            filtered = [ln for ln in lines if "`notes.add_invalid_channel`" not in ln]
            self.assertEqual(len(filtered), len(lines) - 1, "Expected to remove notes.add_invalid_channel row")
            notes_md.write_text("\n".join(filtered) + "\n", encoding="utf-8")

            problems = check_feature_map(copy_dir, loop_steps, crm.COMMANDS)
            self.assertTrue(
                any("guard.invalid_channel" in p and "not cited" in p for p in problems),
                f"Expected reverse-tie failure for guard.invalid_channel, got: {problems}",
            )
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def test_evidence_report_parser_agrees_with_feature_map(self) -> None:
        mod = _load_evidence_report_module()
        tasks = mod.load_feature_map(FEATURES_DIR)
        self.assertTrue(tasks, "Expected evidence_report.load_feature_map to return tasks")
        ids = [t["task"] for t in tasks]
        self.assertEqual(len(ids), len(set(ids)), "Duplicate task IDs returned by load_feature_map")

        strict_rows: List[Dict[str, Any]] = []
        for fpath in sorted(p for p in FEATURES_DIR.glob("*.md") if p.name != "README.md"):
            rows, problems = _parse_feature_table_strict(fpath)
            self.assertEqual(problems, [])
            for r in rows:
                strict_rows.append(
                    {
                        "task": r["task"],
                        "feature_file": r["file"],
                        "wants_to": r["wants_to"],
                        "command": r["command"],
                        "expected_envelope": r["expected_envelope"],
                        "proof_steps": r["proof_steps"],
                    }
                )
        self.assertEqual(tasks, strict_rows)


if __name__ == "__main__":
    unittest.main()
