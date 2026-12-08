#!/usr/bin/env python3
"""Generate evidence.md and evidence.json tying the feature map to a verify-loop run."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import platform
import re
import subprocess
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple


DEFAULT_FEATURES_DIR = Path(__file__).resolve().parent.parent / "features"
MAX_ENVELOPE_CHARS = 4000

SECTION_HEADER_RE = re.compile(r"^## (\S+) \[feature=([^\]]*)\] \[entry=([^\]]*)\]\s*$")
TASKS_HEADING_RE = re.compile(r"^## Tasks\s*$")
NEXT_H2_RE = re.compile(r"^## ")
RESULT_LINE_RE = re.compile(r"^result=(PASS|FAIL|SKIP):\s*(.*)$")


def _strip_backticks(value: str) -> str:
    s = value.strip()
    if len(s) >= 2 and s.startswith("`") and s.endswith("`"):
        return s[1:-1].strip()
    return s


def _split_table_row(line: str) -> List[str]:
    cells = re.split(r"(?<!\\)\|", line.strip()[1:-1])
    return [c.strip().replace(r"\|", "|") for c in cells]


def _is_separator_row(cells: Sequence[str]) -> bool:
    return bool(cells) and all(re.fullmatch(r":?-{3,}:?", c.strip()) for c in cells)


def parse_feature_file(md_path: Path) -> List[Dict[str, Any]]:
    """Parse the '## Tasks' markdown table from a feature map file."""
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()
    in_tasks = False
    header: Optional[List[str]] = None
    tasks: List[Dict[str, Any]] = []

    for lineno, line in enumerate(lines, start=1):
        if not in_tasks:
            if TASKS_HEADING_RE.match(line):
                in_tasks = True
            continue
        if NEXT_H2_RE.match(line):
            break
        stripped = line.strip()
        if not (stripped.startswith("|") and stripped.endswith("|")):
            continue
        cells = _split_table_row(stripped)
        if header is None:
            header = [c.lower() for c in cells]
            continue
        if _is_separator_row(cells):
            continue
        if len(cells) < 5:
            raise ValueError(f"{md_path}:{lineno}: expected 5 table columns, got {len(cells)}")
        task_id = _strip_backticks(cells[0])
        wants_to = cells[1].strip()
        command = _strip_backticks(cells[2])
        expected_envelope = cells[3].strip()
        raw_steps = [s.strip() for s in cells[4].split(",") if s.strip()]
        proof_steps = [_strip_backticks(s) for s in raw_steps if _strip_backticks(s)]
        tasks.append(
            {
                "task": task_id,
                "feature_file": md_path.name,
                "wants_to": wants_to,
                "command": command,
                "expected_envelope": expected_envelope,
                "proof_steps": proof_steps,
            }
        )
    return tasks


def load_feature_map(features_dir: Path) -> List[Dict[str, Any]]:
    """Load all tasks from feature markdown files (excluding README.md)."""
    if not features_dir.is_dir():
        raise FileNotFoundError(f"Features directory does not exist: {features_dir}")
    md_files = sorted(p for p in features_dir.glob("*.md") if p.name != "README.md")
    tasks: List[Dict[str, Any]] = []
    for md_path in md_files:
        tasks.extend(parse_feature_file(md_path))
    return tasks


def _truncate_text(text: str, limit: int = MAX_ENVELOPE_CHARS) -> Tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    omitted = len(text) - limit
    return f"{text[:limit]}\n... [truncated: {omitted} chars omitted; original length {len(text)} chars]", True


def parse_transcript(transcript_path: Path) -> Dict[str, List[Dict[str, Any]]]:
    """Parse transcript.log '## <step> [feature=..] [entry=..]' blocks by step name."""
    text = transcript_path.read_text(encoding="utf-8")
    by_step: Dict[str, List[Dict[str, Any]]] = {}

    current: Optional[Dict[str, Any]] = None
    capture_field: Optional[str] = None
    capture_lines: List[str] = []

    def finish_field() -> None:
        nonlocal capture_field, capture_lines
        if current is not None and capture_field is not None:
            while capture_lines and capture_lines[-1] == "":
                capture_lines.pop()
            current[capture_field] = "\n".join(capture_lines)
        capture_field = None
        capture_lines = []

    def finish_current() -> None:
        nonlocal current
        finish_field()
        if current is not None:
            by_step.setdefault(current["step"], []).append(current)
            current = None

    for line in text.splitlines():
        header_match = SECTION_HEADER_RE.match(line)
        if header_match:
            finish_current()
            current = {
                "step": header_match.group(1),
                "feature_id": header_match.group(2),
                "entry_point": header_match.group(3),
                "command": "",
                "exit_code": "",
                "stdout": "",
                "stderr": "",
            }
            continue

        if current is None:
            continue

        if line.startswith("finished_at=") or line.startswith("overall="):
            finish_current()
            continue

        if RESULT_LINE_RE.match(line):
            finish_current()
            continue

        if capture_field is None and line.startswith("$ "):
            current["command"] = line[2:]
            continue

        if capture_field is None and line.startswith("exit_code="):
            current["exit_code"] = line[len("exit_code=") :]
            continue

        if line.startswith("stdout=") and capture_field is None:
            capture_field = "stdout"
            capture_lines = [line[len("stdout=") :]]
            continue

        if line.startswith("stderr=") and capture_field in (None, "stdout"):
            finish_field()
            capture_field = "stderr"
            capture_lines = [line[len("stderr=") :]]
            continue

        if capture_field is not None:
            capture_lines.append(line)

    finish_current()
    return by_step


def _detect_git_commit(source_dir: Optional[str]) -> Optional[str]:
    if not source_dir:
        return None
    try:
        proc = subprocess.run(
            ["git", "-C", source_dir, "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    commit = proc.stdout.strip()
    return commit or None


def _step_status(step_record: Optional[Dict[str, Any]]) -> str:
    if step_record is None:
        return "NOT RUN"
    if step_record.get("skipped"):
        return "SKIP"
    if step_record.get("passed"):
        return "PASS"
    return "FAIL"


def _aggregate_task_status(step_statuses: Sequence[str]) -> str:
    if not step_statuses:
        return "NOT RUN"
    if any(s == "FAIL" for s in step_statuses):
        return "FAIL"
    if any(s == "NOT RUN" for s in step_statuses):
        return "NOT RUN"
    if any(s == "SKIP" for s in step_statuses):
        return "SKIP"
    return "PASS"


def _fence_lang(stdout: str, truncated: bool) -> str:
    if truncated:
        return "text"
    stripped = stdout.strip()
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            json.loads(stripped)
            return "json"
        except ValueError:
            return "text"
    return "text"


def _escape_md_cell(value: str) -> str:
    return value.replace("|", r"\|")


def build_report(features_dir: Path, evidence_dir: Path) -> Tuple[Dict[str, Any], str, int]:
    summary_path = evidence_dir / "summary.json"
    transcript_path = evidence_dir / "transcript.log"
    if not summary_path.is_file():
        raise FileNotFoundError(f"summary.json not found: {summary_path}")
    if not transcript_path.is_file():
        raise FileNotFoundError(f"transcript.log not found: {transcript_path}")

    tasks = load_feature_map(features_dir)
    if not tasks:
        raise ValueError(f"No feature map tasks found in {features_dir}")

    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    transcript_by_step = parse_transcript(transcript_path)

    step_records_by_name: Dict[str, Dict[str, Any]] = {}
    for rec in summary.get("steps", []):
        name = rec.get("step")
        if isinstance(name, str):
            step_records_by_name[name] = rec

    loop_status = str(summary.get("status") or "UNKNOWN")
    source_dir = summary.get("source_dir")
    source_commit = _detect_git_commit(source_dir if isinstance(source_dir, str) else None)
    python_version = platform.python_version()
    started_at = summary.get("started_at")
    finished_at = summary.get("finished_at")
    failure = summary.get("failure")

    task_reports: List[Dict[str, Any]] = []
    counts = {"pass": 0, "fail": 0, "skip": 0, "not_run": 0, "total": len(tasks)}
    problems: List[str] = []

    for task in tasks:
        step_entries: List[Dict[str, Any]] = []
        statuses: List[str] = []
        if not task["proof_steps"]:
            problems.append(f"task {task['task']}: has no proof steps listed")
        for step_name in task["proof_steps"]:
            rec = step_records_by_name.get(step_name)
            st = _step_status(rec)
            statuses.append(st)
            raw_invocations = transcript_by_step.get(step_name, [])
            invocations: List[Dict[str, Any]] = []
            for inv in raw_invocations:
                out_text, out_trunc = _truncate_text(inv["stdout"])
                err_text, err_trunc = _truncate_text(inv["stderr"])
                invocations.append(
                    {
                        "command": inv["command"],
                        "exit_code": inv["exit_code"],
                        "stdout": out_text,
                        "stderr": err_text,
                        "truncated": out_trunc or err_trunc,
                    }
                )
            step_entries.append(
                {
                    "step": step_name,
                    "status": st,
                    "detail": rec.get("detail") if isinstance(rec, dict) else None,
                    "invocations": invocations,
                }
            )
            if st == "FAIL":
                problems.append(f"task {task['task']}: proof step '{step_name}' failed")
            elif st == "NOT RUN":
                problems.append(f"task {task['task']}: proof step '{step_name}' did not run")

        task_status = _aggregate_task_status(statuses)
        if task_status == "PASS":
            counts["pass"] += 1
        elif task_status == "FAIL":
            counts["fail"] += 1
        elif task_status == "SKIP":
            counts["skip"] += 1
        else:
            counts["not_run"] += 1

        task_reports.append(
            {
                "task": task["task"],
                "feature_file": task["feature_file"],
                "wants_to": task["wants_to"],
                "command": task["command"],
                "expected_envelope": task["expected_envelope"],
                "proof_steps": list(task["proof_steps"]),
                "status": task_status,
                "steps": step_entries,
            }
        )

    if loop_status != "PASS":
        problems.append(f"verify-loop status is {loop_status}")

    overall_passed = (
        loop_status == "PASS"
        and counts["fail"] == 0
        and counts["not_run"] == 0
    )
    overall_status = "PASS" if overall_passed else "FAIL"
    exit_code = 0 if overall_passed else 1

    report_data: Dict[str, Any] = {
        "overall_status": overall_status,
        "loop_status": loop_status,
        "failure": failure,
        "python_version": python_version,
        "source_commit": source_commit,
        "started_at": started_at,
        "finished_at": finished_at,
        "counts": counts,
        "problems": problems,
        "tasks": task_reports,
    }

    md_lines: List[str] = [
        "# agent-crm Verification Evidence",
        "",
        f"- **Overall status:** {overall_status}",
        f"- **Loop status:** {loop_status}",
        f"- **Python:** {python_version}",
        f"- **Source commit:** `{source_commit}`" if source_commit else "- **Source commit:** unavailable",
        f"- **Started (UTC):** {started_at or 'unknown'}",
        f"- **Finished (UTC):** {finished_at or 'unknown'}",
    ]
    if failure:
        md_lines.append(f"- **Loop failure:** `{failure}`")
    if problems:
        md_lines.append("")
        md_lines.append("## Problems")
        md_lines.append("")
        for prob in problems:
            md_lines.append(f"- {prob}")

    md_lines.extend(
        [
            "",
            "## Tasks",
            "",
            "| Task | Status | Proof steps |",
            "| --- | --- | --- |",
        ]
    )
    for tr in task_reports:
        proof_cell = ", ".join(f"`{s}`" for s in tr["proof_steps"])
        md_lines.append(f"| `{_escape_md_cell(tr['task'])}` | {tr['status']} | {proof_cell} |")

    md_lines.extend(["", "## Task evidence", ""])
    for tr in task_reports:
        md_lines.append(f"### `{tr['task']}` — {tr['status']}")
        md_lines.append("")
        md_lines.append(f"- **Feature:** `{tr['feature_file']}`")
        md_lines.append(f"- **An agent wants to:** {tr['wants_to']}")
        md_lines.append(f"- **Command:** `{tr['command']}`")
        md_lines.append(f"- **Expected envelope:** {tr['expected_envelope']}")
        md_lines.append("")
        for st in tr["steps"]:
            md_lines.append(f"#### Step `{st['step']}` ({st['status']})")
            md_lines.append("")
            if st["detail"]:
                md_lines.append(f"- **Detail:** {st['detail']}")
            if not st["invocations"]:
                if not st["detail"]:
                    md_lines.append("- *No CLI invocations recorded for this step.*")
                md_lines.append("")
                continue
            md_lines.append("")
            for inv in st["invocations"]:
                md_lines.append(f"Command: `{inv['command']}`")
                md_lines.append(f"Exit code: `{inv['exit_code']}`")
                lang = _fence_lang(inv["stdout"], inv["truncated"])
                md_lines.append(f"```{lang}")
                md_lines.append(inv["stdout"])
                md_lines.append("```")
                if inv["stderr"]:
                    md_lines.append("Stderr:")
                    md_lines.append("```text")
                    md_lines.append(inv["stderr"])
                    md_lines.append("```")
                md_lines.append("")

    return report_data, "\n".join(md_lines).rstrip() + "\n", exit_code


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build evidence.md and evidence.json from a feature map and verify-loop output."
    )
    parser.add_argument(
        "--features",
        type=Path,
        default=DEFAULT_FEATURES_DIR,
        help="Directory containing feature map markdown files.",
    )
    parser.add_argument(
        "--evidence-dir",
        type=Path,
        required=True,
        help="Evidence directory containing summary.json and transcript.log.",
    )
    args = parser.parse_args(argv)

    try:
        report_data, report_md, exit_code = build_report(args.features, args.evidence_dir)
    except Exception as exc:
        print(f"FAIL: evidence_report.py: {exc}", file=sys.stderr)
        return 1

    (args.evidence_dir / "evidence.md").write_text(report_md, encoding="utf-8")
    (args.evidence_dir / "evidence.json").write_text(
        json.dumps(report_data, indent=2) + "\n", encoding="utf-8"
    )
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
