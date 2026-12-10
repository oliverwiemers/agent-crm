#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEFAULT_REPO_DIR="$(cd "$SCRIPT_DIR/../../../.." && pwd -P)"
SOURCE_DIR="${1:-$DEFAULT_REPO_DIR}"

if [ ! -d "$SOURCE_DIR" ]; then
    echo "FAIL: source directory does not exist: $SOURCE_DIR" >&2
    exit 1
fi

SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd -P)" || exit 1

if [ ! -f "$SOURCE_DIR/crm" ] || [ ! -f "$SOURCE_DIR/demo.json" ]; then
    echo "FAIL: source directory must contain crm and demo.json: $SOURCE_DIR" >&2
    exit 1
fi

RUN_STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
EVIDENCE_DIR=""
RAW_WORK_DIR=""
WORK_DIR=""
TRANSCRIPT=""
SUMMARY_JSON=""
CHILD_PID=""

cleanup() {
    if [ -n "${CHILD_PID:-}" ]; then
        kill -TERM "$CHILD_PID" 2>/dev/null || true
        wait "$CHILD_PID" 2>/dev/null || true
        CHILD_PID=""
    fi
    local target_work="${WORK_DIR:-${RAW_WORK_DIR:-}}"
    if [ -n "$target_work" ]; then
        case "$target_work" in
            */verify-agent-crm-work.*)
                case "$(basename "$target_work")" in
                    verify-agent-crm-work.*)
                        if [ -d "$target_work" ]; then
                            rm -rf "$target_work"
                        fi
                        ;;
                    *)
                        echo "REFUSE: unexpected WORK_DIR, not removing: $target_work" >&2
                        ;;
                esac
                ;;
            *)
                echo "REFUSE: unexpected WORK_DIR, not removing: $target_work" >&2
                ;;
        esac
    fi
    if [ -n "${EVIDENCE_DIR:-}" ]; then
        echo "Evidence directory: $EVIDENCE_DIR"
        echo "Transcript file: $TRANSCRIPT"
    fi
}

on_signal() {
    local code="$1"
    trap - EXIT INT TERM
    cleanup
    exit "$code"
}

trap cleanup EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

if [ -n "${VERIFY_EVIDENCE_DIR:-}" ]; then
    mkdir -p "$VERIFY_EVIDENCE_DIR" || {
        echo "FAIL: unable to create VERIFY_EVIDENCE_DIR: $VERIFY_EVIDENCE_DIR" >&2
        exit 1
    }
    RAW_EVIDENCE_DIR="$(mktemp -d "$VERIFY_EVIDENCE_DIR/run.${RUN_STAMP}.XXXXXX")" || {
        echo "FAIL: mktemp -d failed for evidence directory under $VERIFY_EVIDENCE_DIR" >&2
        exit 1
    }
    if [ -z "$RAW_EVIDENCE_DIR" ] || [ ! -d "$RAW_EVIDENCE_DIR" ]; then
        echo "FAIL: evidence directory was not created: $RAW_EVIDENCE_DIR" >&2
        exit 1
    fi
    EVIDENCE_DIR="$(cd "$RAW_EVIDENCE_DIR" && pwd -P)" || exit 1
    case "$EVIDENCE_DIR" in
        */run.*) ;;
        *)
            echo "FAIL: unexpected per-run evidence directory: $EVIDENCE_DIR" >&2
            EVIDENCE_DIR=""
            exit 1
            ;;
    esac
else
    RAW_EVIDENCE_DIR="$(mktemp -d "/tmp/verify-agent-crm-evidence.${RUN_STAMP}.XXXXXX")" || {
        echo "FAIL: mktemp -d failed for evidence directory" >&2
        exit 1
    }
    if [ -z "$RAW_EVIDENCE_DIR" ] || [ ! -d "$RAW_EVIDENCE_DIR" ]; then
        echo "FAIL: evidence directory was not created: $RAW_EVIDENCE_DIR" >&2
        exit 1
    fi
    EVIDENCE_DIR="$(cd "$RAW_EVIDENCE_DIR" && pwd -P)" || exit 1
    case "$EVIDENCE_DIR" in
        */verify-agent-crm-evidence.*) ;;
        *)
            echo "FAIL: unexpected evidence directory: $EVIDENCE_DIR" >&2
            EVIDENCE_DIR=""
            exit 1
            ;;
    esac
fi

RAW_WORK_DIR="$(mktemp -d "/tmp/verify-agent-crm-work.${RUN_STAMP}.XXXXXX")" || {
    echo "FAIL: mktemp -d failed for work directory" >&2
    exit 1
}
if [ -z "$RAW_WORK_DIR" ] || [ ! -d "$RAW_WORK_DIR" ]; then
    echo "FAIL: work directory was not created: $RAW_WORK_DIR" >&2
    exit 1
fi
RESOLVED_WORK_DIR="$(cd "$RAW_WORK_DIR" && pwd -P)" || exit 1
case "$RESOLVED_WORK_DIR" in
    */verify-agent-crm-work.*)
        case "$(basename "$RESOLVED_WORK_DIR")" in
            verify-agent-crm-work.*) ;;
            *)
                echo "FAIL: unexpected work directory path: $RESOLVED_WORK_DIR" >&2
                exit 1
                ;;
        esac
        ;;
    *)
        echo "FAIL: unexpected work directory path: $RESOLVED_WORK_DIR" >&2
        exit 1
        ;;
esac
WORK_DIR="$RESOLVED_WORK_DIR"

TRANSCRIPT="$EVIDENCE_DIR/transcript.log"
SUMMARY_JSON="$EVIDENCE_DIR/summary.json"
PYTHON_BIN="${VERIFY_PYTHON:-python3}"

cp "$SOURCE_DIR/crm" "$WORK_DIR/crm" || exit 1
cp "$SOURCE_DIR/demo.json" "$WORK_DIR/demo.json" || exit 1
chmod +x "$WORK_DIR/crm" || exit 1

# Schema v3/v4 fixture files for the migrate steps (built from git history by tests/make_fixtures.py).
# mutation-check.sh passes a source dir holding only crm and demo.json, so fall back to this checkout.
FIXTURES_DIR="$SOURCE_DIR/tests/fixtures"
if [ ! -d "$FIXTURES_DIR" ]; then
    FIXTURES_DIR="$DEFAULT_REPO_DIR/tests/fixtures"
fi

# Anchor publisher scripts for the anchor.* steps, copied next to the work copy's crm (their default CRM).
# mutation-check.sh passes scripts/ only for script mutants; otherwise fall back to this checkout.
ANCHOR_SCRIPTS_DIR="$SOURCE_DIR/scripts"
if [ ! -f "$ANCHOR_SCRIPTS_DIR/anchor-publish.sh" ]; then
    ANCHOR_SCRIPTS_DIR="$DEFAULT_REPO_DIR/scripts"
fi
mkdir -p "$WORK_DIR/scripts" || exit 1
for anchor_script in anchor-common.sh anchor-publish.sh anchor-verify.sh; do
    cp "$ANCHOR_SCRIPTS_DIR/$anchor_script" "$WORK_DIR/scripts/$anchor_script" || exit 1
    chmod +x "$WORK_DIR/scripts/$anchor_script" || exit 1
done

"$PYTHON_BIN" - "$SOURCE_DIR" "$WORK_DIR" "$EVIDENCE_DIR" "$TRANSCRIPT" "$SUMMARY_JSON" "$FIXTURES_DIR" <<'PY' &
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

source_dir, work_dir, evidence_dir, transcript_path, summary_path, fixtures_dir = sys.argv[1:7]
utc_re = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")

base_env = os.environ.copy()
base_env.pop("AGENT_CRM_DB", None)
base_env.pop("AGENT_CRM_ACTOR", None)
base_env.pop("AGENT_CRM_EXPECT_MODE", None)

started_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
transcript_lines: List[str] = [
    "# agent-crm verification transcript",
    f"source_dir={source_dir}",
    f"work_dir={work_dir}",
    f"evidence_dir={evidence_dir}",
    f"started_at={started_at}",
    "",
]
step_records: List[Dict[str, Any]] = []


class _TerminatedError(BaseException):
    pass


active_proc: Optional[Any] = None


def _handle_signal(signum: int, _frame: Any) -> None:
    if active_proc is not None and active_proc.poll() is None:
        try:
            active_proc.kill()
        except OSError:
            pass
        try:
            active_proc.wait(timeout=5)
        except Exception:
            pass
    raise _TerminatedError(f"terminated by signal {signum}")


signal.signal(signal.SIGTERM, _handle_signal)
signal.signal(signal.SIGINT, _handle_signal)


def flush_evidence(status: str, passed: bool, failure: Optional[str], finished_at: Optional[str] = None) -> None:
    lines = list(transcript_lines)
    if finished_at is not None:
        lines.append(f"finished_at={finished_at}")
    lines.append(f"overall={status}")
    Path(transcript_path).write_text("\n".join(lines) + "\n", encoding="utf-8")
    summary = {
        "status": status,
        "passed": passed,
        "failure": failure,
        "source_dir": source_dir,
        "evidence_dir": evidence_dir,
        "transcript": transcript_path,
        "started_at": started_at,
        "finished_at": finished_at,
        "steps": step_records,
    }
    Path(summary_path).write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")


# Write INCOMPLETE evidence immediately so even early setup errors or SIGTERM leave evidence on disk.
flush_evidence("INCOMPLETE", False, "run did not complete")


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def check_utc(value: Any, label: str) -> datetime:
    check(isinstance(value, str) and bool(utc_re.fullmatch(value)), f"{label} must be UTC ISO-8601, got {value!r}")
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def check_utc_recent(value: Any, before: datetime, after: datetime, label: str) -> datetime:
    dt = check_utc(value, label)
    check(
        before - timedelta(seconds=5) <= dt <= after + timedelta(seconds=5),
        f"{label} {value} outside helper UTC clock window [{before.isoformat()}, {after.isoformat()}]",
    )
    return dt


def stat_file(path: Path) -> Optional[Tuple[int, int, int]]:
    if not path.exists():
        return None
    st = path.stat()
    return (st.st_ino, st.st_size, st.st_mtime_ns)


def parse_single_json(stdout: str, stderr: str) -> Dict[str, Any]:
    check(stdout.endswith("\n"), f"stdout must end with a single newline: {stdout!r} (stderr={stderr!r})")
    body = stdout[:-1]
    check("\n" not in body and "\r" not in body, f"expected exactly 1 JSON line on stdout: {stdout!r} (stderr={stderr!r})")
    check(body == body.strip() and len(body) > 0, f"unexpected blank or padded stdout: {stdout!r} (stderr={stderr!r})")
    payload = json.loads(body)
    check(isinstance(payload, dict), f"expected JSON object, got {type(payload).__name__}")
    return payload


def derive_entry_point(argv: List[str]) -> str:
    if not argv:
        return "./crm"
    if argv[0] in ("contact", "note", "followup", "tier", "cadence") and len(argv) > 1 and not argv[1].startswith("-"):
        return f"./crm {argv[0]} {argv[1]}"
    return f"./crm {argv[0]}"


def run_crm(
    step_name: str,
    feature_id: str,
    argv: List[str],
    actor_env: Optional[str] = None,
    db_env: Optional[str] = None,
    expect_json: bool = True,
    cwd: Optional[str] = None,
    expect_mode_env: Optional[str] = None,
) -> Tuple[int, Any]:
    global active_proc
    env = base_env.copy()
    env_parts: List[str] = []
    if db_env is not None:
        env["AGENT_CRM_DB"] = db_env
        env_parts.append(f"AGENT_CRM_DB={shlex.quote(db_env)}")
    if actor_env is not None:
        env["AGENT_CRM_ACTOR"] = actor_env
        env_parts.append(f"AGENT_CRM_ACTOR={shlex.quote(actor_env)}")
    if expect_mode_env is not None:
        env["AGENT_CRM_EXPECT_MODE"] = expect_mode_env
        env_parts.append(f"AGENT_CRM_EXPECT_MODE={shlex.quote(expect_mode_env)}")

    run_cwd = work_dir if cwd is None else cwd
    cmd = ["./crm", *argv] if cwd is None else [os.path.join(work_dir, "crm"), *argv]
    entry_point = derive_entry_point(argv)
    prefix = (" ".join(env_parts) + " ") if env_parts else ""
    transcript_lines.append(f"## {step_name} [feature={feature_id}] [entry={entry_point}]")
    if cwd is None:
        transcript_lines.append(f"$ {prefix}{shlex.join(cmd)}")
    else:
        transcript_lines.append(f"$ (cd {shlex.quote(run_cwd)} && {prefix}{shlex.join(cmd)})")
    flush_evidence("INCOMPLETE", False, "run did not complete")

    proc = subprocess.Popen(
        cmd,
        cwd=run_cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    active_proc = proc
    try:
        stdout_text, stderr_text = proc.communicate(timeout=30)
    except subprocess.TimeoutExpired as exc:
        proc.kill()
        out_part, err_part = proc.communicate()
        active_proc = None
        transcript_lines.append("exit_code=TIMEOUT")
        if out_part:
            transcript_lines.append(f"stdout={out_part.rstrip()}")
        if err_part:
            transcript_lines.append(f"stderr={err_part.rstrip()}")
        flush_evidence("INCOMPLETE", False, f"{step_name} timed out after 30s")
        raise AssertionError(f"{step_name} timed out after 30s") from exc
    finally:
        if active_proc is proc:
            if proc.poll() is None:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:
                    pass
            active_proc = None

    transcript_lines.append(f"exit_code={proc.returncode}")
    transcript_lines.append(f"stdout={stdout_text.rstrip()}")
    if stderr_text.strip():
        transcript_lines.append(f"stderr={stderr_text.rstrip()}")
    flush_evidence("INCOMPLETE", False, "run did not complete")

    if not expect_json:
        return proc.returncode, stdout_text
    return proc.returncode, parse_single_json(stdout_text, stderr_text)


def check_error(
    rc: int,
    res: Dict[str, Any],
    expected_rc: int,
    expected_code: str,
    expected_command: Optional[str],
    label: str,
) -> None:
    check(rc == expected_rc, f"{label}: expected exit {expected_rc}, got {rc}: {res}")
    check(res.get("ok") is False, f"{label}: expected ok=false: {res}")
    check(res.get("command") == expected_command, f"{label}: expected command={expected_command!r}: {res}")
    err = res.get("error")
    check(isinstance(err, dict) and err.get("code") == expected_code, f"{label}: expected error.code={expected_code!r}: {res}")
    check(isinstance(err.get("message"), str) and bool(err["message"]), f"{label}: missing error.message: {res}")


def record_step(
    step_name: str, feature_id: str, entry_point: str, passed: bool, detail: str, skipped: bool = False,
) -> None:
    status = "SKIP" if skipped else ("PASS" if passed else "FAIL")
    transcript_lines.append(f"result={status}: {detail}")
    transcript_lines.append("")
    rec: Dict[str, Any] = {
        "step": step_name,
        "feature_id": feature_id,
        "entry_point": entry_point,
        "passed": passed,
        "detail": detail,
    }
    if skipped:
        rec["skipped"] = True
    step_records.append(rec)
    flush_evidence("INCOMPLETE", False, "run did not complete")
    print(f"[{status}] {step_name} ({feature_id}): {detail}")


overall_passed = False
failure_message: Optional[str] = None
current_step = "setup"
current_feature = "init-create-and-idempotent"
current_entry = "setup"
real_ext_dir: Optional[str] = None

try:
    check(sys.version_info >= (3, 9), f"Python 3.9+ required, found {sys.version}")
    real_ext_dir = os.path.realpath(tempfile.mkdtemp(prefix="verify-agent-crm-real."))
    seed = json.loads(Path(work_dir, "demo.json").read_text(encoding="utf-8"))
    check(
        isinstance(seed, dict) and all(isinstance(seed.get(k), list) for k in ("contacts", "notes", "followups")),
        "demo.json must contain contacts, notes, and followups lists",
    )
    expected_seed_counts = {
        "contacts": len(seed["contacts"]),
        "notes": len(seed["notes"]),
        "followups": len(seed["followups"]),
        "tiers": len(seed.get("tiers", [])),
    }
    seed_tier_names = {t["id"]: t["name"] for t in seed.get("tiers", [])}

    def direct_edit_around_triggers(db_path: Path, statements: List[Tuple[str, Tuple[Any, ...]]]) -> None:
        """Fixture edit by a direct client that drops the schema v5 data triggers, edits, and recreates them
        identically in one transaction (works on every Python; classify still sees the shipped SQL)."""
        dconn = sqlite3.connect(str(db_path), isolation_level=None)
        try:
            dconn.execute("BEGIN IMMEDIATE")
            saved = dconn.execute(
                "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' "
                "AND tbl_name IN ('contacts', 'notes', 'followups', 'tiers')"
            ).fetchall()
            for trig_name, _ in saved:
                dconn.execute(f"DROP TRIGGER {trig_name}")
            for sql, params in statements:
                dconn.execute(sql, params)
            for _, trig_sql in saved:
                dconn.execute(trig_sql)
            dconn.execute("COMMIT")
        finally:
            dconn.close()

    def expected_contact_output(seed_contact: Dict[str, Any]) -> Dict[str, Any]:
        out = {k: v for k, v in seed_contact.items() if k != "tier_id"}
        out["tier"] = seed_tier_names.get(seed_contact.get("tier_id"))
        return out

    source_db = Path(source_dir) / "data" / "crm.db"
    source_db_before = stat_file(source_db)
    work_db = Path(work_dir) / "data" / "crm.db"
    real_work = os.path.realpath(work_dir)
    real_source = os.path.realpath(source_dir)

    # Phase 1: Pre-init guards, error envelopes, precedence, and help exemptions.
    current_step, current_feature, current_entry = "preinit.read_before_init", "init-create-and-idempotent", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list"])
    check_error(rc, res, 1, "db_error", "contact.list", current_step)
    check(not work_db.exists(), f"read before init created DB file: {work_db}")
    record_step(current_step, current_feature, current_entry, True, "read before init exited 1 with db_error and created no DB")

    current_step, current_feature, current_entry = "preinit.invalid_over_missing_actor", "error-precedence", "./crm contact add"
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "   "])
    check_error(rc, res, 2, "invalid_args", "contact.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "invalid_args took precedence over missing_actor")

    current_step, current_feature, current_entry = "preinit.missing_actor_over_db_error", "error-precedence", "./crm contact add"
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Ada"])
    check_error(rc, res, 2, "missing_actor", "contact.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "missing_actor took precedence over db_error")

    current_step, current_feature, current_entry = "preinit.db_error_over_not_found", "error-precedence", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", "999"])
    check_error(rc, res, 1, "db_error", "contact.show", current_step)
    record_step(current_step, current_feature, current_entry, True, "db_error took precedence over not_found")

    current_step, current_feature, current_entry = "preinit.unknown_command", "error-unknown-command", "./crm contact delete"
    rc, res = run_crm(current_step, current_feature, ["contact", "delete", "1"])
    check_error(rc, res, 2, "invalid_args", None, current_step)
    record_step(current_step, current_feature, current_entry, True, "unknown subcommand returned command=null and invalid_args")

    current_step, current_feature, current_entry = "preinit.missing_subcommand", "error-unknown-command", "./crm"
    rc, res = run_crm(current_step, current_feature, [])
    check_error(rc, res, 2, "invalid_args", None, "no args")
    for grp in ("contact", "note", "followup", "tier", "cadence"):
        rc, res = run_crm(current_step, current_feature, [grp])
        check_error(rc, res, 2, "invalid_args", None, f"bare group {grp}")
    record_step(current_step, current_feature, current_entry, True, "no-args and bare group commands exited 2 with invalid_args and command=null")

    current_step, current_feature, current_entry = "preinit.help_long", "help-exception", "./crm --help"
    rc, help_out = run_crm(current_step, current_feature, ["--help"], expect_json=False)
    check(rc == 0 and help_out.startswith("Usage:"), f"expected Usage text on --help, got rc={rc} out={help_out!r}")
    record_step(current_step, current_feature, current_entry, True, "--help exited 0 with plain-text Usage")

    current_step, current_feature, current_entry = "preinit.help_short", "help-exception", "./crm -h"
    rc, help_short = run_crm(current_step, current_feature, ["-h"], expect_json=False)
    check(rc == 0 and help_short.startswith("Usage:"), f"expected Usage text on -h, got rc={rc} out={help_short!r}")
    record_step(current_step, current_feature, current_entry, True, "-h exited 0 with plain-text Usage")

    current_step, current_feature, current_entry = "preinit.help_subcommand", "help-exception", "./crm contact add"
    rc, sub_help = run_crm(current_step, current_feature, ["contact", "add", "--help"], expect_json=False)
    check(rc == 0 and sub_help.startswith("Usage: crm contact add"), f"expected subcommand Usage on contact add --help, got rc={rc} out={sub_help!r}")
    rc, grp_help = run_crm(current_step, current_feature, ["contact", "-h"], expect_json=False)
    check(rc == 0 and grp_help.startswith("Usage:") and "crm contact add" in grp_help, f"expected group Usage on contact -h, got rc={rc} out={grp_help!r}")
    record_step(current_step, current_feature, current_entry, True, "contact add --help and contact -h exited 0 with plain-text Usage")

    # Phase 2: Initialize isolated DB, parent dirs, zero-byte file, and non-CRM file protection.
    current_step, current_feature, current_entry = "init", "init-create-and-idempotent", "./crm init"
    rc, res = run_crm(current_step, current_feature, ["init"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "init", f"init failed: rc={rc} res={res}")
    check(res.get("mode") == "demo", f"expected top-level mode='demo' on init: {res}")
    init_data = res["data"]
    check(work_db.is_file(), f"expected isolated DB file to exist: {work_db}")
    real_db = os.path.realpath(init_data["db_path"])
    check(real_db == os.path.realpath(str(work_db)), f"db_path mismatch: got {real_db}, expected {os.path.realpath(str(work_db))}")
    check(real_db.startswith(real_work + os.sep), f"db_path escaped work_dir: {real_db}")
    check(not real_db.startswith(real_source + os.sep), f"db_path points inside source_dir: {real_db}")
    check(init_data["created"] is True, f"expected created=true, got {init_data}")
    for key, count in expected_seed_counts.items():
        check(init_data[key] == count, f"expected {key}={count}, got {init_data[key]}")
    check(init_data["audit_entries"] == 0, f"expected 0 audit entries after init, got {init_data['audit_entries']}")
    record_step(current_step, current_feature, current_entry, True, f"created isolated DB at {real_db} with demo counts {expected_seed_counts}")

    current_step, current_feature, current_entry = "init.parent_dirs", "init-parent-dirs", "./crm init"
    nested_db = Path(work_dir) / "nested" / "deep" / "crm.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(nested_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["created"] is True, f"nested init failed: rc={rc} res={res}")
    check(nested_db.is_file(), f"nested parent dirs DB not created: {nested_db}")
    record_step(current_step, current_feature, current_entry, True, "init created missing parent directories for AGENT_CRM_DB")

    current_step, current_feature, current_entry = "init.relative_db_cwd", "init-parent-dirs", "./crm init"
    alt_cwd = Path(work_dir) / "alt-cwd"
    alt_cwd.mkdir()
    rel_db = os.path.join("rel", "custom.db")
    expected_rel_db = alt_cwd / "rel" / "custom.db"
    wrong_script_rel_db = Path(work_dir) / "rel" / "custom.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=rel_db, cwd=str(alt_cwd))
    check(rc == 0 and res.get("ok") is True and res["data"]["created"] is True, f"relative AGENT_CRM_DB init failed: rc={rc} res={res}")
    check(expected_rel_db.is_file(), f"relative AGENT_CRM_DB not created under cwd: {expected_rel_db}")
    check(not wrong_script_rel_db.exists(), f"relative AGENT_CRM_DB resolved from script dir instead of cwd: {wrong_script_rel_db}")
    check(
        os.path.realpath(res["data"]["db_path"]) == os.path.realpath(str(expected_rel_db)),
        f"relative AGENT_CRM_DB db_path mismatch: got {res['data']['db_path']}, expected {expected_rel_db}",
    )
    if seed["contacts"]:
        first_seed_id = seed["contacts"][0]["id"]
        rc, res_rel_read = run_crm(current_step, current_feature, ["contact", "show", str(first_seed_id)], db_env=rel_db, cwd=str(alt_cwd))
        check(
            rc == 0 and res_rel_read.get("ok") is True and res_rel_read["data"]["contact"]["id"] == first_seed_id,
            f"relative AGENT_CRM_DB read failed: {res_rel_read}",
        )
    else:
        rc, res_rel_read = run_crm(current_step, current_feature, ["audit"], db_env=rel_db, cwd=str(alt_cwd))
        check(rc == 0 and res_rel_read.get("ok") is True, f"relative AGENT_CRM_DB read failed: {res_rel_read}")
    record_step(current_step, current_feature, current_entry, True, "relative AGENT_CRM_DB resolved from current working directory instead of script directory")

    current_step, current_feature, current_entry = "init.zero_byte", "init-create-and-idempotent", "./crm init"
    zero_db = Path(work_dir) / "zero_byte.db"
    zero_db.write_bytes(b"")
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(zero_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["created"] is True, f"zero-byte init failed: rc={rc} res={res}")
    check(zero_db.stat().st_size > 0, "zero-byte DB was not populated by init")
    record_step(current_step, current_feature, current_entry, True, "init treated zero-byte DB file as absent and seeded it")

    current_step, current_feature, current_entry = "init.non_crm_file", "non-crm-file-protection", "./crm init"
    bad_db = Path(work_dir) / "other.db"
    bad_bytes = b"not a sqlite file\n"
    bad_db.write_bytes(bad_bytes)
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(bad_db))
    check_error(rc, res, 1, "db_error", "init", current_step)
    check(bad_db.read_bytes() == bad_bytes, "non-SQLite file was modified by init")
    empty_sqlite = Path(work_dir) / "zero_tables.db"
    conn = sqlite3.connect(str(empty_sqlite))
    conn.execute("CREATE TABLE temp_only (id INTEGER)")
    conn.execute("DROP TABLE temp_only")
    conn.commit()
    conn.close()
    empty_bytes = empty_sqlite.read_bytes()
    check(len(empty_bytes) > 0, "expected non-empty zero-table SQLite file")
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(empty_sqlite))
    check_error(rc, res, 1, "db_error", "init", current_step)
    check(empty_sqlite.read_bytes() == empty_bytes, "zero-table SQLite file was modified by init")
    record_step(current_step, current_feature, current_entry, True, "init refused non-SQLite and zero-table SQLite files without modifying bytes")

    # Phase 3: Core CRM loop, post-write init idempotency, decoy org, 2 notes, 3 follow-ups for (due_at, id), boundary checks.
    audit_windows: Dict[int, Tuple[datetime, datetime]] = {}

    current_step, current_feature, current_entry = "contact.add", "contact-add", "./crm contact add"
    before_add = datetime.now(timezone.utc)
    rc, res = run_crm(
        current_step,
        current_feature,
        ["contact", "add", "--kind", "person", "--name", "  Ada Lovelace  ", "--email", "  ada@example.com  "],
        actor_env="outreach-agent",
    )
    after_add = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.add", f"contact add failed: {res}")
    contact = res["data"]["contact"]
    contact_id = contact["id"]
    check(isinstance(contact_id, int) and contact_id > 0, f"invalid contact id: {contact_id!r}")
    check(contact["kind"] == "person", f"unexpected kind: {contact}")
    check(contact["name"] == "Ada Lovelace", f"name was not trimmed: {contact}")
    check(contact["email"] == "ada@example.com", f"email was not trimmed: {contact}")
    check("tier" in contact and contact["tier"] is None, f"expected tier=null on contact add: {contact}")
    check_utc_recent(contact["created_at"], before_add, after_add, "contact.created_at")
    check(res["data"]["audit_id"] == 1, f"expected audit_id=1, got {res['data']}")
    audit_windows[1] = (before_add, after_add)
    rc, res_add_show = run_crm(current_step, current_feature, ["contact", "show", str(contact_id)])
    check(
        rc == 0 and res_add_show.get("ok") is True and res_add_show["data"]["contact"] == contact,
        f"contact show after add must return the added contact including tier=null: {res_add_show}",
    )
    record_step(current_step, current_feature, current_entry, True, f"created trimmed contact id={contact_id} with current created_at, tier=null, audit_id=1")

    def check_audit_append_only(db_path: Path, label: str) -> None:
        aconn = sqlite3.connect(str(db_path))
        try:
            before_count = aconn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0]
            check(before_count >= 1, f"{label}: expected >= 1 audit row, got {before_count}")
            max_id, head_hash = aconn.execute(
                "SELECT id, hash FROM audit_entries ORDER BY id DESC LIMIT 1"
            ).fetchone()
            for desc, sql, params, expect_msg in (
                ("DELETE", "DELETE FROM audit_entries", (), "audit_entries is append-only"),
                ("UPDATE", "UPDATE audit_entries SET actor = 'tampered' WHERE id = 1", (), "audit_entries is append-only"),
                (
                    "INSERT OR REPLACE id=1",
                    "INSERT OR REPLACE INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (1, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', ?, 'h')",
                    (head_hash,),
                    "audit_entries is append-only",
                ),
                (
                    "wrong prev_hash",
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (?, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', 'wrong-prev-hash', 'h')",
                    (max_id + 1,),
                    "audit_entries is append-only",
                ),
                (
                    "id gap max+2",
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (?, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', ?, 'h')",
                    (max_id + 2, head_hash),
                    "audit_entries is append-only",
                ),
                (
                    "omitted id",
                    "INSERT INTO audit_entries "
                    "(actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES ('x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', ?, 'h')",
                    (head_hash,),
                    "audit_entries is append-only",
                ),
            ):
                blocked = False
                err_msg = ""
                try:
                    aconn.execute(sql, params)
                except sqlite3.IntegrityError as exc:
                    blocked = True
                    err_msg = str(exc)
                check(blocked, f"{label}: audit_entries trigger failed to block {desc}")
                check(expect_msg in err_msg, f"{label}: {desc} unexpected error {err_msg!r}")
            after_count = aconn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0]
            check(after_count == before_count, f"{label}: audit_entries count changed {before_count} -> {after_count}")
        finally:
            aconn.close()

    def check_audit_empty_chain(db_path: Path, label: str) -> None:
        aconn = sqlite3.connect(str(db_path))
        try:
            before_count = aconn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0]
            check(before_count == 0, f"{label}: expected 0 audit rows right after init, got {before_count}")
            blocked = False
            err_msg = ""
            try:
                aconn.execute(
                    "INSERT INTO audit_entries "
                    "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                    "VALUES (1, 'x', 'reset', 'database', NULL, '{}', '2026-01-01T00:00:00Z', 'c', 'wrong-genesis', 'h')"
                )
            except sqlite3.IntegrityError as exc:
                blocked = True
                err_msg = str(exc)
            check(blocked, f"{label}: audit_entries trigger failed to block forged row 1 with wrong genesis prev_hash")
            check("audit_entries is append-only" in err_msg, f"{label}: forged row 1 unexpected error {err_msg!r}")
            after_count = aconn.execute("SELECT COUNT(*) FROM audit_entries").fetchone()[0]
            check(after_count == 0, f"{label}: audit_entries count changed 0 -> {after_count}")
        finally:
            aconn.close()

    current_step, current_feature, current_entry = "audit.append_only", "audit-append-only", "sqlite3"
    empty_audit_db = Path(work_dir) / "empty_audit_probe.db"
    rc_empty, res_empty = run_crm(current_step, current_feature, ["init"], db_env=str(empty_audit_db))
    check(rc_empty == 0 and res_empty.get("ok") is True and res_empty["data"]["audit_entries"] == 0, f"empty audit probe init failed: {res_empty}")
    check_audit_empty_chain(empty_audit_db, "empty chain after init")
    check_audit_append_only(work_db, "after init")
    record_step(current_step, current_feature, current_entry, True, "audit_entries triggers after init blocked forged row 1 on empty chain plus DELETE, UPDATE, INSERT OR REPLACE id=1, wrong prev_hash, id gap, and omitted id with count unchanged")

    current_step, current_feature, current_entry = "init.idempotent", "init-create-and-idempotent", "./crm init"
    rc, res = run_crm(current_step, current_feature, ["init"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "init", f"post-write init failed: rc={rc} res={res}")
    check(res["data"]["created"] is False, f"expected created=false on post-write init: {res}")
    check(
        res["data"]["contacts"] == expected_seed_counts["contacts"] + 1
        and res["data"]["notes"] == expected_seed_counts["notes"]
        and res["data"]["followups"] == expected_seed_counts["followups"]
        and res["data"]["audit_entries"] == 1,
        f"post-write init altered DB counts: {res['data']}",
    )
    rc_show, res_show = run_crm(current_step, current_feature, ["contact", "show", str(contact_id)])
    check(rc_show == 0 and res_show.get("ok") is True and res_show["data"]["contact"] == contact, f"post-write init lost added contact: {res_show}")
    record_step(current_step, current_feature, current_entry, True, f"post-write init returned created=false and preserved added contact id={contact_id} and audit_entries=1")

    current_step, current_feature, current_entry = "contact.add.duplicates", "contact-add-duplicates", "./crm contact add"
    before_org1 = datetime.now(timezone.utc)
    rc, res1 = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "organization", "--name", "100% Real_Corp"],
        actor_env="outreach-agent",
    )
    after_org1 = datetime.now(timezone.utc)
    check(rc == 0 and res1.get("ok") is True, f"first org add failed: {res1}")
    org1 = res1["data"]["contact"]
    check(org1["email"] is None and res1["data"]["audit_id"] == 2, f"unexpected org1: {res1}")
    check_utc_recent(org1["created_at"], before_org1, after_org1, "org1.created_at")
    audit_windows[2] = (before_org1, after_org1)
    before_org2 = datetime.now(timezone.utc)
    rc, res2 = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "organization", "--name", "100% Real_Corp"],
        actor_env="outreach-agent",
    )
    after_org2 = datetime.now(timezone.utc)
    check(rc == 0 and res2.get("ok") is True, f"second org add failed: {res2}")
    org2 = res2["data"]["contact"]
    check(org2["id"] > org1["id"] and org2["email"] is None and res2["data"]["audit_id"] == 3, f"unexpected org2: {res2}")
    check_utc_recent(org2["created_at"], before_org2, after_org2, "org2.created_at")
    audit_windows[3] = (before_org2, after_org2)
    before_decoy = datetime.now(timezone.utc)
    rc, res_decoy = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "organization", "--name", "100x RealXCorp"],
        actor_env="outreach-agent",
    )
    after_decoy = datetime.now(timezone.utc)
    check(rc == 0 and res_decoy.get("ok") is True, f"decoy org add failed: {res_decoy}")
    decoy_org = res_decoy["data"]["contact"]
    check(decoy_org["id"] > org2["id"] and decoy_org["email"] is None and res_decoy["data"]["audit_id"] == 4, f"unexpected decoy_org: {res_decoy}")
    check_utc_recent(decoy_org["created_at"], before_decoy, after_decoy, "decoy_org.created_at")
    audit_windows[4] = (before_decoy, after_decoy)
    record_step(current_step, current_feature, current_entry, True, f"created duplicate orgs ids=[{org1['id']}, {org2['id']}] and LIKE decoy id={decoy_org['id']} with email=null")

    current_step, current_feature, current_entry = "note.add.email", "note-add-channel", "./crm note add"
    before_note1 = datetime.now(timezone.utc)
    rc, res = run_crm(
        current_step,
        current_feature,
        ["note", "add", "--contact", str(contact_id), "--channel", "email", "--body", "  Sent v1 project scope.  "],
        actor_env="outreach-agent",
    )
    after_note1 = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "note.add", f"note add failed: {res}")
    note1 = res["data"]["note"]
    note1_id = note1["id"]
    check(isinstance(note1_id, int) and note1_id > 0, f"invalid note id: {note1_id!r}")
    check(note1["contact_id"] == contact_id and note1["channel"] == "email", f"unexpected note1: {note1}")
    check(note1["body"] == "Sent v1 project scope.", f"note body not trimmed: {note1}")
    check_utc_recent(note1["created_at"], before_note1, after_note1, "note1.created_at")
    check(res["data"]["audit_id"] == 5, f"expected audit_id=5, got {res['data']}")
    audit_windows[5] = (before_note1, after_note1)
    record_step(current_step, current_feature, current_entry, True, f"created email note id={note1_id} on contact id={contact_id}")

    current_step, current_feature, current_entry = "note.add.default", "note-add-default", "./crm note add"
    before_note2 = datetime.now(timezone.utc)
    rc, res = run_crm(
        current_step,
        current_feature,
        ["note", "add", "--contact", str(contact_id), "--body", "Follow-up call prep."],
        actor_env="outreach-agent",
    )
    after_note2 = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "note.add", f"default note add failed: {res}")
    note2 = res["data"]["note"]
    note2_id = note2["id"]
    check(note2_id > note1_id and note2["channel"] == "note" and note2["body"] == "Follow-up call prep.", f"unexpected note2: {note2}")
    check_utc_recent(note2["created_at"], before_note2, after_note2, "note2.created_at")
    check(res["data"]["audit_id"] == 6, f"expected audit_id=6, got {res['data']}")
    audit_windows[6] = (before_note2, after_note2)
    record_step(current_step, current_feature, current_entry, True, f"created default-channel note id={note2_id} on contact id={contact_id}")

    # Create 3 follow-ups on contact_id to verify full (due_at ASC, id ASC) ordering:
    # - followup_early1 (lowest id, earlier due_at) and followup (middle id, today due_at): id order == due_at order
    # - followup (middle id, today due_at) and followup_early2 (highest id, earlier due_at): id order opposite to due_at order
    # - followup_early1 and followup_early2 share due_at: tests id ASC tie-break
    current_step, current_feature, current_entry = "followup.add.full_timestamp", "followup-add", "./crm followup add"
    probe_due_ts = "2025-03-15T14:30:00Z"
    before_fup1 = datetime.now(timezone.utc)
    rc, res = run_crm(
        current_step,
        current_feature,
        ["followup", "add", "--contact", str(contact_id), "--summary", "Check exact boundary", "--due", probe_due_ts],
        actor_env="  outreach-agent  ",
    )
    after_fup1 = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.add", f"full-timestamp followup add failed: {res}")
    followup_early1 = res["data"]["followup"]
    followup_early1_id = followup_early1["id"]
    check(isinstance(followup_early1_id, int) and followup_early1_id > 0, f"invalid followup_early1 id: {followup_early1_id!r}")
    check(followup_early1["due_at"] == probe_due_ts, f"full-timestamp --due was altered: got {followup_early1['due_at']!r}, expected {probe_due_ts!r}")
    check(followup_early1["status"] == "open" and followup_early1["closed_at"] is None, f"unexpected followup_early1 status: {followup_early1}")
    check_utc_recent(followup_early1["created_at"], before_fup1, after_fup1, "followup_early1.created_at")
    check(res["data"]["audit_id"] == 7, f"expected audit_id=7, got {res['data']}")
    audit_windows[7] = (before_fup1, after_fup1)
    record_step(current_step, current_feature, current_entry, True, f"created full-timestamp followup id={followup_early1_id} due {probe_due_ts}")

    current_step, current_feature, current_entry = "followup.add", "followup-add", "./crm followup add"
    today_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    before_fup2 = datetime.now(timezone.utc)
    rc, res = run_crm(
        current_step,
        current_feature,
        ["followup", "add", "--contact", str(contact_id), "--summary", "  Review scope reply  ", "--due", today_utc],
        actor_env="outreach-agent",
    )
    after_fup2 = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.add", f"followup add failed: {res}")
    followup = res["data"]["followup"]
    followup_id = followup["id"]
    check(followup_id > followup_early1_id, f"expected followup id > {followup_early1_id}, got {followup_id}")
    check(followup["contact_id"] == contact_id, f"followup contact_id mismatch: {followup}")
    check(followup["summary"] == "Review scope reply", f"followup summary not trimmed: {followup}")
    check(followup["due_at"] == f"{today_utc}T00:00:00Z", f"unexpected due_at: {followup}")
    check(followup["status"] == "open" and followup["closed_at"] is None, f"unexpected followup status: {followup}")
    followup_created_dt = check_utc_recent(followup["created_at"], before_fup2, after_fup2, "followup.created_at")
    check(res["data"]["audit_id"] == 8, f"expected audit_id=8, got {res['data']}")
    audit_windows[8] = (before_fup2, after_fup2)
    record_step(current_step, current_feature, current_entry, True, f"created date-only followup id={followup_id} due {followup['due_at']}")

    current_step, current_feature, current_entry = "followup.add.tiebreak", "followup-add", "./crm followup add"
    before_fup3 = datetime.now(timezone.utc)
    rc, res = run_crm(
        current_step,
        current_feature,
        ["followup", "add", "--contact", str(contact_id), "--summary", "Tie-break same due_at", "--due", probe_due_ts],
        actor_env="outreach-agent",
    )
    after_fup3 = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.add", f"tiebreak followup add failed: {res}")
    followup_early2 = res["data"]["followup"]
    followup_early2_id = followup_early2["id"]
    check(followup_early2_id > followup_id, f"expected followup_early2 id > {followup_id}, got {followup_early2_id}")
    check(followup_early2["due_at"] == probe_due_ts, f"tiebreak --due mismatch: {followup_early2}")
    check(followup_early2["status"] == "open" and followup_early2["closed_at"] is None, f"unexpected followup_early2 status: {followup_early2}")
    check_utc_recent(followup_early2["created_at"], before_fup3, after_fup3, "followup_early2.created_at")
    check(res["data"]["audit_id"] == 9, f"expected audit_id=9, got {res['data']}")
    audit_windows[9] = (before_fup3, after_fup3)
    record_step(current_step, current_feature, current_entry, True, f"created tie-break followup id={followup_early2_id} sharing due_at={probe_due_ts} with id={followup_early1_id}")

    all_followups_open = list(seed["followups"]) + [followup_early1, followup, followup_early2]

    def expected_due_ids_at(cutoff_ts: str, followups_pool: List[Dict[str, Any]]) -> List[int]:
        matching = [f for f in followups_pool if f["status"] == "open" and f["due_at"] <= cutoff_ts]
        matching.sort(key=lambda f: (f["due_at"], f["id"]))
        return [f["id"] for f in matching]

    current_step, current_feature, current_entry = "followup.due.before_close", "followup-due", "./crm followup due"
    before_due = datetime.now(timezone.utc)
    rc, res = run_crm(current_step, current_feature, ["followup", "due"])
    after_due = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.due", f"followup due failed: {res}")
    as_of = res["data"]["as_of"]
    check_utc_recent(as_of, before_due, after_due, "followup.due.as_of")
    due_items = res["data"]["followups"]
    due_ids = [item["id"] for item in due_items]
    expected_due_before_close = expected_due_ids_at(as_of, all_followups_open)
    check(due_ids == expected_due_before_close, f"due list mismatch: got {due_ids}, expected {expected_due_before_close}")
    check(
        followup_early1_id in due_ids and followup_early2_id in due_ids and followup_id in due_ids,
        f"new followups missing from due list: {due_ids}",
    )
    check(
        due_ids.index(followup_early1_id) < due_ids.index(followup_early2_id) < due_ids.index(followup_id),
        f"due list did not preserve (due_at ASC, id ASC) for probe followups: {due_ids}",
    )
    new_due_item = next(item for item in due_items if item["id"] == followup_id)
    check(
        new_due_item["contact"] == {"id": contact_id, "kind": "person", "name": "Ada Lovelace"},
        f"embedded contact mismatch in due list: {new_due_item}",
    )
    record_step(current_step, current_feature, current_entry, True, f"due list verified (due_at, id) ascending against UTC clock (as_of={as_of}, ids={due_ids})")

    current_step, current_feature, current_entry = "followup.due.date_only_as_of", "followup-due", "./crm followup due"
    rc, res = run_crm(current_step, current_feature, ["followup", "due", "--as-of", "2025-03-15"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.due", f"date-only --as-of failed: {res}")
    check(res["data"]["as_of"] == "2025-03-15T23:59:59Z", f"date-only --as-of did not normalize to 23:59:59Z: {res['data']}")
    cutoff_ids = [item["id"] for item in res["data"]["followups"]]
    expected_date_cutoff = expected_due_ids_at("2025-03-15T23:59:59Z", all_followups_open)
    check(cutoff_ids == expected_date_cutoff, f"date-only --as-of IDs mismatch: got {cutoff_ids}, expected {expected_date_cutoff}")
    check(followup_early1_id in cutoff_ids and followup_early2_id in cutoff_ids, f"probe followups ({probe_due_ts}) missing from date-only --as-of 2025-03-15: {cutoff_ids}")
    record_step(current_step, current_feature, current_entry, True, f"date-only --as-of normalized to 23:59:59Z and matched seed-derived IDs {cutoff_ids}")

    current_step, current_feature, current_entry = "followup.due.exact_boundary", "followup-due", "./crm followup due"
    rc, res_eq = run_crm(current_step, current_feature, ["followup", "due", "--as-of", probe_due_ts])
    check(rc == 0 and res_eq.get("ok") is True and res_eq.get("command") == "followup.due", f"exact-boundary --as-of failed: {res_eq}")
    check(res_eq["data"]["as_of"] == probe_due_ts, f"full-timestamp --as-of altered: got {res_eq['data']['as_of']!r}, expected {probe_due_ts!r}")
    eq_ids = [item["id"] for item in res_eq["data"]["followups"]]
    expected_eq_ids = expected_due_ids_at(probe_due_ts, all_followups_open)
    check(
        eq_ids == expected_eq_ids and followup_early1_id in eq_ids and followup_early2_id in eq_ids,
        f"due_at == as_of boundary failed: got {eq_ids}, expected {expected_eq_ids}",
    )
    one_sec_before = "2025-03-15T14:29:59Z"
    rc, res_lt = run_crm(current_step, current_feature, ["followup", "due", "--as-of", one_sec_before])
    check(rc == 0 and res_lt.get("ok") is True, f"pre-boundary --as-of failed: {res_lt}")
    check(res_lt["data"]["as_of"] == one_sec_before, f"full-timestamp --as-of altered: got {res_lt['data']['as_of']!r}, expected {one_sec_before!r}")
    lt_ids = [item["id"] for item in res_lt["data"]["followups"]]
    expected_lt_ids = expected_due_ids_at(one_sec_before, all_followups_open)
    check(
        lt_ids == expected_lt_ids and followup_early1_id not in lt_ids and followup_early2_id not in lt_ids,
        f"due_at > as_of leaked into results: got {lt_ids}, expected {expected_lt_ids}",
    )
    record_step(current_step, current_feature, current_entry, True, f"full-timestamp --as-of preserved exact timestamp and included due_at == as_of ({probe_due_ts}) while excluding +1s")

    current_step, current_feature, current_entry = "contact.show.before_close", "contact-show", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(contact_id)])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.show", f"contact show failed: {res}")
    check(res["data"]["contact"] == contact, f"contact show record mismatch: {res['data']['contact']}")
    check([n["id"] for n in res["data"]["notes"]] == [note1_id, note2_id], f"notes not ordered ascending [{note1_id}, {note2_id}]: {res['data']['notes']}")
    check(
        [f["id"] for f in res["data"]["followups"]] == [followup_early1_id, followup_early2_id, followup_id],
        f"followups not ordered by (due_at ASC, id ASC) [{followup_early1_id}, {followup_early2_id}, {followup_id}]: {res['data']['followups']}",
    )
    check(all(f["status"] == "open" for f in res["data"]["followups"]), f"expected open followups before close: {res['data']['followups']}")
    record_step(current_step, current_feature, current_entry, True, f"contact id={contact_id} shows ascending notes [{note1_id}, {note2_id}] and (due_at, id)-ascending followups [{followup_early1_id}, {followup_early2_id}, {followup_id}]")

    current_step, current_feature, current_entry = "followup.close", "followup-close", "./crm followup close"
    before_close = datetime.now(timezone.utc)
    rc, res = run_crm(
        current_step,
        current_feature,
        ["followup", "close", str(followup_id), "--actor", "  triage-agent  "],
        actor_env="outreach-agent",
    )
    after_close = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.close", f"followup close failed: {res}")
    closed_followup = res["data"]["followup"]
    check(closed_followup["id"] == followup_id and closed_followup["status"] == "closed", f"unexpected closed followup: {closed_followup}")
    closed_dt = check_utc_recent(closed_followup["closed_at"], before_close, after_close, "followup.closed_at")
    check(closed_dt >= followup_created_dt, f"followup.closed_at ({closed_followup['closed_at']}) < created_at ({followup['created_at']})")
    check(res["data"]["audit_id"] == 10, f"expected audit_id=10, got {res['data']}")
    audit_windows[10] = (before_close, after_close)
    closed_at = closed_followup["closed_at"]
    record_step(current_step, current_feature, current_entry, True, f"closed followup id={followup_id} at {closed_at} (>= created_at) with padded --actor override")

    current_step, current_feature, current_entry = "followup.due.after_close", "followup-due", "./crm followup due"
    rc, res = run_crm(current_step, current_feature, ["followup", "due"])
    check(rc == 0 and res.get("ok") is True, f"followup due after close failed: {res}")
    due_after_ids = [item["id"] for item in res["data"]["followups"]]
    expected_after_close = expected_due_ids_at(res["data"]["as_of"], list(seed["followups"]) + [followup_early1, followup_early2])
    check(followup_id not in due_after_ids, f"closed followup id={followup_id} still in due list: {due_after_ids}")
    check(due_after_ids == expected_after_close, f"due list after close mismatch: got {due_after_ids}, expected {expected_after_close}")
    record_step(current_step, current_feature, current_entry, True, f"closed followup id={followup_id} removed from due list")

    current_step, current_feature, current_entry = "contact.show.after_close", "contact-show", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(contact_id)])
    check(rc == 0 and res.get("ok") is True, f"contact show after close failed: {res}")
    persisted_followups = res["data"]["followups"]
    check(
        [f["id"] for f in persisted_followups] == [followup_early1_id, followup_early2_id, followup_id]
        and persisted_followups[0]["status"] == "open"
        and persisted_followups[1]["status"] == "open"
        and persisted_followups[2]["status"] == "closed"
        and persisted_followups[2]["closed_at"] == closed_at,
        f"followup close did not persist in DB: {persisted_followups}",
    )
    record_step(current_step, current_feature, current_entry, True, f"contact show confirmed persisted status=closed and closed_at={closed_at}")

    current_step, current_feature, current_entry = "followup.close.already_closed", "followup-close-idempotency-guard", "./crm followup close"
    rc, res = run_crm(
        current_step,
        current_feature,
        ["followup", "close", str(followup_id), "--actor", "triage-agent"],
    )
    check_error(rc, res, 1, "already_closed", "followup.close", current_step)
    record_step(current_step, current_feature, current_entry, True, "closing an already-closed followup returned exit 1 and already_closed")

    # Phase 4: List and filter checks (full list via --limit 500, LIKE decoy exclusion, mid-string probe, seed-derived limit IDs).
    current_step, current_feature, current_entry = "contact.list.all", "contact-list", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "500"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.list", f"contact list failed: {res}")
    all_contacts = res["data"]["contacts"]
    all_ids = [c["id"] for c in all_contacts]
    check(len(all_contacts) == expected_seed_counts["contacts"] + 4, f"expected {expected_seed_counts['contacts'] + 4} contacts, got {len(all_contacts)}")
    check(all_ids == sorted(all_ids), f"contact list not sorted ascending: {all_ids}")
    for cid in (contact_id, org1["id"], org2["id"], decoy_org["id"]):
        check(cid in all_ids, f"added contact id={cid} missing from contact list: {all_ids}")
    record_step(current_step, current_feature, current_entry, True, f"contact list --limit 500 returned {len(all_contacts)} contacts in ascending id order")

    current_step, current_feature, current_entry = "contact.list.filter", "contact-list", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--name", "100% real_"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.list", f"contact list filter failed: {res}")
    filtered_contacts = res["data"]["contacts"]
    filtered_ids = [c["id"] for c in filtered_contacts]
    check(filtered_ids == [org1["id"], org2["id"]] and decoy_org["id"] not in filtered_ids, f"literal substring filter mismatch (decoy id={decoy_org['id']}): {filtered_contacts}")
    record_step(current_step, current_feature, current_entry, True, f"contact list --name matched literal % and _ case-insensitively and excluded decoy id={decoy_org['id']} ('100x RealXCorp')")

    current_step, current_feature, current_entry = "contact.list.filter_midstring", "contact-list", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--name", "lovelace", "--limit", "500"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.list", f"mid-string filter failed: {res}")
    expected_mid_ids = [c["id"] for c in all_contacts if "lovelace" in c["name"].casefold()]
    mid_ids = [c["id"] for c in res["data"]["contacts"]]
    check(mid_ids == expected_mid_ids and contact_id in mid_ids, f"mid-string --name 'lovelace' mismatch: got {mid_ids}, expected {expected_mid_ids}")
    rc, res_mid_org = run_crm(current_step, current_feature, ["contact", "list", "--name", "real_c", "--limit", "500"])
    check(rc == 0 and res_mid_org.get("ok") is True, f"mid-string org filter failed: {res_mid_org}")
    mid_org_ids = [c["id"] for c in res_mid_org["data"]["contacts"]]
    check(mid_org_ids == [org1["id"], org2["id"]] and decoy_org["id"] not in mid_org_ids, f"mid-string --name 'real_c' mismatch: {mid_org_ids}")
    record_step(current_step, current_feature, current_entry, True, f"mid-string --name probes ('lovelace', 'real_c') matched non-prefix substrings")

    current_step, current_feature, current_entry = "contact.list.limit", "contact-list", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "2"])
    check(rc == 0 and res.get("ok") is True, f"contact list --limit 2 failed: {res}")
    expected_first_two = all_ids[:2]
    check([c["id"] for c in res["data"]["contacts"]] == expected_first_two, f"contact list --limit 2 mismatch: got {res['data']['contacts']}, expected IDs {expected_first_two}")
    record_step(current_step, current_feature, current_entry, True, f"contact list --limit 2 returned seed-derived IDs {expected_first_two}")

    # Phase 5: Error envelopes and guard checks on initialized DB.
    missing_contact_id = max(all_ids, default=0) + 9000
    missing_followup_id = max([f["id"] for f in seed["followups"]] + [followup_early1_id, followup_id, followup_early2_id], default=0) + 9000

    current_step, current_feature, current_entry = "guard.missing_actor", "error-exit-mapping", "./crm contact add"
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "No Actor"])
    check_error(rc, res, 2, "missing_actor", "contact.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "write without actor exited 2 with missing_actor")

    current_step, current_feature, current_entry = "guard.blank_actor_override", "audit-actor-override", "./crm contact add"
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Blank Actor", "--actor", "   "],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "missing_actor", "contact.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "whitespace-only --actor exited 2 with missing_actor without env fallback")

    current_step, current_feature, current_entry = "guard.whitespace_env_actor", "audit-actor-override", "./crm contact add"
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Blank Env Actor"],
        actor_env="   ",
    )
    check_error(rc, res, 2, "missing_actor", "contact.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "whitespace-only AGENT_CRM_ACTOR exited 2 with missing_actor")

    current_step, current_feature, current_entry = "guard.invalid_kind", "contact-add", "./crm contact add"
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "robot", "--name", "Bad Kind"],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "invalid_args", "contact.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "invalid --kind exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.blank_email", "contact-add", "./crm contact add"
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Blank Email", "--email", "   "],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "invalid_args", "contact.add", "whitespace --email")
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Empty Email", "--email", ""],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "invalid_args", "contact.add", "empty --email")
    record_step(current_step, current_feature, current_entry, True, "blank and empty --email exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.invalid_id", "error-exit-mapping", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", "abc"])
    check_error(rc, res, 2, "invalid_args", "contact.show", "contact show abc")
    rc, res = run_crm(current_step, current_feature, ["contact", "show", "0"])
    check_error(rc, res, 2, "invalid_args", "contact.show", "contact show 0")
    rc, res = run_crm(current_step, current_feature, ["contact", "show", "-1"])
    check_error(rc, res, 2, "invalid_args", "contact.show", "contact show -1")
    rc, res = run_crm(
        current_step, current_feature,
        ["note", "add", "--contact", "0", "--body", "Zero id"],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "invalid_args", "note.add", "note add --contact 0")
    rc, res = run_crm(current_step, current_feature, ["followup", "close", "abc", "--actor", "triage-agent"])
    check_error(rc, res, 2, "invalid_args", "followup.close", "followup close abc")
    rc, res = run_crm(current_step, current_feature, ["followup", "close", "0", "--actor", "triage-agent"])
    check_error(rc, res, 2, "invalid_args", "followup.close", "followup close 0")
    record_step(current_step, current_feature, current_entry, True, "non-integer, zero, and negative IDs exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.extra_positional", "error-flag-strictness", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(contact_id), "extra"])
    check_error(rc, res, 2, "invalid_args", "contact.show", "contact show extra positional")
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "extra"])
    check_error(rc, res, 2, "invalid_args", "contact.list", "contact list extra positional")
    rc, res = run_crm(current_step, current_feature, ["followup", "close", str(followup_id), "extra", "--actor", "triage-agent"])
    check_error(rc, res, 2, "invalid_args", "followup.close", "followup close extra positional")
    record_step(current_step, current_feature, current_entry, True, "extra positional arguments exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.invalid_channel", "note-add-channel", "./crm note add"
    rc, res = run_crm(
        current_step, current_feature,
        ["note", "add", "--contact", str(contact_id), "--channel", "sms", "--body", "Bad channel"],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "invalid_args", "note.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "invalid --channel exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.duplicate_flag", "error-flag-strictness", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "2", "--limit", "3"])
    check_error(rc, res, 2, "invalid_args", "contact.list", current_step)
    record_step(current_step, current_feature, current_entry, True, "duplicate flag --limit exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.invalid_calendar_date", "followup-add", "./crm followup add"
    rc, res = run_crm(
        current_step, current_feature,
        ["followup", "add", "--contact", str(contact_id), "--summary", "Bad date", "--due", "2026-02-30"],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "invalid_args", "followup.add", "followup add --due 2026-02-30")
    rc, res = run_crm(current_step, current_feature, ["followup", "due", "--as-of", "2026-02-30"])
    check_error(rc, res, 2, "invalid_args", "followup.due", "followup due --as-of 2026-02-30")
    rc, res = run_crm(current_step, current_feature, ["followup", "due", "--as-of", "2026-02-30T12:00:00Z"])
    check_error(rc, res, 2, "invalid_args", "followup.due", "followup due --as-of 2026-02-30T12:00:00Z")
    record_step(current_step, current_feature, current_entry, True, "invalid calendar date 2026-02-30 rejected with exit 2 and invalid_args")

    current_step, current_feature, current_entry = "guard.not_found_contact", "note-add-missing-contact", "./crm note add"
    rc, res = run_crm(
        current_step, current_feature,
        ["note", "add", "--contact", str(missing_contact_id), "--body", "Orphan note"],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 1, "not_found", "note.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "note add for missing contact exited 1 with not_found")

    current_step, current_feature, current_entry = "guard.not_found_followup_contact", "followup-add", "./crm followup add"
    rc, res = run_crm(
        current_step, current_feature,
        ["followup", "add", "--contact", str(missing_contact_id), "--summary", "Orphan followup", "--due", today_utc],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 1, "not_found", "followup.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "followup add for missing contact exited 1 with not_found")

    current_step, current_feature, current_entry = "guard.not_found_followup_close", "followup-close", "./crm followup close"
    rc, res = run_crm(
        current_step, current_feature,
        ["followup", "close", str(missing_followup_id), "--actor", "triage-agent"],
    )
    check_error(rc, res, 1, "not_found", "followup.close", current_step)
    record_step(current_step, current_feature, current_entry, True, "followup close for missing ID exited 1 with not_found")

    current_step, current_feature, current_entry = "guard.not_found_show", "contact-show", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(missing_contact_id)])
    check_error(rc, res, 1, "not_found", "contact.show", current_step)
    record_step(current_step, current_feature, current_entry, True, "contact show for missing contact exited 1 with not_found")

    current_step, current_feature, current_entry = "guard.abbreviated_flag", "error-flag-strictness", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--lim", "5"])
    check_error(rc, res, 2, "invalid_args", "contact.list", current_step)
    record_step(current_step, current_feature, current_entry, True, "abbreviated flag --lim exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.equals_flag", "error-flag-strictness", "./crm contact add"
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind=person", "--name=Ada", "--actor=a"])
    check_error(rc, res, 2, "invalid_args", "contact.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "--flag=value syntax exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.actor_on_read", "error-flag-strictness", "./crm contact list"
    for label, argv, expected_cmd in (
        ("contact list --actor", ["contact", "list", "--actor", "a"], "contact.list"),
        ("contact show --actor", ["contact", "show", str(contact_id), "--actor", "a"], "contact.show"),
        ("followup due --actor", ["followup", "due", "--actor", "a"], "followup.due"),
        ("cadence due --actor", ["cadence", "due", "--actor", "a"], "cadence.due"),
        ("note list --actor", ["note", "list", "--actor", "a"], "note.list"),
        ("audit --actor", ["audit", "--actor", "a"], "audit"),
        ("verify-audit --actor", ["verify-audit", "--actor", "a"], "verify-audit"),
        ("status --actor", ["status", "--actor", "a"], "status"),
        ("init --actor", ["init", "--actor", "a"], "init"),
    ):
        rc, res = run_crm(current_step, current_feature, argv)
        check_error(rc, res, 2, "invalid_args", expected_cmd, label)
    record_step(current_step, current_feature, current_entry, True, "--actor rejected with exit 2 and invalid_args on all read commands and init")

    current_step, current_feature, current_entry = "guard.limit_bounds", "error-exit-mapping", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "501"])
    check_error(rc, res, 2, "invalid_args", "contact.list", "contact list --limit 501")
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "0"])
    check_error(rc, res, 2, "invalid_args", "contact.list", "contact list --limit 0")
    rc, res = run_crm(current_step, current_feature, ["audit", "--limit", "501"])
    check_error(rc, res, 2, "invalid_args", "audit", "audit --limit 501")
    record_step(current_step, current_feature, current_entry, True, "out-of-range --limit (0, 501) exited 2 with invalid_args")

    # Phase 6: Audit trail verification (trimmed actors, changes payloads, clock-checked timestamps, zero failed-write entries, --by exact match, --limit).
    current_step, current_feature, current_entry = "audit.all", "audit-write-attribution", "./crm audit"
    rc, res = run_crm(current_step, current_feature, ["audit"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "audit", f"audit failed: {res}")
    entries = res["data"]["entries"]
    check(len(entries) == 10, f"expected exactly 10 audit entries (0 from failed writes), got {len(entries)}: {entries}")
    check([e["id"] for e in entries] == [10, 9, 8, 7, 6, 5, 4, 3, 2, 1], f"audit entries not newest-first [10..1]: {entries}")
    expected_audit = [
        ("triage-agent", "followup.close", "followup", followup_id, {"status": {"from": "open", "to": "closed"}, "closed_at": {"from": None, "to": closed_at}}),
        ("outreach-agent", "followup.add", "followup", followup_early2_id, followup_early2),
        ("outreach-agent", "followup.add", "followup", followup_id, followup),
        ("outreach-agent", "followup.add", "followup", followup_early1_id, followup_early1),
        ("outreach-agent", "note.add", "note", note2_id, note2),
        ("outreach-agent", "note.add", "note", note1_id, note1),
        ("outreach-agent", "contact.add", "contact", decoy_org["id"], decoy_org),
        ("outreach-agent", "contact.add", "contact", org2["id"], org2),
        ("outreach-agent", "contact.add", "contact", org1["id"], org1),
        ("outreach-agent", "contact.add", "contact", contact_id, contact),
    ]
    for entry, (exp_actor, exp_action, exp_type, exp_id, exp_changes) in zip(entries, expected_audit):
        check(entry["actor"] == exp_actor, f"audit actor mismatch for {exp_action}: got {entry['actor']!r}, expected {exp_actor!r}")
        check(entry["action"] == exp_action, f"audit action mismatch: {entry}")
        check(entry["entity_type"] == exp_type, f"audit entity_type mismatch: {entry}")
        check(entry["entity_id"] == exp_id, f"audit entity_id mismatch: {entry}")
        check(entry["changes"] == exp_changes, f"audit changes mismatch for {exp_action}: got {entry['changes']!r}, expected {exp_changes!r}")
        check(entry.get("undecodable") is False, f"expected undecodable=false on clean audit entry: {entry}")
        win_before, win_after = audit_windows[entry["id"]]
        check_utc_recent(entry["created_at"], win_before, win_after, f"audit[{entry['id']}].created_at")
    record_step(current_step, current_feature, current_entry, True, "verified 10 audit entries with trimmed actors, entity IDs, changes payloads, current UTC timestamps, and zero failed-write entries")

    current_step, current_feature, current_entry = "audit.by_exact", "audit-filter-and-limit", "./crm audit"
    rc, res = run_crm(current_step, current_feature, ["audit", "--by", "  triage-agent  "])
    check(rc == 0 and res.get("ok") is True, f"audit --by exact failed: {res}")
    filtered = res["data"]["entries"]
    check(
        len(filtered) == 1 and filtered[0]["actor"] == "triage-agent" and filtered[0]["action"] == "followup.close",
        f"unexpected exact --by entries: {filtered}",
    )
    record_step(current_step, current_feature, current_entry, True, "audit --by trimmed whitespace and matched exact actor triage-agent")

    current_step, current_feature, current_entry = "audit.by_non_substring", "audit-filter-and-limit", "./crm audit"
    rc, res = run_crm(current_step, current_feature, ["audit", "--by", "triage"])
    check(rc == 0 and res.get("ok") is True, f"audit --by substring probe failed: {res}")
    check(res["data"]["entries"] == [], f"audit --by matched substring unexpectedly: {res['data']['entries']}")
    record_step(current_step, current_feature, current_entry, True, "audit --by partial substring returned [] (exact match)")

    current_step, current_feature, current_entry = "audit.limit", "audit-filter-and-limit", "./crm audit"
    rc, res = run_crm(current_step, current_feature, ["audit", "--limit", "2"])
    check(rc == 0 and res.get("ok") is True, f"audit --limit 2 failed: {res}")
    check([e["id"] for e in res["data"]["entries"]] == [10, 9], f"audit --limit 2 mismatch: {res['data']['entries']}")
    record_step(current_step, current_feature, current_entry, True, "audit --limit 2 returned IDs [10, 9]")

    # Phase 6b: Default --limit 20 verification on both contact list and audit (>20 rows in DB).
    current_step, current_feature, current_entry = "default_limit.twenty", "contact-list", "./crm contact list"
    extra_needed = max(0, 21 - len(all_contacts), 21 - len(entries))
    for i in range(extra_needed):
        rc_extra, res_extra = run_crm(
            current_step, current_feature,
            ["contact", "add", "--kind", "person", "--name", f"Limit Probe {i + 1}"],
            actor_env="limit-agent",
        )
        check(rc_extra == 0 and res_extra.get("ok") is True, f"limit probe contact add failed: {res_extra}")
    rc, res_cl = run_crm(current_step, current_feature, ["contact", "list"])
    check(rc == 0 and res_cl.get("ok") is True, f"default-limit contact list failed: {res_cl}")
    check(len(res_cl["data"]["contacts"]) == 20, f"expected default contact list limit=20 with >=21 contacts, got {len(res_cl['data']['contacts'])}")
    rc, res_au = run_crm(current_step, "audit-filter-and-limit", ["audit"])
    check(rc == 0 and res_au.get("ok") is True, f"default-limit audit failed: {res_au}")
    check(len(res_au["data"]["entries"]) == 20, f"expected default audit limit=20 with >=21 entries, got {len(res_au['data']['entries'])}")
    record_step(current_step, current_feature, current_entry, True, "default --limit returned exactly 20 contacts and 20 audit entries when >20 rows exist")

    # Phase 7: Reset safety guards, reset execution, and full-row read-back against demo.json.
    current_step, current_feature, current_entry = "reset.guard_missing_yes", "reset-guards", "./crm reset"
    rc, res = run_crm(current_step, current_feature, ["reset", "--actor", "triage-agent"])
    check_error(rc, res, 2, "invalid_args", "reset", current_step)
    record_step(current_step, current_feature, current_entry, True, "reset without --yes exited 2 with invalid_args")

    current_step, current_feature, current_entry = "reset.guard_abbreviated_yes", "reset-guards", "./crm reset"
    rc, res = run_crm(current_step, current_feature, ["reset", "--y", "--actor", "triage-agent"])
    check_error(rc, res, 2, "invalid_args", "reset", current_step)
    record_step(current_step, current_feature, current_entry, True, "reset --y exited 2 with invalid_args")

    current_step, current_feature, current_entry = "reset.guard_missing_actor", "reset-guards", "./crm reset"
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes"])
    check_error(rc, res, 2, "missing_actor", "reset", current_step)
    record_step(current_step, current_feature, current_entry, True, "reset --yes without actor exited 2 with missing_actor")

    current_step, current_feature, current_entry = "reset.guard_db_intact", "reset-guards", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(contact_id)])
    check(rc == 0 and res.get("ok") is True and res["data"]["contact"]["id"] == contact_id, f"failed reset altered DB: {res}")
    record_step(current_step, current_feature, current_entry, True, "contact remained intact after rejected reset calls")

    current_step, current_feature, current_entry = "reset.execute", "reset-wipe-and-audit", "./crm reset"
    before_reset = datetime.now(timezone.utc)
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "triage-agent"])
    after_reset = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "reset", f"reset failed: {res}")
    check(res.get("mode") == "demo", f"expected top-level mode='demo' on reset: {res}")
    reset_data = res["data"]
    for key, count in expected_seed_counts.items():
        check(reset_data[key] == count, f"reset {key}={reset_data[key]}, expected {count}")
    check(reset_data["audit_entries"] == 1 and reset_data["audit_id"] == 1, f"unexpected reset audit counts: {reset_data}")
    record_step(current_step, current_feature, current_entry, True, f"reset reloaded demo counts {expected_seed_counts} with audit_id=1")

    current_step, current_feature, current_entry = "reset.full_readback", "reset-wipe-and-audit", "./crm contact list"
    expected_contacts = [expected_contact_output(c) for c in sorted(seed["contacts"], key=lambda c: c["id"])]
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "500"])
    check(rc == 0 and res.get("ok") is True, f"contact list after reset failed: {res}")
    check(res["data"]["contacts"] == expected_contacts, f"reset contacts mismatch: got {res['data']['contacts']!r}, expected {expected_contacts!r}")
    for expected_contact in expected_contacts:
        cid = expected_contact["id"]
        rc, show_res = run_crm(current_step, current_feature, ["contact", "show", str(cid)])
        check(rc == 0 and show_res.get("ok") is True, f"contact show {cid} after reset failed: {show_res}")
        check(show_res["data"]["contact"] == expected_contact, f"reset contact {cid} mismatch: {show_res['data']['contact']}")
        expected_notes = sorted([n for n in seed["notes"] if n["contact_id"] == cid], key=lambda n: n["id"])
        expected_fups = sorted([f for f in seed["followups"] if f["contact_id"] == cid], key=lambda f: (f["due_at"], f["id"]))
        check(show_res["data"]["notes"] == expected_notes, f"reset notes for contact {cid} mismatch: got {show_res['data']['notes']!r}, expected {expected_notes!r}")
        check(show_res["data"]["followups"] == expected_fups, f"reset followups for contact {cid} mismatch: got {show_res['data']['followups']!r}, expected {expected_fups!r}")
    record_step(current_step, current_feature, current_entry, True, "full-row read-back after reset matched every contact (with its seeded tier name), note, and followup in demo.json")

    current_step, current_feature, current_entry = "reset.audit_verify", "reset-wipe-and-audit", "./crm audit"
    rc, res = run_crm(current_step, current_feature, ["audit"])
    check(rc == 0 and res.get("ok") is True, f"audit after reset failed: {res}")
    reset_entries = res["data"]["entries"]
    check(len(reset_entries) == 1, f"expected 1 audit entry after reset, got {reset_entries}")
    re0 = reset_entries[0]
    check(
        re0["actor"] == "triage-agent"
        and re0["action"] == "reset"
        and re0["entity_type"] == "database"
        and re0["entity_id"] is None
        and re0["changes"] == expected_seed_counts
        and re0.get("undecodable") is False,
        f"unexpected reset audit entry: {re0}",
    )
    check_utc_recent(re0["created_at"], before_reset, after_reset, "reset.audit.created_at")
    record_step(current_step, current_feature, current_entry, True, "audit after reset contains only the reset database entry with current UTC timestamp")

    current_step, current_feature, current_entry = "audit.append_only.after_reset", "audit-append-only", "sqlite3"
    check_audit_append_only(work_db, "after reset")
    record_step(current_step, current_feature, current_entry, True, "audit_entries triggers after reset blocked DELETE, UPDATE, INSERT OR REPLACE id=1, wrong prev_hash, id gap, and omitted id with count unchanged")

    # Phase 7b: R1/R2 checks (status, legacy v1 refusal/rebuild, real-mode reset guard, crm_meta triggers, EXPECT_MODE, damaged status).
    current_step, current_feature, current_entry = "status.demo", "status-demo", "./crm status"
    rc, res = run_crm(current_step, current_feature, ["status"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "status", f"status failed: {res}")
    check(res.get("mode") == "demo", f"expected top-level mode='demo' on status: {res}")
    st_data = res["data"]
    check(st_data["kind"] == "current", f"expected kind='current', got {st_data}")
    check(st_data["mode"] == "demo", f"expected data.mode='demo', got {st_data}")
    check(st_data["schema_version"] == 5, f"expected schema_version=5, got {st_data}")
    check(isinstance(st_data["db_id"], str) and bool(re.fullmatch(r"[0-9a-f]{32}", st_data["db_id"])), f"invalid db_id: {st_data}")
    check(isinstance(st_data["head_hash"], str) and bool(re.fullmatch(r"[0-9a-f]{64}", st_data["head_hash"])), f"invalid head_hash: {st_data}")
    for key, count in expected_seed_counts.items():
        check(st_data[key] == count, f"status {key}={st_data[key]}, expected {count}")
    check(st_data["audit_entries"] == 1, f"expected audit_entries=1 after reset, got {st_data}")
    check(st_data["expect_mode_ok"] is True, f"expected expect_mode_ok=true: {st_data}")
    check(st_data["path_ok"] is True, f"expected path_ok=true on demo status: {st_data}")
    absent_status_db = Path(work_dir) / "status_absent.db"
    rc_abs, res_abs = run_crm(current_step, "status-absent-and-foreign", ["status"], db_env=str(absent_status_db))
    check(rc_abs == 0 and res_abs.get("ok") is True and res_abs.get("mode") is None, f"absent status failed: {res_abs}")
    abs_data = res_abs["data"]
    check(
        abs_data["kind"] == "absent"
        and abs_data["mode"] is None
        and abs_data["schema_version"] is None
        and abs_data["db_id"] is None
        and abs_data["head_hash"] is None
        and abs_data["contacts"] is None
        and abs_data["notes"] is None
        and abs_data["followups"] is None
        and abs_data["tiers"] is None
        and abs_data["audit_entries"] is None
        and abs_data["expect_mode_ok"] is None
        and abs_data["path_ok"] is None,
        f"unexpected absent status payload: {abs_data}",
    )
    rc_abs_em, res_abs_em = run_crm(
        current_step, "status-absent-and-foreign", ["status"], db_env=str(absent_status_db), expect_mode_env="demo",
    )
    check(
        rc_abs_em == 0 and res_abs_em.get("ok") is True and res_abs_em["data"]["kind"] == "absent" and res_abs_em["data"]["expect_mode_ok"] is None,
        f"absent status with EXPECT_MODE=demo should return expect_mode_ok=null: {res_abs_em}",
    )
    check(not absent_status_db.exists(), f"status created absent DB file: {absent_status_db}")
    for em_val in ("real", "invalid"):
        rc_ex, res_ex = run_crm(current_step, "status-expect-mode-exempt", ["status"], expect_mode_env=em_val)
        check(
            rc_ex == 0 and res_ex.get("ok") is True and res_ex["data"]["kind"] == "current" and res_ex["data"]["expect_mode_ok"] is False,
            f"status should stay exempt for AGENT_CRM_EXPECT_MODE={em_val!r}: {res_ex}",
        )
    record_step(current_step, current_feature, current_entry, True, "status reported demo schema_version=5 with db_id and head_hash, absent kind without creating file, and EXPECT_MODE exemption")

    current_step, current_feature, current_entry = "legacy.refused", "legacy-v1-and-real-guard", "./crm contact list"
    legacy_db = Path(work_dir) / "legacy_v1.db"
    v1_conn = sqlite3.connect(str(legacy_db))
    v1_conn.executescript(
        """
        CREATE TABLE contacts (
            id INTEGER PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('person', 'organization')),
            name TEXT NOT NULL,
            email TEXT,
            created_at TEXT NOT NULL
        );
        CREATE TABLE notes (
            id INTEGER PRIMARY KEY,
            contact_id INTEGER NOT NULL REFERENCES contacts(id),
            channel TEXT NOT NULL CHECK (channel IN ('note', 'call', 'email', 'meeting')),
            body TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE followups (
            id INTEGER PRIMARY KEY,
            contact_id INTEGER NOT NULL REFERENCES contacts(id),
            summary TEXT NOT NULL,
            due_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
            created_at TEXT NOT NULL,
            closed_at TEXT,
            CHECK ((status = 'open' AND closed_at IS NULL) OR (status = 'closed' AND closed_at IS NOT NULL))
        );
        CREATE TABLE audit_entries (
            id INTEGER PRIMARY KEY,
            actor TEXT NOT NULL,
            action TEXT NOT NULL CHECK (action IN ('contact.add', 'note.add', 'followup.add', 'followup.close', 'reset')),
            entity_type TEXT NOT NULL CHECK (entity_type IN ('contact', 'note', 'followup', 'database')),
            entity_id INTEGER,
            changes TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        INSERT INTO contacts (id, kind, name, email, created_at)
        VALUES (1, 'person', 'Legacy User', 'legacy@example.com', '2025-01-01T00:00:00Z');
        """
    )
    v1_conn.commit()
    v1_conn.close()
    v1_bytes = legacy_db.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(legacy_db))
    check_error(rc, res, 1, "db_error", "contact.list", "legacy v1 contact list")
    check("reset --yes" in res["error"]["message"], f"legacy v1 error missing reset hint: {res}")
    check(legacy_db.read_bytes() == v1_bytes, "legacy v1 bytes changed after refused read")
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(legacy_db))
    check_error(rc, res, 1, "db_error", "init", "legacy v1 init")
    check("reset --yes" in res["error"]["message"], f"legacy v1 init error missing reset hint: {res}")
    check(legacy_db.read_bytes() == v1_bytes, "legacy v1 bytes changed after refused init")
    rc, st_v1 = run_crm(current_step, "status-legacy-and-damaged", ["status"], db_env=str(legacy_db))
    check(
        rc == 0
        and st_v1.get("ok") is True
        and st_v1["data"]["kind"] == "legacy_v1"
        and st_v1["data"]["mode"] is None
        and st_v1["data"]["schema_version"] is None
        and st_v1["data"]["db_id"] is None
        and st_v1["data"]["head_hash"] is None
        and st_v1["data"]["expect_mode_ok"] is None
        and st_v1["data"]["contacts"] == 1
        and st_v1["data"]["tiers"] is None,
        f"unexpected legacy v1 status: {st_v1}",
    )
    check(legacy_db.read_bytes() == v1_bytes, "legacy v1 bytes changed after status")
    record_step(current_step, current_feature, current_entry, True, "legacy v1 DB refused on contact list and init with reset hint, reported legacy_v1 on status, bytes unchanged")

    current_step, current_feature, current_entry = "legacy.reset_rebuilds", "legacy-v1-and-real-guard", "./crm reset"
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "triage-agent"], db_env=str(legacy_db))
    check(rc == 0 and res.get("ok") is True and res.get("command") == "reset" and res.get("mode") == "demo", f"legacy reset failed: {res}")
    for key, count in expected_seed_counts.items():
        check(res["data"][key] == count, f"legacy reset {key}={res['data'][key]}, expected {count}")
    check(res["data"]["audit_entries"] == 1 and res["data"]["audit_id"] == 1, f"unexpected legacy reset audit counts: {res['data']}")
    rc, st_rebuilt = run_crm(current_step, current_feature, ["status"], db_env=str(legacy_db))
    check(
        rc == 0
        and st_rebuilt.get("ok") is True
        and st_rebuilt.get("mode") == "demo"
        and st_rebuilt["data"]["kind"] == "current"
        and st_rebuilt["data"]["mode"] == "demo"
        and st_rebuilt["data"]["schema_version"] == 5
        and isinstance(st_rebuilt["data"]["db_id"], str)
        and bool(re.fullmatch(r"[0-9a-f]{32}", st_rebuilt["data"]["db_id"]))
        and isinstance(st_rebuilt["data"]["head_hash"], str)
        and bool(re.fullmatch(r"[0-9a-f]{64}", st_rebuilt["data"]["head_hash"])),
        f"unexpected status after legacy reset: {st_rebuilt}",
    )
    record_step(current_step, current_feature, current_entry, True, "reset --yes rebuilt legacy v1 DB to schema v5 demo with demo counts, db_id, and head_hash")

    current_step, current_feature, current_entry = "meta.insert_or_replace_blocked", "meta-triggers", "sqlite3"
    meta_db = Path(work_dir) / "meta_probe.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(meta_db))
    check(rc == 0 and res.get("ok") is True, f"meta probe init failed: {res}")
    mconn = sqlite3.connect(str(meta_db))
    try:
        orig_meta = mconn.execute(
            "SELECT id, schema_version, mode, db_id, created_at, genesis_hash FROM crm_meta"
        ).fetchone()
        for label, sql in (
            (
                "INSERT OR REPLACE",
                "INSERT OR REPLACE INTO crm_meta (id, schema_version, mode, db_id, created_at, genesis_hash) "
                "VALUES (1, 3, 'real', '22222222222222222222222222222222', '2026-01-01T00:00:00Z', '0')",
            ),
            ("UPDATE mode", "UPDATE crm_meta SET mode = 'real'"),
            ("UPDATE genesis_hash", "UPDATE crm_meta SET genesis_hash = '0'"),
            ("DELETE", "DELETE FROM crm_meta"),
        ):
            blocked = False
            try:
                mconn.execute(sql)
            except sqlite3.IntegrityError:
                blocked = True
            check(blocked, f"crm_meta trigger failed to block {label}")
        after_meta = mconn.execute(
            "SELECT id, schema_version, mode, db_id, created_at, genesis_hash FROM crm_meta"
        ).fetchone()
        check(after_meta == orig_meta, f"crm_meta changed: before={orig_meta} after={after_meta}")
    finally:
        mconn.close()
    record_step(current_step, current_feature, current_entry, True, "crm_meta triggers blocked INSERT OR REPLACE, mode/genesis_hash UPDATE, and DELETE with row unchanged")

    current_step, current_feature, current_entry = "reset.refuses_real", "legacy-v1-and-real-guard", "./crm reset"
    real_db = Path(real_ext_dir) / "hand_real.db"
    real_genesis = hashlib.sha256(b"agent-crm-audit/1|11111111111111111111111111111111|real").hexdigest()
    real_conn = sqlite3.connect(str(real_db))
    # Hand-written schema v4 DDL (no audit_head view, no data triggers); audit.older_db_readonly reuses it.
    hand_v4_real_sql = f"""
        CREATE TABLE tiers (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL UNIQUE
                CHECK (typeof(name) = 'text' AND length(name) BETWEEN 1 AND 40 AND name NOT GLOB '*[^a-z0-9-]*'),
            cadence_days INTEGER NOT NULL
                CHECK (typeof(cadence_days) = 'integer' AND cadence_days BETWEEN 1 AND 366)
        );
        CREATE TABLE contacts (
            id INTEGER PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('person', 'organization')),
            name TEXT NOT NULL,
            email TEXT,
            created_at TEXT NOT NULL,
            tier_id INTEGER REFERENCES tiers(id)
        );
        CREATE TABLE notes (
            id INTEGER PRIMARY KEY,
            contact_id INTEGER NOT NULL REFERENCES contacts(id),
            channel TEXT NOT NULL CHECK (channel IN ('note', 'call', 'email', 'meeting')),
            body TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE followups (
            id INTEGER PRIMARY KEY,
            contact_id INTEGER NOT NULL REFERENCES contacts(id),
            summary TEXT NOT NULL,
            due_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
            created_at TEXT NOT NULL,
            closed_at TEXT,
            CHECK ((status = 'open' AND closed_at IS NULL) OR (status = 'closed' AND closed_at IS NOT NULL))
        );
        CREATE TABLE audit_entries (
            id INTEGER PRIMARY KEY,
            actor TEXT NOT NULL,
            action TEXT NOT NULL CHECK (action IN (
                'contact.add', 'note.add', 'followup.add', 'followup.close', 'reset',
                'tier.add', 'tier.set', 'contact.tier'
            )),
            entity_type TEXT NOT NULL CHECK (entity_type IN ('contact', 'note', 'followup', 'database', 'tier')),
            entity_id INTEGER,
            changes TEXT NOT NULL,
            created_at TEXT NOT NULL,
            changes_hash TEXT NOT NULL CHECK (typeof(changes_hash) = 'text'),
            prev_hash TEXT NOT NULL CHECK (typeof(prev_hash) = 'text'),
            hash TEXT NOT NULL CHECK (typeof(hash) = 'text')
        );
        CREATE TABLE crm_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            schema_version INTEGER NOT NULL CHECK (typeof(schema_version) = 'integer' AND schema_version >= 1),
            mode TEXT NOT NULL CHECK (typeof(mode) = 'text' AND mode IN ('demo', 'real')),
            db_id TEXT NOT NULL CHECK (typeof(db_id) = 'text' AND length(db_id) = 32 AND db_id NOT GLOB '*[^0-9a-f]*'),
            created_at TEXT NOT NULL CHECK (typeof(created_at) = 'text' AND length(created_at) > 0),
            genesis_hash TEXT NOT NULL CHECK (typeof(genesis_hash) = 'text')
        );
        CREATE TRIGGER crm_meta_no_second_insert
        BEFORE INSERT ON crm_meta
        WHEN (SELECT COUNT(*) FROM crm_meta) >= 1
        BEGIN
            SELECT RAISE(ABORT, 'crm_meta already initialized');
        END;
        CREATE TRIGGER crm_meta_immutable
        BEFORE UPDATE ON crm_meta
        WHEN NEW.id IS NOT OLD.id
            OR NEW.mode IS NOT OLD.mode
            OR NEW.db_id IS NOT OLD.db_id
            OR NEW.created_at IS NOT OLD.created_at
            OR NEW.genesis_hash IS NOT OLD.genesis_hash
        BEGIN
            SELECT RAISE(ABORT, 'crm_meta mode, db_id, id, created_at, and genesis_hash are immutable');
        END;
        CREATE TRIGGER crm_meta_no_delete
        BEFORE DELETE ON crm_meta
        BEGIN
            SELECT RAISE(ABORT, 'crm_meta cannot be deleted');
        END;
        CREATE TRIGGER audit_entries_no_update
        BEFORE UPDATE ON audit_entries
        BEGIN
            SELECT RAISE(ABORT, 'audit_entries is append-only');
        END;
        CREATE TRIGGER audit_entries_no_delete
        BEFORE DELETE ON audit_entries
        BEGIN
            SELECT RAISE(ABORT, 'audit_entries is append-only');
        END;
        CREATE TRIGGER audit_entries_append_only
        BEFORE INSERT ON audit_entries
        WHEN NEW.id IS NOT COALESCE((SELECT MAX(id) FROM audit_entries), 0) + 1
            OR (
                NOT EXISTS (SELECT 1 FROM audit_entries)
                AND NEW.prev_hash IS NOT (SELECT genesis_hash FROM crm_meta WHERE id = 1)
            )
            OR (
                EXISTS (SELECT 1 FROM audit_entries)
                AND NEW.prev_hash IS NOT (SELECT hash FROM audit_entries ORDER BY id DESC LIMIT 1)
            )
        BEGIN
            SELECT RAISE(ABORT, 'audit_entries is append-only');
        END;
        INSERT INTO crm_meta (id, schema_version, mode, db_id, created_at, genesis_hash)
        VALUES (1, 4, 'real', '11111111111111111111111111111111', '2026-01-01T00:00:00Z', '{real_genesis}');
        INSERT INTO contacts (id, kind, name, email, created_at)
        VALUES (1, 'person', 'Real Contact', 'real@example.com', '2026-01-01T00:00:00Z');
        """
    real_conn.executescript(hand_v4_real_sql)
    real_conn.commit()
    real_conn.close()
    real_bytes = real_db.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "triage-agent"], db_env=str(real_db))
    check_error(rc, res, 1, "refused", "reset", current_step)
    check(real_db.read_bytes() == real_bytes, "real-mode DB bytes changed after refused reset")
    # The hand-built file is schema v4: write commands (init here) report that it needs migration.
    rc_init_v4, res_init_v4 = run_crm(current_step, "init-create-and-idempotent", ["init"], db_env=str(real_db))
    check_error(rc_init_v4, res_init_v4, 1, "db_error", "init", "plain init on hand-built v4 real DB")
    check("needs migration" in res_init_v4["error"]["message"], f"v4 real DB lacks a migration hint: {res_init_v4}")
    check(real_db.read_bytes() == real_bytes, "real-mode v4 DB bytes changed after plain init")
    real_v5_db = Path(real_ext_dir) / "reset_guard_real" / "crm.db"
    rc_mk, res_mk = run_crm(current_step, "init-create-and-idempotent", ["init", "--mode", "real"], db_env=str(real_v5_db))
    check(rc_mk == 0 and res_mk.get("ok") is True, f"real v5 init for reset guard failed: {res_mk}")
    rc_mk, res_mk = run_crm(
        current_step, "init-create-and-idempotent",
        ["contact", "add", "--kind", "person", "--name", "Real Contact", "--actor", "triage-agent"], db_env=str(real_v5_db),
    )
    check(rc_mk == 0 and res_mk.get("ok") is True, f"real v5 contact add for reset guard failed: {res_mk}")
    real_v5_bytes = real_v5_db.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "triage-agent"], db_env=str(real_v5_db))
    check_error(rc, res, 1, "refused", "reset", current_step + " (v5)")
    check(real_v5_db.read_bytes() == real_v5_bytes, "real-mode v5 DB bytes changed after refused reset")
    rc_init_real, res_init_real = run_crm(current_step, "init-create-and-idempotent", ["init"], db_env=str(real_v5_db))
    check(
        rc_init_real == 0 and res_init_real.get("ok") is True and res_init_real.get("mode") == "real" and res_init_real["data"]["created"] is False,
        f"plain init did not preserve real mode: {res_init_real}",
    )
    record_step(current_step, current_feature, current_entry, True, "reset refused hand-built v4 and CLI-built v5 real DBs with bytes unchanged; plain init reported the v4 file needs migration and preserved mode='real' on v5")

    current_step, current_feature, current_entry = "expect_mode.mismatch", "expect-mode-guard", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], expect_mode_env="real")
    check_error(rc, res, 1, "refused", "contact.list", "expect_mode mismatch")
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], expect_mode_env="invalid")
    check_error(rc, res, 1, "refused", "contact.list", "expect_mode invalid")
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], expect_mode_env="demo")
    check(rc == 0 and res.get("ok") is True and res.get("mode") == "demo", f"matching AGENT_CRM_EXPECT_MODE=demo failed: {res}")
    record_step(current_step, current_feature, current_entry, True, "AGENT_CRM_EXPECT_MODE refused mismatch and invalid value while allowing matching demo mode")

    current_step, current_feature, current_entry = "expect_mode.on_create", "expect-mode-guard", "./crm init"
    expect_create_db = Path(work_dir) / "expect_create.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(expect_create_db), expect_mode_env="real")
    check_error(rc, res, 1, "refused", "init", "init on create mismatch")
    check(not expect_create_db.exists(), f"refused init created file: {expect_create_db}")
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "ops"], db_env=str(expect_create_db), expect_mode_env="real")
    check_error(rc, res, 1, "refused", "reset", "reset on create mismatch")
    check(not expect_create_db.exists(), f"refused reset created file: {expect_create_db}")
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(expect_create_db), expect_mode_env="bogus")
    check_error(rc, res, 1, "refused", "init", "init on create invalid expect_mode")
    check(not expect_create_db.exists(), f"refused invalid-expect init created file: {expect_create_db}")
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(expect_create_db), expect_mode_env="demo")
    check(rc == 0 and res.get("ok") is True and res.get("mode") == "demo" and res["data"]["created"] is True, f"matching on-create init failed: {res}")
    check(expect_create_db.is_file(), f"matching on-create init did not create file: {expect_create_db}")
    record_step(current_step, current_feature, current_entry, True, "AGENT_CRM_EXPECT_MODE checked on file creation for init and reset without creating files on refusal")

    current_step, current_feature, current_entry = "status.damaged_kind", "status-legacy-and-damaged", "./crm status"
    dmg_db = Path(work_dir) / "damaged.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(dmg_db))
    check(rc == 0 and res.get("ok") is True, f"damaged fixture init failed: {res}")
    dconn = sqlite3.connect(str(dmg_db))
    dconn.execute("DROP TRIGGER crm_meta_no_delete")
    dconn.execute("DELETE FROM crm_meta")
    dconn.execute(
        "CREATE TRIGGER crm_meta_no_delete BEFORE DELETE ON crm_meta "
        "BEGIN SELECT RAISE(ABORT, 'crm_meta cannot be deleted'); END"
    )
    dconn.commit()
    dconn.close()
    dmg_bytes = dmg_db.read_bytes()
    rc, st_dmg = run_crm(current_step, current_feature, ["status"], db_env=str(dmg_db))
    check(
        rc == 0
        and st_dmg.get("ok") is True
        and st_dmg["data"]["kind"] == "damaged"
        and st_dmg["data"]["mode"] is None
        and st_dmg["data"]["schema_version"] is None
        and st_dmg["data"]["db_id"] is None
        and st_dmg["data"]["head_hash"] is None
        and st_dmg["data"]["contacts"] is None
        and st_dmg["data"]["expect_mode_ok"] is None,
        f"expected kind='damaged' with null fields, got {st_dmg}",
    )
    check(dmg_db.read_bytes() == dmg_bytes, "status modified damaged DB bytes")
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(dmg_db))
    check_error(rc, res, 1, "db_error", "contact.list", "damaged contact list")
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "ops"], db_env=str(dmg_db))
    check_error(rc, res, 1, "db_error", "reset", "damaged reset")
    check(dmg_db.read_bytes() == dmg_bytes, "refused commands modified damaged DB bytes")
    rc, st_for = run_crm(current_step, "status-absent-and-foreign", ["status"], db_env=str(bad_db))
    check(
        rc == 0
        and st_for.get("ok") is True
        and st_for["data"]["kind"] == "foreign"
        and st_for["data"]["mode"] is None
        and st_for["data"]["schema_version"] is None
        and st_for["data"]["db_id"] is None
        and st_for["data"]["head_hash"] is None
        and st_for["data"]["contacts"] is None
        and st_for["data"]["expect_mode_ok"] is None,
        f"unexpected foreign status: {st_for}",
    )
    check(bad_db.read_bytes() == bad_bytes, "status modified foreign file bytes")
    record_step(current_step, current_feature, current_entry, True, "status reported damaged and foreign kinds read-only while reads and reset failed closed with db_error")

    current_step, current_feature, current_entry = "status.lookalike_object", "status-legacy-and-damaged", "./crm status"
    lookalike_db = Path(work_dir) / "lookalike.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(lookalike_db))
    check(rc == 0 and res.get("ok") is True, f"lookalike fixture init failed: {res}")
    lconn = sqlite3.connect(str(lookalike_db))
    lconn.execute("CREATE TABLE sqlitex_shadow (id INTEGER PRIMARY KEY, contact_id INTEGER REFERENCES contacts(id))")
    lconn.commit()
    lconn.close()
    lookalike_bytes = lookalike_db.read_bytes()
    rc, st_look = run_crm(current_step, current_feature, ["status"], db_env=str(lookalike_db))
    check(
        rc == 0
        and st_look.get("ok") is True
        and st_look["data"]["kind"] == "damaged"
        and st_look["data"]["mode"] is None
        and st_look["data"]["head_hash"] is None
        and st_look["data"]["contacts"] is None
        and st_look["data"]["expect_mode_ok"] is None,
        f"expected kind='damaged' for sqlitex_shadow table, got {st_look}",
    )
    check(lookalike_db.read_bytes() == lookalike_bytes, "status modified lookalike DB bytes")
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(lookalike_db))
    check_error(rc, res, 1, "db_error", "contact.list", "lookalike contact list")
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "ops"], db_env=str(lookalike_db))
    check_error(rc, res, 1, "db_error", "reset", "lookalike reset")
    check(lookalike_db.read_bytes() == lookalike_bytes, "refused commands modified lookalike DB bytes")
    record_step(current_step, current_feature, current_entry, True, "demo DB with sqlitex_shadow table reported damaged and refused reads and reset with bytes unchanged")

    # Phase 7c: R3 verify-audit and --anchor-file checks.
    def _tamper_audit_db(db_path: Path, triggers_to_drop: Tuple[str, ...], fn: Any) -> None:
        tconn = sqlite3.connect(str(db_path))
        try:
            saved_sql: List[str] = []
            for trig in triggers_to_drop:
                trow = tconn.execute(
                    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
                    (trig,),
                ).fetchone()
                check(trow is not None, f"expected trigger {trig} to exist before tamper")
                saved_sql.append(trow[0])
                tconn.execute(f"DROP TRIGGER {trig}")
            fn(tconn)
            for tsql in saved_sql:
                tconn.execute(tsql)
            tconn.commit()
        finally:
            tconn.close()

    def _check_audit_broken(rc_val: int, payload: Dict[str, Any], expected_reason: str, label: str) -> Dict[str, Any]:
        check_error(rc_val, payload, 1, "audit_broken", "verify-audit", label)
        details = payload["error"].get("details")
        check(isinstance(details, dict), f"{label}: missing error.details: {payload}")
        check(details.get("reason") == expected_reason, f"{label}: expected reason={expected_reason!r}, got {details}")
        return details

    def _va_changes_digest(changes_text: str) -> str:
        return hashlib.sha256(changes_text.encode("utf-8")).hexdigest()

    def _va_audit_hash(
        prev: str, row_id: int, actor: str, action: str, entity_type: str, entity_id: Any, changes_hash: str, created_at: str,
    ) -> str:
        raw = json.dumps(["agent-crm-audit/1", row_id, actor, action, entity_type, entity_id, changes_hash, created_at, prev])
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    current_step, current_feature, current_entry = "audit.verify_clean", "audit-verify-chain", "./crm verify-audit"
    va_base_db = Path(work_dir) / "va_base.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(va_base_db))
    check(rc == 0 and res.get("ok") is True, f"va_base init failed: {res}")
    rc, va_st0 = run_crm(current_step, current_feature, ["status"], db_env=str(va_base_db))
    check(rc == 0 and va_st0.get("ok") is True, f"va_base empty status failed: {va_st0}")
    va_db_id = va_st0["data"]["db_id"]
    va_gen = va_st0["data"]["head_hash"]
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_base_db))
    check(
        rc == 0
        and res.get("ok") is True
        and res.get("command") == "verify-audit"
        and res.get("mode") == "demo"
        and {k: v for k, v in res["data"].items() if k != "reconcile"} == {
            "entries": 0,
            "head_hash": va_gen,
            "redacted": 0,
            "bad_count": 0,
            "bad_ids": [],
            "first_bad_id": None,
        },
        f"unexpected empty verify-audit response: {res}",
    )
    va_empty_anchor = Path(work_dir) / "va_empty.anchor"
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_empty_anchor), "--anchor-new"],
        db_env=str(va_base_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["known_bad"] == 0
        and res["data"]["new_bad_ids"] == []
        and va_empty_anchor.read_text(encoding="utf-8") == f"{va_db_id}:0:{va_gen}:0:0\n",
        f"unexpected empty-chain anchor result: {res}",
    )
    for i in range(1, 4):
        rc_w, res_w = run_crm(
            current_step, current_feature,
            ["contact", "add", "--kind", "person", "--name", f"Verify Contact {i}", "--actor", f"va-agent-{i}"],
            db_env=str(va_base_db),
        )
        check(rc_w == 0 and res_w.get("ok") is True, f"va_base write {i} failed: {res_w}")
    rc, va_st3 = run_crm(current_step, current_feature, ["status"], db_env=str(va_base_db))
    check(rc == 0 and va_st3.get("ok") is True, f"va_base status failed: {va_st3}")
    va_h3 = va_st3["data"]["head_hash"]
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_base_db))
    check(
        rc == 0
        and res.get("ok") is True
        and res.get("command") == "verify-audit"
        and res.get("mode") == "demo"
        and {k: v for k, v in res["data"].items() if k != "reconcile"} == {
            "entries": 3,
            "head_hash": va_h3,
            "redacted": 0,
            "bad_count": 0,
            "bad_ids": [],
            "first_bad_id": None,
        },
        f"unexpected clean verify-audit response: {res}",
    )
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_base_db), expect_mode_env="real")
    check_error(rc, res, 1, "refused", "verify-audit", "verify-audit expect_mode mismatch")
    record_step(current_step, current_feature, current_entry, True, "verify-audit passed on empty chain (with db_id:0:genesis:0:0 anchor) and clean 3-entry chain matching status.head_hash")

    current_step, current_feature, current_entry = "audit.verify_edit", "audit-verify-chain", "./crm verify-audit"
    va_edit_db = Path(work_dir) / "va_edit.db"
    shutil.copy2(va_base_db, va_edit_db)
    _tamper_audit_db(
        va_edit_db, ("audit_entries_no_update",),
        lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-1' WHERE id = 1"),
    )
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_edit_db))
    det = _check_audit_broken(rc, res, "hash_mismatch", "verify_edit single")
    check(
        det == {"reason": "hash_mismatch", "first_bad_id": 1, "bad_count": 1, "bad_ids": [1]},
        f"unexpected verify_edit single details: {det}",
    )
    _tamper_audit_db(
        va_edit_db, ("audit_entries_no_update",),
        lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-3' WHERE id = 3"),
    )
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_edit_db))
    det2 = _check_audit_broken(rc, res, "hash_mismatch", "verify_edit continue")
    check(
        det2 == {"reason": "hash_mismatch", "first_bad_id": 1, "bad_count": 2, "bad_ids": [1, 3]},
        f"unexpected verify_edit continue details: {det2}",
    )
    record_step(current_step, current_feature, current_entry, True, "verify-audit detected row 1 edit and continued past break to report both ids [1, 3]")

    current_step, current_feature, current_entry = "audit.verify_delete_middle", "audit-verify-chain", "./crm verify-audit"
    va_del_db = Path(work_dir) / "va_del.db"
    shutil.copy2(va_base_db, va_del_db)
    _tamper_audit_db(
        va_del_db, ("audit_entries_no_delete",),
        lambda c: c.execute("DELETE FROM audit_entries WHERE id = 2"),
    )
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_del_db))
    det = _check_audit_broken(rc, res, "id_gap", "verify_delete_middle")
    check(
        det == {"reason": "id_gap", "first_bad_id": 3, "bad_count": 1, "bad_ids": [3]},
        f"unexpected verify_delete_middle details: {det}",
    )
    record_step(current_step, current_feature, current_entry, True, "verify-audit detected deleted middle row 2 as id_gap at id 3")

    current_step, current_feature, current_entry = "audit.verify_forged_row", "audit-verify-chain", "./crm verify-audit"
    va_forge_db = Path(work_dir) / "va_forge.db"
    shutil.copy2(va_base_db, va_forge_db)

    def _forge_row_1(c: sqlite3.Connection) -> None:
        r1 = c.execute(
            "SELECT action, entity_type, entity_id, created_at, prev_hash FROM audit_entries WHERE id = 1"
        ).fetchone()
        new_ch_txt = json.dumps({"forged": True})
        new_ch_hash = _va_changes_digest(new_ch_txt)
        new_h = _va_audit_hash(r1[4], 1, "forger", r1[0], r1[1], r1[2], new_ch_hash, r1[3])
        c.execute(
            "UPDATE audit_entries SET actor = ?, changes = ?, changes_hash = ?, hash = ? WHERE id = 1",
            ("forger", new_ch_txt, new_ch_hash, new_h),
        )

    _tamper_audit_db(va_forge_db, ("audit_entries_no_update",), _forge_row_1)
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_forge_db))
    det = _check_audit_broken(rc, res, "link_mismatch", "verify_forged_row")
    check(
        det == {"reason": "link_mismatch", "first_bad_id": 2, "bad_count": 1, "bad_ids": [2]},
        f"unexpected verify_forged_row details: {det}",
    )
    record_step(current_step, current_feature, current_entry, True, "verify-audit detected self-consistent forged row 1 via link_mismatch at row 2")

    current_step, current_feature, current_entry = "audit.verify_dupkey_rewrite", "audit-verify-chain", "./crm verify-audit"
    va_dup_db = Path(work_dir) / "va_dup.db"
    shutil.copy2(va_base_db, va_dup_db)

    def _dupkey_row_1(c: sqlite3.Connection) -> None:
        orig_changes = c.execute("SELECT changes FROM audit_entries WHERE id = 1").fetchone()[0]
        rewritten = orig_changes.replace('"name":', '"name": "Impostor", "name":', 1)
        check(rewritten != orig_changes, "dupkey rewrite did not change text")
        check(json.dumps(json.loads(rewritten)) == orig_changes, "dupkey rewrite did not preserve parsed JSON")
        c.execute("UPDATE audit_entries SET changes = ? WHERE id = 1", (rewritten,))

    _tamper_audit_db(va_dup_db, ("audit_entries_no_update",), _dupkey_row_1)
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_dup_db))
    det = _check_audit_broken(rc, res, "hash_mismatch", "verify_dupkey_rewrite")
    check(
        det == {"reason": "hash_mismatch", "first_bad_id": 1, "bad_count": 1, "bad_ids": [1]},
        f"unexpected verify_dupkey_rewrite details: {det}",
    )
    record_step(current_step, current_feature, current_entry, True, "verify-audit caught duplicate-key JSON rewrite via raw stored changes_hash")

    current_step, current_feature, current_entry = "audit.verify_anchor_prefix_ok", "audit-verify-anchor", "./crm verify-audit"
    va_pref_db = Path(work_dir) / "va_prefix.db"
    shutil.copy2(va_base_db, va_pref_db)
    va_pref_anchor = Path(work_dir) / "va_prefix.anchor"
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_pref_anchor), "--anchor-new"],
        db_env=str(va_pref_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["entries"] == 3
        and res["data"]["known_bad"] == 0
        and res["data"]["new_bad_ids"] == []
        and va_pref_anchor.read_text(encoding="utf-8") == f"{va_db_id}:3:{va_h3}:0:0\n",
        f"initial anchor failed: {res}",
    )
    rc_w, res_w = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Post Anchor Contact", "--actor", "va-agent-4"],
        db_env=str(va_pref_db),
    )
    check(rc_w == 0 and res_w.get("ok") is True, f"post-anchor write failed: {res_w}")
    rc, st_p4 = run_crm(current_step, current_feature, ["status"], db_env=str(va_pref_db))
    check(rc == 0 and st_p4.get("ok") is True, f"post-anchor status failed: {st_p4}")
    va_h4 = st_p4["data"]["head_hash"]
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_pref_anchor)],
        db_env=str(va_pref_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["entries"] == 4
        and res["data"]["head_hash"] == va_h4
        and res["data"]["known_bad"] == 0
        and res["data"]["new_bad_ids"] == []
        and va_pref_anchor.read_text(encoding="utf-8").splitlines() == [
            f"{va_db_id}:3:{va_h3}:0:0",
            f"{va_db_id}:4:{va_h4}:0:0",
        ],
        f"anchor prefix verification failed: {res}",
    )
    record_step(current_step, current_feature, current_entry, True, "verify-audit passed prefix check after new write and appended line 2 to anchor file")

    current_step, current_feature, current_entry = "audit.verify_anchor_mismatch", "audit-verify-anchor", "./crm verify-audit"
    va_mis_anchor = Path(work_dir) / "va_mismatch.anchor"
    mis_text = f"{va_db_id}:3:{'0' * 64}:0:0\n"
    va_mis_anchor.write_text(mis_text, encoding="utf-8")
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_mis_anchor)],
        db_env=str(va_base_db),
    )
    det = _check_audit_broken(rc, res, "anchor_mismatch", "verify_anchor_mismatch")
    check(
        det == {"reason": "anchor_mismatch", "anchor_entries": 3, "line": 1},
        f"unexpected verify_anchor_mismatch details: {det}",
    )
    check(va_mis_anchor.read_text(encoding="utf-8") == mis_text, "anchor file changed on anchor_mismatch")
    va_mal_anchor = Path(work_dir) / "va_malformed.anchor"
    mal_text = f"{va_db_id}:3:{va_h3}:0:0\nnot-a-valid-anchor-line\n"
    va_mal_anchor.write_text(mal_text, encoding="utf-8")
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_mal_anchor)],
        db_env=str(va_base_db),
    )
    det_mal = _check_audit_broken(rc, res, "anchor_malformed", "verify_anchor_malformed")
    check(
        det_mal == {"reason": "anchor_malformed", "anchor_entries": None, "line": 2},
        f"unexpected verify_anchor_malformed details: {det_mal}",
    )
    check(va_mal_anchor.read_text(encoding="utf-8") == mal_text, "anchor file changed on anchor_malformed")
    record_step(current_step, current_feature, current_entry, True, "verify-audit failed on anchor hash mismatch (line 1) and malformed anchor line (line 2) without modifying files")

    current_step, current_feature, current_entry = "audit.verify_anchor_truncated", "audit-verify-anchor", "./crm verify-audit"
    va_trunc_db = Path(work_dir) / "va_trunc.db"
    shutil.copy2(va_base_db, va_trunc_db)
    va_trunc_anchor = Path(work_dir) / "va_trunc.anchor"
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_trunc_anchor), "--anchor-new"],
        db_env=str(va_trunc_db),
    )
    check(rc == 0 and res.get("ok") is True, f"trunc baseline anchor failed: {res}")
    trunc_anchor_text = va_trunc_anchor.read_text(encoding="utf-8")
    _tamper_audit_db(
        va_trunc_db, ("audit_entries_no_delete",),
        lambda c: c.execute("DELETE FROM audit_entries WHERE id > 1"),
    )
    rc_un, res_un = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_trunc_db))
    check(rc_un == 0 and res_un.get("ok") is True and res_un["data"]["entries"] == 1, f"unanchored truncated DB should pass: {res_un}")
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_trunc_anchor)],
        db_env=str(va_trunc_db),
    )
    det = _check_audit_broken(rc, res, "anchor_beyond_tail", "verify_anchor_truncated")
    check(
        det == {"reason": "anchor_beyond_tail", "anchor_entries": 3, "line": 1},
        f"unexpected verify_anchor_truncated details: {det}",
    )
    check(va_trunc_anchor.read_text(encoding="utf-8") == trunc_anchor_text, "anchor file changed on anchor_beyond_tail")
    record_step(current_step, current_feature, current_entry, True, "verify-audit caught truncated tail via anchor_beyond_tail without appending")

    current_step, current_feature, current_entry = "audit.verify_anchor_missing_file", "audit-verify-anchor", "./crm verify-audit"
    va_missing_anchor = Path(work_dir) / "va_missing.anchor"
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_missing_anchor)],
        db_env=str(va_base_db),
    )
    check_error(rc, res, 2, "invalid_args", "verify-audit", "missing anchor file without --anchor-new")
    check("details" not in res["error"], f"unexpected details on invalid_args: {res}")
    check(not va_missing_anchor.exists(), f"missing anchor file was created without --anchor-new: {va_missing_anchor}")
    va_empty_anchor = Path(work_dir) / "va_empty.anchor"
    va_empty_anchor.write_bytes(b"")
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_empty_anchor)],
        db_env=str(va_base_db),
    )
    check_error(rc, res, 2, "invalid_args", "verify-audit", "0-byte anchor file without --anchor-new")
    check("details" not in res["error"], f"unexpected details on invalid_args: {res}")
    check(va_empty_anchor.read_bytes() == b"", f"0-byte anchor file changed without --anchor-new: {va_empty_anchor.read_bytes()!r}")
    va_ws_anchor = Path(work_dir) / "va_whitespace.anchor"
    ws_bytes = b"  \n\t\n"
    va_ws_anchor.write_bytes(ws_bytes)
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_ws_anchor)],
        db_env=str(va_base_db),
    )
    check_error(rc, res, 2, "invalid_args", "verify-audit", "whitespace-only anchor file without --anchor-new")
    check("details" not in res["error"], f"unexpected details on invalid_args: {res}")
    check(va_ws_anchor.read_bytes() == ws_bytes, f"whitespace-only anchor file changed without --anchor-new: {va_ws_anchor.read_bytes()!r}")
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-new"], db_env=str(va_base_db))
    check_error(rc, res, 2, "invalid_args", "verify-audit", "--anchor-new without --anchor-file")
    record_step(current_step, current_feature, current_entry, True, "missing, 0-byte, and whitespace-only anchor files without --anchor-new and bare --anchor-new exited 2 with invalid_args without modifying files")

    current_step, current_feature, current_entry = "audit.verify_anchor_foreign_db", "audit-verify-anchor", "./crm verify-audit"
    foreign_db_id = "f" * 32 if va_db_id != "f" * 32 else "0" * 32
    va_foreign_anchor = Path(work_dir) / "va_foreign.anchor"
    foreign_text = f"{foreign_db_id}:3:{va_h3}:0:0\n"
    va_foreign_anchor.write_text(foreign_text, encoding="utf-8")
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_foreign_anchor)],
        db_env=str(va_base_db),
    )
    check_error(rc, res, 1, "refused", "verify-audit", "foreign db_id anchor")
    check("details" not in res["error"], f"unexpected details on refused: {res}")
    check(va_foreign_anchor.read_text(encoding="utf-8") == foreign_text, "anchor file changed on foreign db_id refusal")
    record_step(current_step, current_feature, current_entry, True, "anchor line with foreign db_id exited 1 with refused and no error.details")

    current_step, current_feature, current_entry = "audit.verify_anchor_known_bad_new_break", "audit-verify-anchor", "./crm verify-audit"
    va_kb_db = Path(work_dir) / "va_known_bad.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(va_kb_db))
    check(rc == 0 and res.get("ok") is True, f"va_kb init failed: {res}")
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "KB One", "--actor", "kb-1"],
        db_env=str(va_kb_db),
    )
    check(rc == 0 and res.get("ok") is True, f"va_kb row 1 failed: {res}")
    rc, kb_st1 = run_crm(current_step, current_feature, ["status"], db_env=str(va_kb_db))
    check(rc == 0 and kb_st1.get("ok") is True, f"va_kb status 1 failed: {kb_st1}")
    kb_db_id = kb_st1["data"]["db_id"]
    kb_h1 = kb_st1["data"]["head_hash"]
    kb_c2 = json.dumps({"note": "buggy-client"})
    kb_c2_h = _va_changes_digest(kb_c2)
    kb_conn = sqlite3.connect(str(va_kb_db))
    kb_conn.execute(
        "INSERT INTO audit_entries "
        "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
        "VALUES (2, 'buggy', 'contact.add', 'contact', 99, ?, '2026-12-07T00:02:00Z', ?, ?, 'garbage-hash-row-2')",
        (kb_c2, kb_c2_h, kb_h1),
    )
    kb_conn.commit()
    kb_conn.close()
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "KB Three", "--actor", "kb-3"],
        db_env=str(va_kb_db),
    )
    check(rc == 0 and res.get("ok") is True, f"va_kb row 3 failed: {res}")
    rc, kb_st3 = run_crm(current_step, current_feature, ["status"], db_env=str(va_kb_db))
    check(rc == 0 and kb_st3.get("ok") is True, f"va_kb status 3 failed: {kb_st3}")
    kb_h3 = kb_st3["data"]["head_hash"]
    va_kb_anchor = Path(work_dir) / "va_kb.anchor"
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_kb_anchor), "--anchor-new"],
        db_env=str(va_kb_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["entries"] == 3
        and res["data"]["bad_count"] == 1
        and res["data"]["bad_ids"] == [2]
        and res["data"]["known_bad"] == 1
        and res["data"]["new_bad_ids"] == []
        and va_kb_anchor.read_text(encoding="utf-8") == f"{kb_db_id}:3:{kb_h3}:1:0\n",
        f"known_bad baseline anchor failed: {res}",
    )
    kb_anchor_text = va_kb_anchor.read_text(encoding="utf-8")
    va_kb_nb_db = Path(work_dir) / "va_kb_new_break.db"
    va_kb_nb_anchor = Path(work_dir) / "va_kb_new_break.anchor"
    shutil.copy2(va_kb_db, va_kb_nb_db)
    va_kb_nb_anchor.write_text(kb_anchor_text, encoding="utf-8")
    rc, res = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "KB Four", "--actor", "kb-4"],
        db_env=str(va_kb_nb_db),
    )
    check(rc == 0 and res.get("ok") is True, f"va_kb row 4 failed: {res}")
    _tamper_audit_db(
        va_kb_nb_db, ("audit_entries_no_update",),
        lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-4' WHERE id = 4"),
    )
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_kb_nb_anchor)],
        db_env=str(va_kb_nb_db),
    )
    det = _check_audit_broken(rc, res, "new_break", "verify_anchor_known_bad_new_break")
    check(
        det == {
            "reason": "new_break",
            "first_bad_id": 2,
            "bad_count": 2,
            "bad_ids": [2, 4],
            "known_bad": 1,
            "new_bad_ids": [4],
        },
        f"unexpected new_break details: {det}",
    )
    check(va_kb_nb_anchor.read_text(encoding="utf-8") == kb_anchor_text, "anchor file appended on new_break")
    record_step(current_step, current_feature, current_entry, True, "garbage-hash row anchored with B=1 via --anchor-new; later edit after N failed with new_break, new_bad_ids=[4], and no line appended")

    current_step, current_feature, current_entry = "audit.verify_anchor_known_bad_prefix", "audit-verify-anchor", "./crm verify-audit"
    va_kb_pref_db = Path(work_dir) / "va_kb_prefix.db"
    va_kb_pref_anchor = Path(work_dir) / "va_kb_prefix.anchor"
    shutil.copy2(va_kb_db, va_kb_pref_db)
    va_kb_pref_anchor.write_text(kb_anchor_text, encoding="utf-8")
    _tamper_audit_db(
        va_kb_pref_db, ("audit_entries_no_update",),
        lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-1' WHERE id = 1"),
    )
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_kb_pref_anchor)],
        db_env=str(va_kb_pref_db),
    )
    det = _check_audit_broken(rc, res, "anchor_mismatch", "verify_anchor_known_bad_prefix")
    check(
        det == {"reason": "anchor_mismatch", "anchor_entries": 3, "line": 1},
        f"unexpected known_bad_prefix details: {det}",
    )
    check(va_kb_pref_anchor.read_text(encoding="utf-8") == kb_anchor_text, "anchor file appended on B check mismatch")
    record_step(current_step, current_feature, current_entry, True, "edit at or before N with B=1 failed the B check with anchor_mismatch and no line appended")

    current_step, current_feature, current_entry = "audit.verify_anchor_redacted", "audit-verify-anchor", "./crm verify-audit"
    va_red_db = Path(work_dir) / "va_redacted.db"
    va_red_anchor = Path(work_dir) / "va_redacted.anchor"
    shutil.copy2(va_base_db, va_red_db)
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_red_anchor), "--anchor-new"],
        db_env=str(va_red_db),
    )
    check(rc == 0 and res.get("ok") is True, f"redacted baseline anchor failed: {res}")
    red_anchor_text = va_red_anchor.read_text(encoding="utf-8")
    _tamper_audit_db(
        va_red_db, ("audit_entries_no_update",),
        lambda c: c.execute("UPDATE audit_entries SET changes = '{\"redacted\":true}' WHERE id = 2"),
    )
    rc_un, res_un = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_red_db))
    check(
        rc_un == 0 and res_un.get("ok") is True and res_un["data"]["redacted"] == 1 and res_un["data"]["bad_count"] == 0,
        f"unanchored tombstoned DB should verify with redacted=1: {res_un}",
    )
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_red_anchor)],
        db_env=str(va_red_db),
    )
    det = _check_audit_broken(rc, res, "anchor_mismatch", "verify_anchor_redacted")
    check(
        det == {"reason": "anchor_mismatch", "anchor_entries": 3, "line": 1},
        f"unexpected redacted R check details: {det}",
    )
    check(va_red_anchor.read_text(encoding="utf-8") == red_anchor_text, "anchor file appended on R check mismatch")
    record_step(current_step, current_feature, current_entry, True, "tombstone added after anchor passed unanchored with redacted=1 and failed anchor R check with anchor_mismatch and no line appended")

    current_step, current_feature, current_entry = "audit.verify_anchor_gap_baseline", "audit-verify-anchor", "./crm verify-audit"
    va_gap_db = Path(work_dir) / "va_gap.db"
    va_gap_anchor = Path(work_dir) / "va_gap.anchor"
    shutil.copy2(va_base_db, va_gap_db)
    for i in (4, 5):
        rc_w, res_w = run_crm(
            current_step, current_feature,
            ["contact", "add", "--kind", "person", "--name", f"Gap Contact {i}", "--actor", f"va-gap-{i}"],
            db_env=str(va_gap_db),
        )
        check(rc_w == 0 and res_w.get("ok") is True, f"va_gap write {i} failed: {res_w}")
    rc, gap_st5 = run_crm(current_step, current_feature, ["status"], db_env=str(va_gap_db))
    check(rc == 0 and gap_st5.get("ok") is True, f"va_gap status 5 failed: {gap_st5}")
    gap_h5 = gap_st5["data"]["head_hash"]
    _tamper_audit_db(
        va_gap_db, ("audit_entries_no_delete",),
        lambda c: c.execute("DELETE FROM audit_entries WHERE id = 2"),
    )
    rc_un, res_un = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_gap_db))
    det_gap = _check_audit_broken(rc_un, res_un, "id_gap", "verify_anchor_gap_baseline unanchored")
    check(
        det_gap == {"reason": "id_gap", "first_bad_id": 3, "bad_count": 1, "bad_ids": [3]},
        f"unexpected gap unanchored details: {det_gap}",
    )
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_gap_anchor), "--anchor-new"],
        db_env=str(va_gap_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["entries"] == 4
        and res["data"]["head_hash"] == gap_h5
        and res["data"]["bad_count"] == 1
        and res["data"]["bad_ids"] == [3]
        and res["data"]["known_bad"] == 1
        and res["data"]["new_bad_ids"] == []
        and va_gap_anchor.read_text(encoding="utf-8") == f"{va_db_id}:4:{gap_h5}:1:0\n",
        f"gap baseline --anchor-new failed: {res}",
    )
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_gap_anchor)],
        db_env=str(va_gap_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["entries"] == 4
        and res["data"]["known_bad"] == 1
        and res["data"]["new_bad_ids"] == []
        and va_gap_anchor.read_text(encoding="utf-8") == f"{va_db_id}:4:{gap_h5}:1:0\n",
        f"gap baseline immediate re-verify failed: {res}",
    )
    rc_w, res_w = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Gap Contact 6", "--actor", "va-gap-6"],
        db_env=str(va_gap_db),
    )
    check(rc_w == 0 and res_w.get("ok") is True, f"va_gap write 6 failed: {res_w}")
    rc, gap_st6 = run_crm(current_step, current_feature, ["status"], db_env=str(va_gap_db))
    check(rc == 0 and gap_st6.get("ok") is True, f"va_gap status 6 failed: {gap_st6}")
    gap_h6 = gap_st6["data"]["head_hash"]
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_gap_anchor)],
        db_env=str(va_gap_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["entries"] == 5
        and res["data"]["head_hash"] == gap_h6
        and res["data"]["bad_count"] == 1
        and res["data"]["bad_ids"] == [3]
        and res["data"]["known_bad"] == 1
        and res["data"]["new_bad_ids"] == []
        and va_gap_anchor.read_text(encoding="utf-8").splitlines() == [
            f"{va_db_id}:4:{gap_h5}:1:0",
            f"{va_db_id}:5:{gap_h6}:1:0",
        ],
        f"gap baseline post-append re-verify failed: {res}",
    )
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(va_gap_anchor)],
        db_env=str(va_gap_db),
    )
    check(
        rc == 0
        and res.get("ok") is True
        and res["data"]["entries"] == 5
        and res["data"]["known_bad"] == 1
        and res["data"]["new_bad_ids"] == []
        and va_gap_anchor.read_text(encoding="utf-8").splitlines() == [
            f"{va_db_id}:4:{gap_h5}:1:0",
            f"{va_db_id}:5:{gap_h6}:1:0",
        ],
        f"gap baseline second post-append re-verify failed: {res}",
    )
    record_step(current_step, current_feature, current_entry, True, "baseline over chain with deleted id 2 used positional N=4 (hash of id 5), passed re-verify, and advanced to N=5 after CLI append")

    # Phase 7e: R4 real-mode and outside-repo path-guard checks (real DBs live outside work_dir).
    real_root = Path(real_ext_dir)

    current_step, current_feature, current_entry = "real.loop", "real-mode-init-and-loop", "./crm init"
    real_loop_db = real_root / "loop.db"
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(real_loop_db))
    check(
        rc == 0
        and res.get("ok") is True
        and res.get("command") == "init"
        and res.get("mode") == "real"
        and res["data"] == {
            "db_path": os.path.abspath(str(real_loop_db)),
            "created": True,
            "contacts": 0,
            "notes": 0,
            "followups": 0,
            "tiers": 0,
            "audit_entries": 0,
        },
        f"real init failed: {res}",
    )
    rc, st_r = run_crm(current_step, current_feature, ["status"], db_env=str(real_loop_db))
    check(
        rc == 0
        and st_r.get("ok") is True
        and st_r.get("mode") == "real"
        and st_r["data"]["kind"] == "current"
        and st_r["data"]["mode"] == "real"
        and st_r["data"]["path_ok"] is True
        and st_r["data"]["expect_mode_ok"] is True
        and st_r["data"]["contacts"] == 0,
        f"real status failed: {st_r}",
    )
    for idemp_argv in (["init"], ["init", "--mode", "real"]):
        rc_i, res_i = run_crm(current_step, current_feature, idemp_argv, db_env=str(real_loop_db))
        check(
            rc_i == 0 and res_i.get("ok") is True and res_i.get("mode") == "real" and res_i["data"]["created"] is False,
            f"idempotent real init {idemp_argv} failed: {res_i}",
        )
    before_mode_switch = real_loop_db.read_bytes()
    rc_sw, res_sw = run_crm(current_step, current_feature, ["init", "--mode", "demo"], db_env=str(real_loop_db))
    check_error(rc_sw, res_sw, 1, "refused", "init", "init --mode demo on real DB")
    check(real_loop_db.read_bytes() == before_mode_switch, "real DB bytes changed on refused init --mode demo")

    # Run README CRM loop against the real DB.
    rc, rc_add = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Ada Lovelace", "--email", "ada@example.com"],
        actor_env="outreach-agent", db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(rc == 0 and rc_add.get("ok") is True and rc_add.get("mode") == "real", f"real contact add failed: {rc_add}")
    real_cid = rc_add["data"]["contact"]["id"]
    check(real_cid == 1, f"expected first real contact id=1, got {real_cid}")

    rc, rn_add = run_crm(
        current_step, current_feature,
        ["note", "add", "--contact", str(real_cid), "--channel", "email", "--body", "Sent real-mode scope."],
        actor_env="outreach-agent", db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(rc == 0 and rn_add.get("ok") is True and rn_add.get("mode") == "real", f"real note add failed: {rn_add}")

    real_today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    rc, rf_add = run_crm(
        current_step, current_feature,
        ["followup", "add", "--contact", str(real_cid), "--summary", "Review reply", "--due", real_today],
        actor_env="outreach-agent", db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(rc == 0 and rf_add.get("ok") is True and rf_add.get("mode") == "real", f"real followup add failed: {rf_add}")
    real_fid = rf_add["data"]["followup"]["id"]

    rc, rf_due = run_crm(
        current_step, current_feature, ["followup", "due"],
        db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(
        rc == 0 and rf_due.get("ok") is True and rf_due.get("mode") == "real"
        and [f["id"] for f in rf_due["data"]["followups"]] == [real_fid],
        f"real followup due failed: {rf_due}",
    )

    rc, rc_show = run_crm(
        current_step, current_feature, ["contact", "show", str(real_cid)],
        db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(
        rc == 0 and rc_show.get("ok") is True and rc_show.get("mode") == "real"
        and len(rc_show["data"]["notes"]) == 1 and len(rc_show["data"]["followups"]) == 1,
        f"real contact show failed: {rc_show}",
    )

    rc, rf_close = run_crm(
        current_step, current_feature, ["followup", "close", str(real_fid), "--actor", "triage-agent"],
        actor_env="outreach-agent", db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(rc == 0 and rf_close.get("ok") is True and rf_close.get("mode") == "real", f"real followup close failed: {rf_close}")

    rc, r_audit = run_crm(
        current_step, current_feature, ["audit"],
        db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(
        rc == 0 and r_audit.get("ok") is True and r_audit.get("mode") == "real"
        and len(r_audit["data"]["entries"]) == 4,
        f"real audit failed: {r_audit}",
    )

    real_anchor_out = real_root / "loop.anchor"
    rc, r_va = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(real_anchor_out), "--anchor-new"],
        db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(
        rc == 0 and r_va.get("ok") is True and r_va.get("mode") == "real"
        and r_va["data"]["entries"] == 4 and real_anchor_out.exists(),
        f"real verify-audit outside anchor failed: {r_va}",
    )
    record_step(current_step, current_feature, current_entry, True, "init --mode real created empty schema (0 rows) and full README loop + outside verify-audit succeeded in real mode")

    current_step, current_feature, current_entry = "real.file_mode", "real-mode-file-permissions", "./crm init"
    real_perm_root = real_root / "perm_base"
    real_perm_root.mkdir(mode=0o755)
    perm_base_mode_before = os.stat(real_perm_root).st_mode & 0o777
    real_perm_parent = real_perm_root / "new_parent"
    real_perm_nested = real_perm_parent / "nested"
    real_perm_db = real_perm_nested / "perm.db"
    prev_umask = os.umask(0o022)
    try:
        rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(real_perm_db))
    finally:
        os.umask(prev_umask)
    check(rc == 0 and res.get("ok") is True and res.get("mode") == "real" and res["data"]["created"] is True, f"real.file_mode init failed: {res}")
    db_mode = os.stat(real_perm_db).st_mode & 0o777
    parent_mode = os.stat(real_perm_parent).st_mode & 0o777
    nested_mode = os.stat(real_perm_nested).st_mode & 0o777
    base_mode_after = os.stat(real_perm_root).st_mode & 0o777
    check(db_mode == 0o600, f"expected real DB mode 0o600, got {oct(db_mode)}")
    check(parent_mode == 0o700, f"expected new parent dir mode 0o700, got {oct(parent_mode)}")
    check(nested_mode == 0o700, f"expected new nested dir mode 0o700, got {oct(nested_mode)}")
    check(base_mode_after == perm_base_mode_before, f"pre-existing dir mode changed: {oct(perm_base_mode_before)} -> {oct(base_mode_after)}")
    record_step(current_step, current_feature, current_entry, True, "init --mode real created DB with mode 0600 and new parent dirs with mode 0700 without altering pre-existing dir")

    current_step, current_feature, current_entry = "real.reset_refused", "real-mode-path-guard", "./crm reset"
    real_loop_bytes = real_loop_db.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "triage-agent"], db_env=str(real_loop_db))
    check_error(rc, res, 1, "refused", "reset", current_step)
    check(real_loop_db.read_bytes() == real_loop_bytes, "real DB bytes changed after refused reset")
    record_step(current_step, current_feature, current_entry, True, "reset refused init --mode real database with bytes unchanged")

    current_step, current_feature, current_entry = "real.missing_or_relative_env_refused", "real-mode-path-guard", "./crm init"
    work_db_bytes_before = work_db.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"])
    check_error(rc, res, 1, "refused", "init", "init --mode real without AGENT_CRM_DB")
    check(work_db.read_bytes() == work_db_bytes_before, "data/crm.db changed on refused init --mode real without AGENT_CRM_DB")
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env="rel_new_real.db", cwd=str(real_root))
    check_error(rc, res, 1, "refused", "init", "init --mode real with relative AGENT_CRM_DB")
    check(not (real_root / "rel_new_real.db").exists(), "relative AGENT_CRM_DB created file on refused init --mode real")
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env="loop.db", cwd=str(real_root))
    check_error(rc, res, 1, "refused", "contact.list", "contact list on real DB with relative AGENT_CRM_DB")
    check(real_loop_db.read_bytes() == real_loop_bytes, "real DB bytes changed on relative AGENT_CRM_DB read")
    rc, st_rel = run_crm(current_step, current_feature, ["status"], db_env="loop.db", cwd=str(real_root))
    check(
        rc == 0 and st_rel.get("ok") is True and st_rel.get("mode") == "real" and st_rel["data"]["path_ok"] is False,
        f"status should report path_ok=false on relative AGENT_CRM_DB: {st_rel}",
    )
    record_step(current_step, current_feature, current_entry, True, "unset and relative AGENT_CRM_DB refused for real DB (bytes unchanged, no file created) while status reported path_ok=false")

    current_step, current_feature, current_entry = "real.zero_byte_refused", "real-mode-init-and-loop", "./crm init"
    real_zero_db = real_root / "zero_real.db"
    real_zero_db.write_bytes(b"")
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(real_zero_db))
    check_error(rc, res, 1, "refused", "init", current_step)
    check("remove" in res["error"]["message"].lower(), f"expected hint to remove zero-byte file: {res}")
    check(real_zero_db.exists() and real_zero_db.read_bytes() == b"", "zero-byte file modified or removed on refused real init")
    record_step(current_step, current_feature, current_entry, True, "init --mode real refused existing zero-byte file with remove hint and left 0 bytes untouched")

    current_step, current_feature, current_entry = "real.in_repo_path_refused", "real-mode-path-guard", "./crm init"
    in_repo_db = Path(work_dir) / "inside_real.db"
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(in_repo_db))
    check_error(rc, res, 1, "refused", "init", "init --mode real inside repo")
    check(not in_repo_db.exists(), f"in-repo real DB was created: {in_repo_db}")
    in_repo_nested = Path(work_dir) / "in_repo_sub" / "real.db"
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(in_repo_nested))
    check_error(rc, res, 1, "refused", "init", "init --mode real nested inside repo")
    check(not (Path(work_dir) / "in_repo_sub").exists(), "in-repo nested dir was created on refused real init")
    record_step(current_step, current_feature, current_entry, True, "init --mode real refused paths inside the checkout running crm without creating files or dirs")

    current_step, current_feature, current_entry = "real.case_variant_refused", "real-mode-path-guard", "./crm init"
    work_p = Path(work_dir)
    swapped_work_name = work_p.name.swapcase()
    case_work_dir = work_p.parent / swapped_work_name
    is_case_insensitive = (
        swapped_work_name != work_p.name
        and case_work_dir.exists()
        and os.path.samefile(str(case_work_dir), work_dir)
    )
    if not is_case_insensitive:
        record_step(
            current_step, current_feature, current_entry, True,
            "skipped: volume holding work_dir is case-sensitive", skipped=True,
        )
    else:
        case_new_db = case_work_dir / "case_variant_real.db"
        rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(case_new_db))
        check_error(rc, res, 1, "refused", "init", "init --mode real case-variant in-repo path")
        check(not (work_p / "case_variant_real.db").exists(), "case-variant in-repo real DB was created")
        case_existing_real = work_p / "case_existing_real.db"
        shutil.copy2(real_loop_db, case_existing_real)
        case_existing_bytes = case_existing_real.read_bytes()
        case_existing_alias = case_work_dir / "case_existing_real.db"
        rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(case_existing_alias))
        check_error(rc, res, 1, "refused", "contact.list", "contact list on case-variant in-repo real DB")
        check(case_existing_real.read_bytes() == case_existing_bytes, "case-variant real DB bytes changed")
        rc, st_case = run_crm(current_step, current_feature, ["status"], db_env=str(case_existing_alias))
        check(
            rc == 0 and st_case.get("ok") is True and st_case.get("mode") == "real" and st_case["data"]["path_ok"] is False,
            f"status should report path_ok=false on case-variant in-repo real DB: {st_case}",
        )
        record_step(current_step, current_feature, current_entry, True, "case-variant in-repo path refused on init --mode real and reads (bytes unchanged) while status reported path_ok=false")

    current_step, current_feature, current_entry = "real.in_repo_symlink_refused", "real-mode-path-guard", "./crm contact list"
    in_repo_link = Path(work_dir) / "real_symlink.db"
    os.symlink(str(real_loop_db), str(in_repo_link))
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(in_repo_link))
    check_error(rc, res, 1, "refused", "contact.list", "contact list via in-repo symlink")
    check(real_loop_db.read_bytes() == real_loop_bytes, "symlink target bytes changed after refused read")
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(in_repo_link))
    check_error(rc, res, 1, "refused", "init", "init --mode real via in-repo symlink")
    check(real_loop_db.read_bytes() == real_loop_bytes, "symlink target bytes changed after refused init")
    rc, st_sym = run_crm(current_step, current_feature, ["status"], db_env=str(in_repo_link))
    check(
        rc == 0 and st_sym.get("ok") is True and st_sym.get("mode") == "real" and st_sym["data"]["path_ok"] is False,
        f"status should report path_ok=false on in-repo symlink: {st_sym}",
    )
    in_repo_dir_link = Path(work_dir) / "real_dir_symlink"
    os.symlink(str(real_root), str(in_repo_dir_link))
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(in_repo_dir_link / "via_link.db"))
    check_error(rc, res, 1, "refused", "init", "init --mode real via in-repo dir symlink")
    check(not (real_root / "via_link.db").exists(), "in-repo dir symlink created real DB outside")
    in_repo_sym_target = Path(work_dir) / "in_repo_sym_target.db"
    shutil.copy2(real_loop_db, in_repo_sym_target)
    in_repo_sym_bytes = in_repo_sym_target.read_bytes()
    out_to_in_repo_link = real_root / "outside_to_in_repo.db"
    os.symlink(str(in_repo_sym_target), str(out_to_in_repo_link))
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(out_to_in_repo_link))
    check_error(rc, res, 1, "refused", "contact.list", "contact list via outside symlink to in-repo real DB")
    check(in_repo_sym_target.read_bytes() == in_repo_sym_bytes, "in-repo real DB bytes changed via outside symlink")
    rc, st_out_sym = run_crm(current_step, current_feature, ["status"], db_env=str(out_to_in_repo_link))
    check(
        rc == 0 and st_out_sym.get("ok") is True and st_out_sym.get("mode") == "real" and st_out_sym["data"]["path_ok"] is False,
        f"status should report path_ok=false on outside symlink to in-repo real DB: {st_out_sym}",
    )
    record_step(current_step, current_feature, current_entry, True, "in-repo file/dir symlinks and outside symlink pointing to in-repo real DB refused (bytes unchanged, no file created) while status reported path_ok=false")

    current_step, current_feature, current_entry = "real.hardlink_refused", "real-mode-path-guard", "./crm contact list"
    hl_a = real_root / "hl_a.db"
    hl_b = real_root / "hl_b.db"
    shutil.copy2(real_loop_db, hl_a)
    os.link(str(hl_a), str(hl_b))
    hl_bytes = hl_a.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(hl_a))
    check_error(rc, res, 1, "refused", "contact.list", "contact list on hardlinked real DB")
    check(hl_a.read_bytes() == hl_bytes, "hardlinked real DB bytes changed")
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(hl_a))
    check_error(rc, res, 1, "refused", "init", "init on hardlinked real DB")
    rc, st_hl = run_crm(current_step, current_feature, ["status"], db_env=str(hl_a))
    check(
        rc == 0 and st_hl.get("ok") is True and st_hl.get("mode") == "real" and st_hl["data"]["path_ok"] is False,
        f"status should report path_ok=false on hardlinked real DB: {st_hl}",
    )
    record_step(current_step, current_feature, current_entry, True, "hardlinked real DB (st_nlink=2) refused on reads/init with bytes unchanged while status reported path_ok=false")

    current_step, current_feature, current_entry = "real.copied_into_data_refused", "real-mode-path-guard", "./crm status"
    work_db_backup = Path(work_dir) / "data" / "crm.db.backup"
    shutil.copy2(work_db, work_db_backup)
    try:
        shutil.copy2(real_loop_db, work_db)
        copied_bytes = work_db.read_bytes()
        copied_cmds = [
            (["init"], "init"),
            (["init", "--mode", "real"], "init"),
            (["init", "--mode", "demo"], "init"),
            (["reset", "--yes", "--actor", "ops"], "reset"),
            (["contact", "add", "--kind", "person", "--name", "X", "--actor", "ops"], "contact.add"),
            (["contact", "list"], "contact.list"),
            (["contact", "show", str(real_cid)], "contact.show"),
            (["note", "add", "--contact", str(real_cid), "--body", "X", "--actor", "ops"], "note.add"),
            (["followup", "add", "--contact", str(real_cid), "--summary", "X", "--due", "2026-12-01", "--actor", "ops"], "followup.add"),
            (["followup", "due"], "followup.due"),
            (["followup", "close", str(real_fid), "--actor", "ops"], "followup.close"),
            (["audit"], "audit"),
            (["verify-audit"], "verify-audit"),
            (["backup", "--out", str(real_root / "copied_in_data_bak.db")], "backup"),
        ]
        for argv_c, expected_cmd in copied_cmds:
            rc, res = run_crm(current_step, current_feature, argv_c)
            check_error(rc, res, 1, "refused", expected_cmd, f"copied real DB in data/ {argv_c}")
            check(work_db.read_bytes() == copied_bytes, f"copied real DB bytes changed on {argv_c}")
        check(not (real_root / "copied_in_data_bak.db").exists(), "backup created file from real DB copied into data/")
        rc, st_cp = run_crm(current_step, current_feature, ["status"])
        check(
            rc == 0 and st_cp.get("ok") is True and st_cp.get("mode") == "real"
            and st_cp["data"]["kind"] == "current" and st_cp["data"]["path_ok"] is False,
            f"status failed on real DB copied into data/: {st_cp}",
        )
        check(work_db.read_bytes() == copied_bytes, "copied real DB bytes changed on status")
    finally:
        shutil.move(str(work_db_backup), str(work_db))
    record_step(current_step, current_feature, current_entry, True, "real DB copied into data/crm.db refused every command except status (which answered path_ok=false) with bytes unchanged")

    current_step, current_feature, current_entry = "real.init_over_demo_refused", "real-mode-init-and-loop", "./crm init"
    ext_demo_db = real_root / "existing_demo.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(ext_demo_db))
    check(rc == 0 and res.get("ok") is True and res.get("mode") == "demo", f"ext demo init failed: {res}")
    ext_demo_bytes = ext_demo_db.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(ext_demo_db))
    check_error(rc, res, 1, "refused", "init", current_step)
    check(ext_demo_db.read_bytes() == ext_demo_bytes, "existing demo DB bytes changed on refused init --mode real")
    record_step(current_step, current_feature, current_entry, True, "init --mode real refused existing demo DB with bytes unchanged")

    current_step, current_feature, current_entry = "real.anchor_in_repo_refused", "real-mode-path-guard", "./crm verify-audit"
    in_repo_new_anchor = Path(work_dir) / "real_bad_new.anchor"
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(in_repo_new_anchor), "--anchor-new"],
        db_env=str(real_loop_db),
    )
    check_error(rc, res, 1, "refused", "verify-audit", "new anchor inside repo for real DB")
    check("details" not in res["error"], f"unexpected error.details on refused anchor: {res}")
    check(not in_repo_new_anchor.exists(), "in-repo anchor file was created for real DB")
    in_repo_existing_anchor = Path(work_dir) / "real_existing.anchor"
    real_anchor_bytes = real_anchor_out.read_bytes()
    in_repo_existing_anchor.write_bytes(real_anchor_bytes)
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(in_repo_existing_anchor)],
        db_env=str(real_loop_db),
    )
    check_error(rc, res, 1, "refused", "verify-audit", "existing anchor inside repo for real DB")
    check("details" not in res["error"], f"unexpected error.details on refused existing anchor: {res}")
    check(in_repo_existing_anchor.read_bytes() == real_anchor_bytes, "existing in-repo anchor bytes changed")
    in_repo_anchor_link = Path(work_dir) / "real_anchor_link.anchor"
    os.symlink(str(real_anchor_out), str(in_repo_anchor_link))
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(in_repo_anchor_link)],
        db_env=str(real_loop_db),
    )
    check_error(rc, res, 1, "refused", "verify-audit", "in-repo anchor symlink for real DB")
    check(real_anchor_out.read_bytes() == real_anchor_bytes, "outside anchor bytes changed via refused in-repo symlink")
    record_step(current_step, current_feature, current_entry, True, "verify-audit --anchor-file inside repo (new, existing, and symlink) refused for real DB with no error.details and files unchanged")

    current_step, current_feature, current_entry = "real.volfs_path_refused", "real-mode-path-guard", "./crm init"
    work_data_dir = Path(work_dir) / "data"
    work_data_st = os.stat(work_data_dir)
    volfs_data_dir = f"/.vol/{work_data_st.st_dev}/{work_data_st.st_ino}"
    volfs_available = (
        sys.platform == "darwin"
        and os.path.isdir("/.vol")
        and os.path.isdir(volfs_data_dir)
        and os.path.samefile(volfs_data_dir, str(work_data_dir))
    )
    if not volfs_available:
        record_step(
            current_step, current_feature, current_entry, True,
            "skipped: macOS /.vol volfs paths are unavailable on this host",
            skipped=True,
        )
    else:
        volfs_new_db = f"{volfs_data_dir}/volfs_real.db"
        rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=volfs_new_db)
        check_error(rc, res, 1, "refused", "init", "init --mode real via /.vol path into repo/data")
        check(not (work_data_dir / "volfs_real.db").exists(), "volfs path created real DB inside repo/data")
        volfs_existing = work_data_dir / "volfs_existing_real.db"
        shutil.copy2(real_loop_db, volfs_existing)
        volfs_existing_bytes = volfs_existing.read_bytes()
        volfs_existing_alias = f"{volfs_data_dir}/volfs_existing_real.db"
        rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=volfs_existing_alias)
        check_error(rc, res, 1, "refused", "contact.list", "contact list via /.vol path into repo/data")
        check(volfs_existing.read_bytes() == volfs_existing_bytes, "volfs real DB bytes changed")
        rc, st_vol = run_crm(current_step, current_feature, ["status"], db_env=volfs_existing_alias)
        check(
            rc == 0 and st_vol.get("ok") is True and st_vol.get("mode") == "real" and st_vol["data"]["path_ok"] is False,
            f"status should report path_ok=false on /.vol in-repo path: {st_vol}",
        )
        volfs_anchor = f"{volfs_data_dir}/volfs.anchor"
        rc, res = run_crm(
            current_step, current_feature, ["verify-audit", "--anchor-file", volfs_anchor, "--anchor-new"],
            db_env=str(real_loop_db),
        )
        check_error(rc, res, 1, "refused", "verify-audit", "verify-audit --anchor-file via /.vol path into repo/data")
        check("details" not in res["error"], f"unexpected error.details on refused volfs anchor: {res}")
        check(not (work_data_dir / "volfs.anchor").exists(), "volfs anchor file was created inside repo/data")
        record_step(
            current_step, current_feature, current_entry, True,
            "/.vol/<dev>/<ino> in-repo DB and anchor paths refused (bytes unchanged, no files created) while status reported path_ok=false",
        )

    # Phase 7f: R5 backup and restore checks.
    current_step, current_feature, current_entry = "backup.demo", "backup-demo", "./crm backup"
    rc, demo_st_bak = run_crm(current_step, current_feature, ["status"])
    check(rc == 0 and demo_st_bak.get("ok") is True, f"demo status before backup failed: {demo_st_bak}")
    demo_bak_dir = Path(work_dir) / "demo_backups"
    demo_bak_dir.mkdir()
    demo_bak_path = demo_bak_dir / "demo_bak.db"
    rc, demo_bak_res = run_crm(current_step, current_feature, ["backup", "--out", str(demo_bak_path)])
    check(
        rc == 0
        and demo_bak_res.get("ok") is True
        and demo_bak_res.get("command") == "backup"
        and demo_bak_res.get("mode") == "demo"
        and demo_bak_res["data"] == {
            "path": os.path.abspath(str(demo_bak_path)),
            "mode": "demo",
            "db_id": demo_st_bak["data"]["db_id"],
            "contacts": demo_st_bak["data"]["contacts"],
            "notes": demo_st_bak["data"]["notes"],
            "followups": demo_st_bak["data"]["followups"],
            "tiers": demo_st_bak["data"]["tiers"],
            "audit_entries": demo_st_bak["data"]["audit_entries"],
            "head_hash": demo_st_bak["data"]["head_hash"],
            "chain_ok": True,
        },
        f"backup.demo clean backup failed: {demo_bak_res}",
    )
    # Broken audit chain is still backed up and reported with chain_ok=False.
    bak_broken_src = Path(work_dir) / "bak_broken_src.db"
    shutil.copy2(work_db, bak_broken_src)
    _tamper_audit_db(
        bak_broken_src, ("audit_entries_no_update",),
        lambda c: c.execute("UPDATE audit_entries SET actor = 'tampered-bak' WHERE id = 1"),
    )
    bak_broken_out = demo_bak_dir / "bak_broken_out.db"
    rc, bak_broken_res = run_crm(
        current_step, current_feature, ["backup", "--out", str(bak_broken_out)],
        db_env=str(bak_broken_src),
    )
    check(
        rc == 0
        and bak_broken_res.get("ok") is True
        and bak_broken_res.get("mode") == "demo"
        and bak_broken_res["data"]["chain_ok"] is False
        and bak_broken_res["data"]["head_hash"] == demo_st_bak["data"]["head_hash"],
        f"backup.demo broken-chain backup failed: {bak_broken_res}",
    )
    # Concurrent WAL writes prove head_hash is read from the destination snapshot, not the source.
    cw_src = Path(work_dir) / "bak_cw_src.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(cw_src))
    check(rc == 0 and res.get("ok") is True, f"bak_cw init failed: {res}")
    rc, cw_st0 = run_crm(current_step, current_feature, ["status"], db_env=str(cw_src))
    check(rc == 0 and cw_st0.get("ok") is True, f"bak_cw status failed: {cw_st0}")
    cw_head_init = cw_st0["data"]["head_hash"]
    cw_setup = sqlite3.connect(str(cw_src), isolation_level=None)
    cw_setup.execute("PRAGMA journal_mode=WAL")
    cw_setup.execute("PRAGMA wal_autocheckpoint=0")
    cw_setup.execute("PRAGMA synchronous=NORMAL")
    cw_setup.close()
    cw_stop = threading.Event()
    cw_writes = [0]
    cw_errors: List[str] = []

    def _cw_writer() -> None:
        wc = sqlite3.connect(str(cw_src), timeout=5.0, isolation_level=None)
        wc.execute("PRAGMA busy_timeout=5000")
        wc.execute("PRAGMA wal_autocheckpoint=0")
        wc.execute("PRAGMA synchronous=NORMAL")
        prev_h = cw_head_init
        row_id = 0
        try:
            while not cw_stop.is_set():
                try:
                    wc.execute("BEGIN IMMEDIATE")
                    row_id += 1
                    ts = "2026-12-08T00:00:00Z"
                    ch_txt = json.dumps({"n": row_id})
                    c_hash = _va_changes_digest(ch_txt)
                    r_hash = _va_audit_hash(prev_h, row_id, "cw-writer", "contact.add", "contact", row_id, c_hash, ts)
                    wc.execute(
                        "INSERT INTO audit_entries "
                        "(id, actor, action, entity_type, entity_id, changes, created_at, changes_hash, prev_hash, hash) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (row_id, "cw-writer", "contact.add", "contact", row_id, ch_txt, ts, c_hash, prev_h, r_hash),
                    )
                    wc.execute("COMMIT")
                    prev_h = r_hash
                    cw_writes[0] += 1
                except sqlite3.Error as exc:
                    row_id -= 1
                    try:
                        wc.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                    if "locked" not in str(exc).lower() and "busy" not in str(exc).lower():
                        cw_errors.append(str(exc))
                        break
        finally:
            wc.close()

    cw_thread = threading.Thread(target=_cw_writer)
    cw_thread.start()
    cw_backups: List[Tuple[Path, Dict[str, Any]]] = []
    try:
        cw_deadline = time.monotonic() + 3.0
        while cw_writes[0] < 5 and time.monotonic() < cw_deadline:
            time.sleep(0.005)
        check(cw_writes[0] >= 5, f"concurrent writer failed to start: writes={cw_writes[0]} errors={cw_errors}")
        for idx in range(3):
            cw_bak = demo_bak_dir / f"bak_cw_{idx}.db"
            committed_before = cw_writes[0]
            rc_b, res_b = run_crm(
                current_step, current_feature, ["backup", "--out", str(cw_bak)],
                db_env=str(cw_src),
            )
            check(
                rc_b == 0
                and res_b.get("ok") is True
                and res_b["data"]["chain_ok"] is True
                and res_b["data"]["audit_entries"] >= committed_before,
                f"cw backup {idx} failed or missed committed WAL writes (committed_before={committed_before}): {res_b}",
            )
            cw_backups.append((cw_bak, res_b))
    finally:
        cw_stop.set()
        cw_thread.join(timeout=10.0)
    check(cw_errors == [], f"concurrent writer errors: {cw_errors}")
    for idx, (cw_bak, res_b) in enumerate(cw_backups):
        cw_rest = Path(work_dir) / f"bak_cw_rest_{idx}.db"
        shutil.copy2(cw_bak, cw_rest)
        os.chmod(cw_rest, 0o600)
        rc_v, res_v = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(cw_rest))
        check(
            rc_v == 0
            and res_v.get("ok") is True
            and res_v["data"]["head_hash"] == res_b["data"]["head_hash"]
            and res_v["data"]["entries"] == res_b["data"]["audit_entries"],
            f"backup {idx} head_hash did not match destination verify-audit: backup={res_b['data']} verify={res_v}",
        )
    record_step(current_step, current_feature, current_entry, True, "demo backup matched status/verify-audit, backed up broken chain with chain_ok=false, and read head_hash from destination under concurrent writes")

    current_step, current_feature, current_entry = "backup.real_outside", "backup-real-outside", "./crm backup"
    rc, real_st_bak = run_crm(current_step, current_feature, ["status"], db_env=str(real_loop_db))
    check(rc == 0 and real_st_bak.get("ok") is True, f"real status before backup failed: {real_st_bak}")
    real_bak_dir = real_root / "backups"
    real_bak_dir.mkdir()
    real_bak_path = real_bak_dir / "real_loop_bak.db"
    rc, real_bak_res = run_crm(
        current_step, current_feature, ["backup", "--out", str(real_bak_path)],
        db_env=str(real_loop_db), expect_mode_env="real",
    )
    check(
        rc == 0
        and real_bak_res.get("ok") is True
        and real_bak_res.get("command") == "backup"
        and real_bak_res.get("mode") == "real"
        and real_bak_res["data"] == {
            "path": os.path.abspath(str(real_bak_path)),
            "mode": "real",
            "db_id": real_st_bak["data"]["db_id"],
            "contacts": real_st_bak["data"]["contacts"],
            "notes": real_st_bak["data"]["notes"],
            "followups": real_st_bak["data"]["followups"],
            "tiers": real_st_bak["data"]["tiers"],
            "audit_entries": real_st_bak["data"]["audit_entries"],
            "head_hash": real_st_bak["data"]["head_hash"],
            "chain_ok": True,
        },
        f"backup.real_outside failed: {real_bak_res}",
    )
    record_step(current_step, current_feature, current_entry, True, "real DB backed up outside repo with matching mode, db_id, counts, head_hash, and chain_ok=true")

    current_step, current_feature, current_entry = "backup.refuse_existing", "backup-refuse-existing-and-symlinks", "./crm backup"
    bak_existing = real_bak_dir / "bak_existing_sentinel.db"
    bak_existing.write_bytes(b"do-not-overwrite\n")
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(bak_existing)])
    check_error(rc, res, 1, "refused", "backup", "demo backup over existing file")
    check(bak_existing.read_bytes() == b"do-not-overwrite\n", "existing file bytes changed on refused demo backup")
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(bak_existing)], db_env=str(real_loop_db))
    check_error(rc, res, 1, "refused", "backup", "real backup over existing file")
    check(bak_existing.read_bytes() == b"do-not-overwrite\n", "existing file bytes changed on refused real backup")
    record_step(current_step, current_feature, current_entry, True, "backup refused existing file for demo and real DBs leaving sentinel bytes unchanged")

    current_step, current_feature, current_entry = "backup.refuse_dangling_symlink", "backup-refuse-existing-and-symlinks", "./crm backup"
    bak_dangling_target = real_bak_dir / "bak_dangling_missing.db"
    bak_dangling_link = real_bak_dir / "bak_dangling_link.db"
    os.symlink(str(bak_dangling_target), str(bak_dangling_link))
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(bak_dangling_link)])
    check_error(rc, res, 1, "refused", "backup", "demo backup over dangling symlink")
    check(os.path.islink(bak_dangling_link) and not bak_dangling_target.exists(), "dangling symlink target created on demo backup")
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(bak_dangling_link)], db_env=str(real_loop_db))
    check_error(rc, res, 1, "refused", "backup", "real backup over dangling symlink")
    check(os.path.islink(bak_dangling_link) and not bak_dangling_target.exists(), "dangling symlink target created on real backup")
    record_step(current_step, current_feature, current_entry, True, "backup refused dangling symlink for demo and real DBs without creating target")

    current_step, current_feature, current_entry = "backup.refuse_same_dir", "backup-refuse-same-dir", "./crm backup"
    same_dir_demo = work_db.parent / "same_dir_demo_bak.db"
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(same_dir_demo)])
    check_error(rc, res, 1, "refused", "backup", "demo backup in same directory as source DB")
    check(not same_dir_demo.exists(), "same-dir demo backup created file")
    same_dir_real = real_root / "same_dir_real_bak.db"
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(same_dir_real)], db_env=str(real_loop_db))
    check_error(rc, res, 1, "refused", "backup", "real backup in same directory as source DB")
    check(not same_dir_real.exists(), "same-dir real backup created file")
    mirror_dir = Path(work_dir) / "bak_mirror"
    mirror_dir.mkdir()
    mirror_src = mirror_dir / "bak.db-journal"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(mirror_src))
    check(rc == 0 and res.get("ok") is True, f"mirror init failed: {res}")
    mirror_out = mirror_dir / "bak.db"
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(mirror_out)], db_env=str(mirror_src))
    check_error(rc, res, 1, "refused", "backup", "sidecar-named source backup in same directory")
    check(mirror_src.exists() and not mirror_out.exists(), "mirror same-dir backup deleted source or created out")
    rc, mirror_st = run_crm(current_step, current_feature, ["status"], db_env=str(mirror_src))
    check(rc == 0 and mirror_st["data"]["kind"] == "current", f"mirror source damaged after refused backup: {mirror_st}")
    sym_src_a = Path(work_dir) / "bak_sym_a"
    sym_src_b = Path(work_dir) / "bak_sym_b"
    sym_src_a.mkdir()
    sym_src_b.mkdir()
    sym_target_b = sym_src_b / "target.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(sym_target_b))
    check(rc == 0 and res.get("ok") is True, f"symlink source init failed: {res}")
    sym_link_a = sym_src_a / "link.db"
    os.symlink(str(sym_target_b), str(sym_link_a))
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(sym_src_a / "out_a.db")], db_env=str(sym_link_a))
    check_error(rc, res, 1, "refused", "backup", "symlinked source backup in symlink dir A")
    check(not (sym_src_a / "out_a.db").exists(), "backup created in symlink dir A")
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(sym_src_b / "out_b.db")], db_env=str(sym_link_a))
    check_error(rc, res, 1, "refused", "backup", "symlinked source backup in target dir B")
    check(not (sym_src_b / "out_b.db").exists(), "backup created in target dir B")
    record_step(current_step, current_feature, current_entry, True, "backup refused same-directory --out for demo, real, sidecar-named source, and symlinked source DBs without creating files")

    current_step, current_feature, current_entry = "backup.refuse_in_repo_real", "backup-refuse-in-repo-real", "./crm backup"
    in_repo_bak_direct = Path(work_dir) / "real_bak_inside.db"
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(in_repo_bak_direct)], db_env=str(real_loop_db))
    check_error(rc, res, 1, "refused", "backup", "real backup direct inside repo")
    check(not in_repo_bak_direct.exists(), "in-repo real backup file was created")
    rc, res = run_crm(
        current_step, current_feature, ["backup", "--out", str(in_repo_dir_link / "backups" / "real_bak_via_in_sym.db")],
        db_env=str(real_loop_db),
    )
    check_error(rc, res, 1, "refused", "backup", "real backup via in-repo dir symlink")
    check(not (real_bak_dir / "real_bak_via_in_sym.db").exists(), "real backup created via in-repo symlink")
    out_sym_to_work = real_root / "out_sym_to_work_bak"
    os.symlink(work_dir, str(out_sym_to_work))
    rc, res = run_crm(
        current_step, current_feature, ["backup", "--out", str(out_sym_to_work / "real_bak_via_out_sym.db")],
        db_env=str(real_loop_db),
    )
    check_error(rc, res, 1, "refused", "backup", "real backup via outside symlink into repo")
    check(not (Path(work_dir) / "real_bak_via_out_sym.db").exists(), "real backup created via outside symlink into repo")
    if is_case_insensitive:
        rc, res = run_crm(
            current_step, current_feature, ["backup", "--out", str(case_work_dir / "real_bak_case.db")],
            db_env=str(real_loop_db),
        )
        check_error(rc, res, 1, "refused", "backup", "real backup via case-variant in-repo path")
        check(not (work_p / "real_bak_case.db").exists(), "real backup created via case-variant in-repo path")
    if volfs_available:
        rc, res = run_crm(
            current_step, current_feature, ["backup", "--out", f"{volfs_data_dir}/real_bak_volfs.db"],
            db_env=str(real_loop_db),
        )
        check_error(rc, res, 1, "refused", "backup", "real backup via /.vol in-repo path")
        check(not (work_data_dir / "real_bak_volfs.db").exists(), "real backup created via /.vol in-repo path")
    record_step(current_step, current_feature, current_entry, True, "real DB backup refused in-repo direct, symlink, case-variant, and /.vol paths without creating files")

    current_step, current_feature, current_entry = "backup.readonly_mode", "backup-readonly-mode", "./crm backup"
    ro_bak_path = real_bak_dir / "real_ro_bak.db"
    prev_umask_bak = os.umask(0o022)
    try:
        rc, ro_bak_res = run_crm(
            current_step, current_feature, ["backup", "--out", str(ro_bak_path)],
            db_env=str(real_loop_db),
        )
    finally:
        os.umask(prev_umask_bak)
    check(rc == 0 and ro_bak_res.get("ok") is True, f"backup.readonly_mode backup failed: {ro_bak_res}")
    ro_mode = os.stat(ro_bak_path).st_mode & 0o777
    check(ro_mode == 0o400, f"expected backup file mode 0o400, got {oct(ro_mode)}")
    ro_bytes_before = ro_bak_path.read_bytes()
    rc, ro_write_err = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Blocked RO Write", "--actor", "ops"],
        db_env=str(ro_bak_path),
    )
    check_error(rc, ro_write_err, 1, "db_error", "contact.add", "write directly to 0400 backup")
    check(ro_bak_path.read_bytes() == ro_bytes_before, "0400 backup bytes changed after direct write attempt")
    record_step(current_step, current_feature, current_entry, True, "backup file created with mode 0400 under umask 0022 and refused direct writes with bytes unchanged")

    current_step, current_feature, current_entry = "backup.restore_write", "backup-restore-recipe", "./crm backup"
    restored_real_db = real_root / "real_restored.db"
    shutil.copy2(real_bak_path, restored_real_db)
    os.chmod(restored_real_db, 0o600)
    rc, rest_va = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(restored_real_db))
    check(
        rc == 0
        and rest_va.get("ok") is True
        and rest_va.get("mode") == "real"
        and rest_va["data"]["head_hash"] == real_bak_res["data"]["head_hash"]
        and rest_va["data"]["entries"] == real_bak_res["data"]["audit_entries"],
        f"restored verify-audit mismatch: {rest_va} vs backup={real_bak_res}",
    )
    rc, rest_st = run_crm(current_step, current_feature, ["status"], db_env=str(restored_real_db))
    check(
        rc == 0
        and rest_st.get("ok") is True
        and rest_st.get("mode") == "real"
        and rest_st["data"]["kind"] == "current"
        and rest_st["data"]["mode"] == "real"
        and rest_st["data"]["db_id"] == real_st_bak["data"]["db_id"]
        and rest_st["data"]["path_ok"] is True,
        f"restored status mismatch: {rest_st}",
    )
    rest_anchor = real_root / "real_restored.anchor"
    rc, rest_va_anc = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(rest_anchor), "--anchor-new"],
        db_env=str(restored_real_db),
    )
    check(rc == 0 and rest_va_anc.get("ok") is True and rest_anchor.exists(), f"restored new anchor failed: {rest_va_anc}")
    rc, rest_add = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "person", "--name", "Restored Person", "--actor", "restore-agent"],
        db_env=str(restored_real_db),
    )
    check(rc == 0 and rest_add.get("ok") is True and rest_add.get("mode") == "real", f"restored contact add failed: {rest_add}")
    rest_new_cid = rest_add["data"]["contact"]["id"]
    rc, rest_show = run_crm(current_step, current_feature, ["contact", "show", str(rest_new_cid)], db_env=str(restored_real_db))
    check(
        rc == 0 and rest_show.get("ok") is True and rest_show["data"]["contact"]["name"] == "Restored Person",
        f"restored contact show readback failed: {rest_show}",
    )
    rc, rest_va_after = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(rest_anchor)],
        db_env=str(restored_real_db),
    )
    check(
        rc == 0
        and rest_va_after.get("ok") is True
        and rest_va_after["data"]["entries"] == real_bak_res["data"]["audit_entries"] + 1
        and len(rest_anchor.read_text(encoding="utf-8").splitlines()) == 2,
        f"restored post-write anchor advance failed: {rest_va_after}",
    )
    record_step(current_step, current_feature, current_entry, True, "restore recipe (copy, chmod 600, verify-audit matching head_hash, status preserving mode/db_id, new anchor, contact add + readback) succeeded")

    # Phase 7c: Relationship tiers on a fresh demo DB (tier list/add/set, contact tier, audit entries).
    cadence_db = Path(work_dir) / "cadence" / "crm.db"

    def cadence_audit_count() -> int:
        rc_c, st_c = run_crm(current_step, current_feature, ["status"], db_env=str(cadence_db))
        check(rc_c == 0 and st_c.get("ok") is True, f"cadence status failed: {st_c}")
        return st_c["data"]["audit_entries"]

    def cadence_latest_audit() -> Dict[str, Any]:
        rc_a, res_a = run_crm(current_step, current_feature, ["audit", "--limit", "1"], db_env=str(cadence_db))
        check(rc_a == 0 and res_a.get("ok") is True and len(res_a["data"]["entries"]) == 1, f"cadence audit failed: {res_a}")
        return res_a["data"]["entries"][0]

    def cadence_tier_list() -> List[Dict[str, Any]]:
        rc_l, res_l = run_crm(current_step, current_feature, ["tier", "list"], db_env=str(cadence_db))
        check(rc_l == 0 and res_l.get("ok") is True and res_l.get("command") == "tier.list", f"tier list failed: {res_l}")
        return res_l["data"]["tiers"]

    current_step, current_feature, current_entry = "cadence.demo_tiers_seeded", "cadence-tiers", "./crm tier list"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["tiers"] == expected_seed_counts["tiers"], f"cadence init failed: {res}")
    rc, res = run_crm(current_step, current_feature, ["tier", "list"], db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True and res.get("command") == "tier.list" and res.get("mode") == "demo", f"tier list failed: {res}")
    seed_tier_counts = {t["id"]: 0 for t in seed.get("tiers", [])}
    for c in seed["contacts"]:
        if c.get("tier_id") in seed_tier_counts:
            seed_tier_counts[c["tier_id"]] += 1
    expected_seed_tiers = [
        {**t, "contacts": seed_tier_counts[t["id"]]}
        for t in sorted(seed.get("tiers", []), key=lambda t: (t["cadence_days"], t["name"]))
    ]
    check(res["data"] == {"tiers": expected_seed_tiers}, f"seeded tiers mismatch: got {res['data']}, expected {expected_seed_tiers}")
    record_step(current_step, current_feature, current_entry, True, f"tier list returned the seeded tiers by cadence ascending with contact counts: {expected_seed_tiers}")

    current_step, current_feature, current_entry = "cadence.tier_add", "cadence-tiers", "./crm tier add"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["tier", "add", "--name", "vip", "--cadence-days", "2", "--actor", "cadence-agent"], db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True and res.get("command") == "tier.add", f"tier add failed: {res}")
    vip = res["data"]["tier"]
    check(vip["name"] == "vip" and vip["cadence_days"] == 2 and isinstance(vip["id"], int), f"unexpected tier row: {vip}")
    check(res["data"]["audit_id"] == before_count + 1 and cadence_audit_count() == before_count + 1, f"tier add did not append one audit entry: {res}")
    entry = cadence_latest_audit()
    check(
        entry["id"] == res["data"]["audit_id"] and entry["actor"] == "cadence-agent" and entry["action"] == "tier.add"
        and entry["entity_type"] == "tier" and entry["entity_id"] == vip["id"] and entry["changes"] == vip,
        f"unexpected tier.add audit entry: {entry}",
    )
    record_step(current_step, current_feature, current_entry, True, f"tier add created {vip} with tier.add audit entry id={entry['id']}")

    current_step, current_feature, current_entry = "cadence.tier_add_exists", "cadence-tiers", "./crm tier add"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["tier", "add", "--name", "vip", "--cadence-days", "9"], actor_env="cadence-agent", db_env=str(cadence_db))
    check_error(rc, res, 2, "invalid_args", "tier.add", current_step)
    check(res["error"].get("details") == {"reason": "tier_exists"}, f"expected details.reason=tier_exists: {res}")
    check(cadence_audit_count() == before_count, "tier add on an existing name wrote an audit entry")
    check([t for t in cadence_tier_list() if t["name"] == "vip"][0]["cadence_days"] == 2, "tier add on an existing name changed its cadence")
    record_step(current_step, current_feature, current_entry, True, "tier add on an existing name exited 2 with invalid_args, details.reason=tier_exists, nothing written")

    current_step, current_feature, current_entry = "cadence.tier_set_update", "cadence-tiers", "./crm tier set"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["tier", "set", "--name", "key", "--cadence-days", "2", "--actor", "cadence-agent"], db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True and res.get("command") == "tier.set", f"tier set failed: {res}")
    check(res["data"]["tier"]["name"] == "key" and res["data"]["tier"]["cadence_days"] == 2 and res["data"]["changed"] is True, f"unexpected tier set data: {res}")
    check(res["data"]["audit_id"] == before_count + 1 and cadence_audit_count() == before_count + 1, f"tier set did not append one audit entry: {res}")
    entry = cadence_latest_audit()
    check(
        entry["id"] == res["data"]["audit_id"] and entry["action"] == "tier.set" and entry["entity_type"] == "tier"
        and entry["entity_id"] == res["data"]["tier"]["id"] and entry["changes"] == {"cadence_days": {"from": 3, "to": 2}},
        f"unexpected tier.set audit entry: {entry}",
    )
    check([t for t in cadence_tier_list() if t["name"] == "key"][0]["cadence_days"] == 2, "tier set change not persisted")
    record_step(current_step, current_feature, current_entry, True, "tier set key 3 -> 2 returned changed=true with tier.set audit changes from 3 to 2")

    current_step, current_feature, current_entry = "cadence.tier_set_missing", "cadence-tiers", "./crm tier set"
    before_count = cadence_audit_count()
    before_tiers = cadence_tier_list()
    rc, res = run_crm(current_step, current_feature, ["tier", "set", "--name", "weekyl", "--cadence-days", "7", "--actor", "cadence-agent"], db_env=str(cadence_db))
    check_error(rc, res, 1, "not_found", "tier.set", current_step)
    check(cadence_tier_list() == before_tiers and cadence_audit_count() == before_count, "tier set on a missing name created a tier or wrote an audit entry")
    record_step(current_step, current_feature, current_entry, True, "tier set on a typo name exited 1 with not_found and created no tier or audit entry")

    current_step, current_feature, current_entry = "cadence.tier_set_noop", "cadence-tiers", "./crm tier set"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["tier", "set", "--name", "key", "--cadence-days", "2", "--actor", "cadence-agent"], db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True, f"tier set no-op failed: {res}")
    check(res["data"]["changed"] is False and res["data"]["audit_id"] is None and res["data"]["tier"]["cadence_days"] == 2, f"unexpected no-op tier set data: {res}")
    check(cadence_audit_count() == before_count, "tier set no-op wrote an audit entry")
    record_step(current_step, current_feature, current_entry, True, "tier set to the current cadence returned changed=false, audit_id=null, and wrote no audit entry")

    current_step, current_feature, current_entry = "cadence.tier_invalid", "cadence-tiers", "./crm tier add"
    before_count = cadence_audit_count()
    before_tiers = cadence_tier_list()
    for bad_argv in (
        ["tier", "add", "--name", "bad", "--cadence-days", "0"],
        ["tier", "add", "--name", "bad", "--cadence-days", "367"],
        ["tier", "add", "--name", "bad", "--cadence-days", "abc"],
        ["tier", "add", "--name", "Key", "--cadence-days", "3"],
        ["tier", "add", "--name", "a b", "--cadence-days", "3"],
        ["tier", "set", "--name", "key", "--cadence-days", "0"],
    ):
        rc, res = run_crm(current_step, current_feature, bad_argv, actor_env="cadence-agent", db_env=str(cadence_db))
        check_error(rc, res, 2, "invalid_args", f"tier.{bad_argv[1]}", f"{current_step} {bad_argv}")
    check(cadence_tier_list() == before_tiers and cadence_audit_count() == before_count, "invalid tier input changed tiers or audit entries")
    record_step(current_step, current_feature, current_entry, True, "cadence 0, 367, abc and names Key, 'a b' exited 2 with invalid_args and wrote nothing")

    current_step, current_feature, current_entry = "cadence.tier_list_order", "cadence-tiers", "./crm tier list"
    rc, res = run_crm(current_step, current_feature, ["tier", "add", "--name", "aa-close", "--cadence-days", "30"], actor_env="cadence-agent", db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True, f"tie-break tier add failed: {res}")
    listed = [(t["name"], t["cadence_days"]) for t in cadence_tier_list()]
    expected_order = sorted(listed, key=lambda t: (t[1], t[0]))
    check(listed == expected_order, f"tier list not ordered by cadence_days then name: {listed}")
    check(listed.index(("aa-close", 30)) < listed.index(("monthly", 30)), f"newer tier with an earlier name must sort first on a cadence tie: {listed}")
    record_step(current_step, current_feature, current_entry, True, f"tier list ordered by cadence_days then name: {listed}")

    seed_untiered = [c["id"] for c in sorted(seed["contacts"], key=lambda c: c["id"]) if c.get("tier_id") is None]
    tier_probe_cid = seed_untiered[0] if seed_untiered else None
    if tier_probe_cid is None:
        rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Tier Probe"], actor_env="cadence-agent", db_env=str(cadence_db))
        check(rc == 0 and res.get("ok") is True, f"tier probe contact add failed: {res}")
        tier_probe_cid = res["data"]["contact"]["id"]

    current_step, current_feature, current_entry = "cadence.contact_tier_set", "cadence-contact-tier", "./crm contact tier"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(tier_probe_cid), "--tier", "monthly", "--actor", "cadence-agent"], db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.tier", f"contact tier failed: {res}")
    check(
        res["data"]["contact_id"] == tier_probe_cid and res["data"]["tier"] == "monthly" and res["data"]["changed"] is True
        and res["data"]["audit_id"] == before_count + 1,
        f"unexpected contact tier data: {res}",
    )
    entry = cadence_latest_audit()
    check(
        entry["id"] == res["data"]["audit_id"] and entry["action"] == "contact.tier" and entry["entity_type"] == "contact"
        and entry["entity_id"] == tier_probe_cid and entry["changes"] == {"tier": {"from": None, "to": "monthly"}},
        f"unexpected contact.tier audit entry: {entry}",
    )
    rc, res_show = run_crm(current_step, current_feature, ["contact", "show", str(tier_probe_cid)], db_env=str(cadence_db))
    check(rc == 0 and res_show["data"]["contact"]["tier"] == "monthly", f"contact show did not report the new tier: {res_show}")
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(tier_probe_cid), "--tier", "monthly"], actor_env="cadence-agent", db_env=str(cadence_db))
    check(rc == 0 and res["data"] == {"contact_id": tier_probe_cid, "tier": "monthly", "changed": False, "audit_id": None}, f"unexpected no-op contact tier: {res}")
    check(cadence_audit_count() == before_count, "contact tier no-op wrote an audit entry")
    record_step(current_step, current_feature, current_entry, True, f"contact tier {tier_probe_cid} --tier monthly audited from null to monthly; repeating it returned changed=false with no audit entry")

    current_step, current_feature, current_entry = "cadence.contact_tier_clear", "cadence-contact-tier", "./crm contact tier"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(tier_probe_cid), "--clear", "--actor", "cadence-agent"], db_env=str(cadence_db))
    check(rc == 0 and res.get("ok") is True, f"contact tier --clear failed: {res}")
    check(res["data"]["tier"] is None and res["data"]["changed"] is True and res["data"]["audit_id"] == before_count + 1, f"unexpected clear data: {res}")
    entry = cadence_latest_audit()
    check(entry["action"] == "contact.tier" and entry["changes"] == {"tier": {"from": "monthly", "to": None}}, f"unexpected clear audit entry: {entry}")
    rc, res_list = run_crm(current_step, current_feature, ["contact", "list", "--limit", "500"], db_env=str(cadence_db))
    check(rc == 0 and [c["tier"] for c in res_list["data"]["contacts"] if c["id"] == tier_probe_cid] == [None], f"contact list did not report tier=null after clear: {res_list}")
    record_step(current_step, current_feature, current_entry, True, f"contact tier {tier_probe_cid} --clear audited from monthly to null and contact list shows tier=null")

    current_step, current_feature, current_entry = "cadence.contact_tier_unknown", "cadence-contact-tier", "./crm contact tier"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(tier_probe_cid), "--tier", "nope"], actor_env="cadence-agent", db_env=str(cadence_db))
    check_error(rc, res, 1, "not_found", "contact.tier", "unknown tier")
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", "999999", "--tier", "key"], actor_env="cadence-agent", db_env=str(cadence_db))
    check_error(rc, res, 1, "not_found", "contact.tier", "unknown contact")
    check(cadence_audit_count() == before_count, "unknown contact or tier wrote an audit entry")
    record_step(current_step, current_feature, current_entry, True, "contact tier with an unknown tier or contact exited 1 with not_found and wrote nothing")

    current_step, current_feature, current_entry = "cadence.contact_tier_both", "cadence-contact-tier", "./crm contact tier"
    before_count = cadence_audit_count()
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(tier_probe_cid), "--tier", "key", "--clear"], actor_env="cadence-agent", db_env=str(cadence_db))
    check_error(rc, res, 2, "invalid_args", "contact.tier", "both --tier and --clear")
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(tier_probe_cid)], actor_env="cadence-agent", db_env=str(cadence_db))
    check_error(rc, res, 2, "invalid_args", "contact.tier", "neither --tier nor --clear")
    check(cadence_audit_count() == before_count, "contact tier with both or neither flag wrote an audit entry")
    rc, va = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(cadence_db))
    check(rc == 0 and va.get("ok") is True and va["data"]["bad_count"] == 0 and va["data"]["entries"] == before_count, f"audit chain broken after tier writes: {va}")
    record_step(current_step, current_feature, current_entry, True, "contact tier with both or neither of --tier/--clear exited 2 with invalid_args; verify-audit clean after all tier writes")

    # Phase 7d: Cadence due and note list on a fresh demo DB (phase 2 of the relationship cadence).
    due_db = Path(work_dir) / "cadence-due" / "crm.db"
    interaction_channels = ("call", "email", "meeting")

    def parse_ts(value: str) -> datetime:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)

    def fmt_ts(value: datetime) -> str:
        return value.strftime("%Y-%m-%dT%H:%M:%SZ")

    def read_rows(db_path: Path, sql: str) -> List[Tuple[Any, ...]]:
        conn_ro = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            return conn_ro.execute(sql).fetchall()
        finally:
            conn_ro.close()

    def oracle_due(db_path: Path, as_of: str, tier_name: Optional[str] = None) -> List[Dict[str, Any]]:
        # Independent reference for the overdue rule, read straight from the SQLite file.
        tiers = {r[0]: {"id": r[0], "name": r[1], "cadence_days": r[2]} for r in read_rows(db_path, "SELECT id, name, cadence_days FROM tiers")}
        contacts = read_rows(db_path, "SELECT id, kind, name, created_at, tier_id FROM contacts")
        notes = read_rows(db_path, "SELECT id, contact_id, channel, body, created_at FROM notes")
        followups = read_rows(db_path, "SELECT id, contact_id, summary, due_at, status FROM followups")
        as_of_dt = parse_ts(as_of)
        items: List[Dict[str, Any]] = []
        for cid, kind, name, created_at, tier_id in contacts:
            tier = tiers.get(tier_id)
            if tier is None or (tier_name is not None and tier["name"] != tier_name):
                continue
            interactions = [n for n in notes if n[1] == cid and n[2] in interaction_channels and parse_ts(n[4]) <= as_of_dt]
            if interactions:
                last = max(interactions, key=lambda n: (parse_ts(n[4]), n[0]))
                last_dt = parse_ts(last[4])
                last_note: Optional[Dict[str, Any]] = {"id": last[0], "channel": last[2], "body": last[3]}
            else:
                last_dt = parse_ts(created_at)
                last_note = None
            due_dt = last_dt + timedelta(days=tier["cadence_days"])
            if due_dt > as_of_dt:
                continue
            open_followups = sorted(
                ({"id": f[0], "summary": f[2], "due_at": f[3]} for f in followups if f[1] == cid and f[4] == "open"),
                key=lambda f: (f["due_at"], f["id"]),
            )
            items.append({
                "contact": {"id": cid, "kind": kind, "name": name},
                "tier": dict(tier),
                "last_interaction_at": fmt_ts(last_dt),
                "last_note": last_note,
                "due_at": fmt_ts(due_dt),
                "overdue_days": int((as_of_dt - due_dt).total_seconds() // 86400),
                "open_followups": open_followups,
            })
        items.sort(key=lambda i: (-i["overdue_days"], i["tier"]["cadence_days"], i["contact"]["id"]))
        return items

    def oracle_notes(db_path: Path) -> List[Dict[str, Any]]:
        rows = read_rows(
            db_path,
            "SELECT n.id, n.contact_id, c.name, n.channel, n.body, n.created_at FROM notes n LEFT JOIN contacts c ON c.id = n.contact_id",
        )
        notes_out = [
            {"id": r[0], "contact_id": r[1], "contact_name": r[2], "channel": r[3], "body": r[4], "created_at": r[5]}
            for r in rows
        ]
        # id is insertion order and the --before-id cursor, so it is the only sort key.
        notes_out.sort(key=lambda n: n["id"], reverse=True)
        return notes_out

    def by_contact_id(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        return sorted(items, key=lambda i: i["contact"]["id"])

    def cadence_ok(rc_d: int, res_d: Any) -> Dict[str, Any]:
        check(rc_d == 0 and res_d.get("ok") is True and res_d.get("command") == "cadence.due" and res_d.get("mode") == "demo", f"cadence due failed: {res_d}")
        check(set(res_d["data"]) == {"as_of", "due", "truncated"}, f"cadence due data keys: {res_d['data']}")
        return res_d["data"]

    demo_as_of = "2025-03-04"
    far_as_of = "2100-01-01T00:00:00Z"

    current_step, current_feature, current_entry = "cadence.due_demo", "cadence-due", "./crm cadence due"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(due_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["created"] is True, f"cadence due init failed: {res}")
    expected_demo = oracle_due(due_db, demo_as_of + "T23:59:59Z")
    check(expected_demo and any(i["last_note"] is not None for i in expected_demo), f"demo seed must leave a tiered contact due on {demo_as_of} after an interaction note: {expected_demo}")
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", demo_as_of], db_env=str(due_db)))
    check(data == {"as_of": demo_as_of + "T23:59:59Z", "due": expected_demo, "truncated": False}, f"cadence due --as-of {demo_as_of} mismatch: got {data}, expected {expected_demo}")
    untiered_ids = {c["id"] for c in seed["contacts"] if c.get("tier_id") is None}
    check(not untiered_ids & {i["contact"]["id"] for i in data["due"]}, f"untiered contacts listed: {data}")
    before = datetime.now(timezone.utc)
    data_now = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due"], db_env=str(due_db)))
    after = datetime.now(timezone.utc)
    check_utc_recent(data_now["as_of"], before, after, "cadence due default as_of")
    check(by_contact_id(data_now["due"]) == by_contact_id(oracle_due(due_db, data_now["as_of"])), f"cadence due at the current time mismatch: {data_now}")
    record_step(current_step, current_feature, current_entry, True, f"cadence due --as-of {demo_as_of} listed only {[(i['contact']['name'], i['overdue_days']) for i in data['due']]}; default as_of is the current UTC time")

    current_step, current_feature, current_entry = "cadence.due_boundary", "cadence-due", "./crm cadence due"
    all_due = oracle_due(due_db, far_as_of)
    probe = max(all_due, key=lambda i: (i["due_at"], i["contact"]["id"]))
    probe_due = probe["due_at"]
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", probe_due], db_env=str(due_db)))
    listed = {i["contact"]["id"]: i for i in data["due"]}
    check(probe["contact"]["id"] in listed and listed[probe["contact"]["id"]]["overdue_days"] == 0, f"contact {probe['contact']['id']} not listed with overdue_days 0 at its exact due_at {probe_due}: {data}")
    check(by_contact_id(data["due"]) == by_contact_id(oracle_due(due_db, probe_due)), f"cadence due at {probe_due} mismatch: {data}")
    just_before = fmt_ts(parse_ts(probe_due) - timedelta(seconds=1))
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", just_before], db_env=str(due_db)))
    check(probe["contact"]["id"] not in {i["contact"]["id"] for i in data["due"]}, f"contact {probe['contact']['id']} listed 1s before its due_at: {data}")
    check(by_contact_id(data["due"]) == by_contact_id(oracle_due(due_db, just_before)), f"cadence due at {just_before} mismatch: {data}")
    record_step(current_step, current_feature, current_entry, True, f"contact {probe['contact']['id']} listed at due_at == as_of ({probe_due}, overdue_days 0) and not 1s earlier; whole-day overdue_days matched across the month end")

    current_step, current_feature, current_entry = "cadence.due_after_interaction_note", "cadence-due", "./crm cadence due"
    reset_target = expected_demo[0]
    reset_cid = reset_target["contact"]["id"]
    rc, res = run_crm(current_step, current_feature, ["note", "add", "--contact", str(reset_cid), "--channel", "call", "--body", "Caught up on the pilot.", "--actor", "cadence-agent"], db_env=str(due_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["note"]["channel"] == "call", f"call note add failed: {res}")
    call_note = res["data"]["note"]
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due"], db_env=str(due_db)))
    check(reset_cid not in {i["contact"]["id"] for i in data["due"]}, f"contact {reset_cid} still due right after a call note: {data}")
    check(by_contact_id(data["due"]) == by_contact_id(oracle_due(due_db, data["as_of"])), f"cadence due after call note mismatch: {data}")
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", demo_as_of], db_env=str(due_db)))
    check(data["due"] == expected_demo, f"a note logged after as_of changed the {demo_as_of} result: {data}")
    call_due = fmt_ts(parse_ts(call_note["created_at"]) + timedelta(days=reset_target["tier"]["cadence_days"]))
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", call_due], db_env=str(due_db)))
    item = [i for i in data["due"] if i["contact"]["id"] == reset_cid]
    check(
        len(item) == 1 and item[0]["last_interaction_at"] == call_note["created_at"] and item[0]["due_at"] == call_due
        and item[0]["overdue_days"] == 0 and item[0]["last_note"] == {"id": call_note["id"], "channel": "call", "body": call_note["body"]},
        f"call note did not become the last interaction at {call_due}: {data}",
    )
    record_step(current_step, current_feature, current_entry, True, f"call note {call_note['id']} reset contact {reset_cid}'s clock (due again at {call_due}); the {demo_as_of} result ignored the later note")

    current_step, current_feature, current_entry = "cadence.due_plain_note_does_not_reset", "cadence-due", "./crm cadence due"
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due"], db_env=str(due_db)))
    check(data["due"], f"expected a due contact at the current time: {data}")
    plain_target = next((i for i in data["due"] if i["last_note"] is not None), data["due"][0])
    plain_cid = plain_target["contact"]["id"]
    rc, res = run_crm(current_step, current_feature, ["note", "add", "--contact", str(plain_cid), "--channel", "note", "--body", "Private remark: prefers mornings.", "--actor", "cadence-agent"], db_env=str(due_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["note"]["channel"] == "note", f"plain note add failed: {res}")
    plain_note = res["data"]["note"]
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due"], db_env=str(due_db)))
    item = [i for i in data["due"] if i["contact"]["id"] == plain_cid]
    check(
        len(item) == 1 and item[0]["last_interaction_at"] == plain_target["last_interaction_at"]
        and item[0]["last_note"] == plain_target["last_note"] and item[0]["due_at"] == plain_target["due_at"],
        f"plain note {plain_note['id']} reset contact {plain_cid}'s clock: before={plain_target} after={data}",
    )
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", far_as_of], db_env=str(due_db)))
    check(all(i["last_note"] is None or i["last_note"]["id"] != plain_note["id"] for i in data["due"]), f"plain note reported as last_note: {data}")
    record_step(current_step, current_feature, current_entry, True, f"plain note {plain_note['id']} left contact {plain_cid} due with last_note {plain_target['last_note']}")

    current_step, current_feature, current_entry = "cadence.due_tier_filter", "cadence-due", "./crm cadence due"
    filtered_counts = {}
    for seed_tier in seed.get("tiers", []):
        data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", far_as_of, "--tier", seed_tier["name"]], db_env=str(due_db)))
        check(all(i["tier"]["name"] == seed_tier["name"] for i in data["due"]), f"--tier {seed_tier['name']} listed other tiers: {data}")
        check(by_contact_id(data["due"]) == by_contact_id(oracle_due(due_db, far_as_of, seed_tier["name"])), f"--tier {seed_tier['name']} mismatch: {data}")
        filtered_counts[seed_tier["name"]] = len(data["due"])
    check(sum(filtered_counts.values()) == len(cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", far_as_of, "--limit", "500"], db_env=str(due_db)))["due"]), f"tier filters do not partition the due list: {filtered_counts}")
    check(sum(1 for n in filtered_counts.values() if n) >= 2, f"need due contacts in at least two tiers to prove the filter: {filtered_counts}")
    rc, res = run_crm(current_step, current_feature, ["cadence", "due", "--tier", "nope"], db_env=str(due_db))
    check_error(rc, res, 1, "not_found", "cadence.due", "unknown tier")
    rc, res = run_crm(current_step, current_feature, ["cadence", "due", "--tier", "Key"], db_env=str(due_db))
    check_error(rc, res, 2, "invalid_args", "cadence.due", "invalid tier name")
    record_step(current_step, current_feature, current_entry, True, f"--tier listed only that tier's contacts {filtered_counts}; unknown tier exited 1 not_found, invalid name exited 2 invalid_args")

    current_step, current_feature, current_entry = "cadence.due_untiered_skipped", "cadence-due", "./crm cadence due"
    rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(plain_cid), "--clear", "--actor", "cadence-agent"], db_env=str(due_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["changed"] is True, f"contact tier --clear failed: {res}")
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", far_as_of, "--limit", "500"], db_env=str(due_db)))
    check(plain_cid not in {i["contact"]["id"] for i in data["due"]}, f"cleared contact {plain_cid} still listed: {data}")
    dangling_cid = [i["contact"]["id"] for i in data["due"]][0]
    direct_edit_around_triggers(due_db, [("UPDATE contacts SET tier_id = 999999 WHERE id = ?", (dangling_cid,))])
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", far_as_of, "--limit", "500"], db_env=str(due_db)))
    check(dangling_cid not in {i["contact"]["id"] for i in data["due"]}, f"contact {dangling_cid} with a dangling tier_id listed: {data}")
    check(by_contact_id(data["due"]) == by_contact_id(oracle_due(due_db, far_as_of)), f"cadence due after untiering mismatch: {data}")
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(dangling_cid)], db_env=str(due_db))
    check(rc == 0 and res["data"]["contact"]["tier"] is None, f"dangling tier_id must read as tier null: {res}")
    record_step(current_step, current_feature, current_entry, True, f"cleared contact {plain_cid} and dangling-tier contact {dangling_cid} were skipped")

    current_step, current_feature, current_entry = "notes.list_all", "notes-list", "./crm note list"
    expected_notes = oracle_notes(due_db)
    rc, res = run_crm(current_step, current_feature, ["note", "list", "--limit", "500"], db_env=str(due_db))
    check(rc == 0 and res.get("ok") is True and res.get("command") == "note.list" and res.get("mode") == "demo", f"note list failed: {res}")
    check(res["data"] == {"notes": expected_notes, "truncated": False}, f"note list mismatch: got {res['data']}, expected {expected_notes}")
    check(len(expected_notes) >= 3 and len({n["contact_id"] for n in expected_notes}) >= 2, f"need notes on several contacts: {expected_notes}")
    rc, res = run_crm(current_step, current_feature, ["note", "list"], db_env=str(due_db))
    check(rc == 0 and res["data"]["notes"] == expected_notes[:20], f"default note list mismatch: {res}")
    record_step(current_step, current_feature, current_entry, True, f"note list returned all notes newest first with contact_name: ids {[n['id'] for n in expected_notes]}")

    current_step, current_feature, current_entry = "notes.list_page", "notes-list", "./crm note list"
    paged: List[Dict[str, Any]] = []
    page_cursor: Optional[int] = None
    for _ in range(len(expected_notes) + 1):
        if page_cursor is None:
            rc, res = run_crm(current_step, current_feature, ["note", "list", "--limit", "1"], db_env=str(due_db))
        else:
            rc, res = run_crm(current_step, current_feature, ["note", "list", "--limit", "1", "--before-id", str(page_cursor)], db_env=str(due_db))
        check(rc == 0 and res.get("ok") is True and len(res["data"]["notes"]) <= 1, f"note list page failed: {res}")
        paged.extend(res["data"]["notes"])
        if not res["data"]["truncated"]:
            break
        page_cursor = res["data"]["notes"][0]["id"]
    check(paged == expected_notes, f"paging with --before-id did not walk every note once, newest first: {[n['id'] for n in paged]} vs {[n['id'] for n in expected_notes]}")
    record_step(current_step, current_feature, current_entry, True, f"--limit 1 with --before-id paged ids {[n['id'] for n in paged]}; truncated was false only on the last page")

    current_step, current_feature, current_entry = "notes.list_page_out_of_order", "notes-list", "./crm note list"
    # Clock moved back / imported data: created_at order disagrees with id order. Paging by the
    # last returned id must still see every note exactly once, in id order (newest insert first).
    ooo_db = Path(work_dir) / "notes-out-of-order" / "crm.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(ooo_db))
    check(rc == 0 and res.get("ok") is True, f"out-of-order note list init failed: {res}")
    ooo_cid = read_rows(ooo_db, "SELECT MIN(id) FROM contacts")[0][0]
    check(ooo_cid is not None, "out-of-order fixture needs at least one seed contact")
    for body in ("Imported note A.", "Imported note B.", "Imported note C."):
        rc, res = run_crm(current_step, current_feature, ["note", "add", "--contact", str(ooo_cid), "--channel", "note", "--body", body, "--actor", "notes-agent"], db_env=str(ooo_db))
        check(rc == 0 and res.get("ok") is True, f"note add failed: {res}")
    ooo_conn = sqlite3.connect(str(ooo_db))
    try:
        ooo_ids = [r[0] for r in ooo_conn.execute("SELECT id FROM notes ORDER BY id")]
    finally:
        ooo_conn.close()
    # Interleave old and new timestamps (even ids get late dates, odd ids early ones, each half
    # going back in time) so neither ascending nor descending created_at matches id order.
    ooo_base = parse_ts("2025-01-01T00:00:00Z")
    ooo_edits: List[Tuple[str, Tuple[Any, ...]]] = []
    for pos, nid in enumerate(ooo_ids):
        offset_days = (400 - pos) if pos % 2 == 0 else (200 - pos)
        ooo_edits.append(("UPDATE notes SET created_at = ? WHERE id = ?", (fmt_ts(ooo_base + timedelta(days=offset_days)), nid)))
    direct_edit_around_triggers(ooo_db, ooo_edits)
    ooo_expected = oracle_notes(ooo_db)
    by_time = sorted(ooo_expected, key=lambda n: (n["created_at"], n["id"]), reverse=True)
    check(len(ooo_expected) >= 3 and [n["id"] for n in by_time] != [n["id"] for n in ooo_expected], f"fixture must put created_at and id out of order: {ooo_expected}")
    rc, res = run_crm(current_step, current_feature, ["note", "list", "--limit", "500"], db_env=str(ooo_db))
    check(rc == 0 and res["data"] == {"notes": ooo_expected, "truncated": False}, f"note list with out-of-order timestamps must be id descending: got {[n['id'] for n in res['data'].get('notes', [])] if res.get('ok') else res}, expected {[n['id'] for n in ooo_expected]}")
    ooo_paged: List[Dict[str, Any]] = []
    ooo_cursor: Optional[int] = None
    ooo_pages = 0
    for _ in range(len(ooo_expected) + 1):
        argv = ["note", "list", "--limit", "2"] + (["--before-id", str(ooo_cursor)] if ooo_cursor is not None else [])
        rc, res = run_crm(current_step, current_feature, argv, db_env=str(ooo_db))
        check(rc == 0 and res.get("ok") is True and 1 <= len(res["data"]["notes"]) <= 2, f"note list page failed: {res}")
        ooo_pages += 1
        ooo_paged.extend(res["data"]["notes"])
        if not res["data"]["truncated"]:
            break
        ooo_cursor = res["data"]["notes"][-1]["id"]
    ooo_seen = [n["id"] for n in ooo_paged]
    check(sorted(ooo_seen) == sorted(n["id"] for n in ooo_expected) and len(set(ooo_seen)) == len(ooo_seen), f"paging by the last returned id repeated or skipped notes: {ooo_seen} vs {[n['id'] for n in ooo_expected]}")
    check(ooo_paged == ooo_expected, f"paged notes must equal the id-descending read from SQLite: {ooo_seen}")
    record_step(current_step, current_feature, current_entry, True, f"created_at out of id order; --limit 2 paging by last returned id saw ids {ooo_seen} once each over {ooo_pages} pages")

    current_step, current_feature, current_entry = "notes.list_since", "notes-list", "./crm note list"
    since_note = expected_notes[len(expected_notes) // 2]
    rc, res = run_crm(current_step, current_feature, ["note", "list", "--since", since_note["created_at"], "--limit", "500"], db_env=str(due_db))
    expected_since = [n for n in expected_notes if n["created_at"] >= since_note["created_at"]]
    check(rc == 0 and res["data"] == {"notes": expected_since, "truncated": False}, f"--since {since_note['created_at']} mismatch (inclusive): {res}")
    check(since_note in res["data"]["notes"] and len(expected_since) < len(expected_notes), f"--since must include the note at exactly since and drop older ones: {res}")
    since_date = since_note["created_at"][:10]
    rc, res = run_crm(current_step, current_feature, ["note", "list", "--since", since_date, "--limit", "500"], db_env=str(due_db))
    check(rc == 0 and res["data"]["notes"] == [n for n in expected_notes if n["created_at"] >= since_date + "T00:00:00Z"], f"date-only --since must mean T00:00:00Z: {res}")
    rc, res = run_crm(current_step, current_feature, ["note", "list", "--since", "2025-02-30"], db_env=str(due_db))
    check_error(rc, res, 2, "invalid_args", "note.list", "invalid --since")
    record_step(current_step, current_feature, current_entry, True, f"--since {since_note['created_at']} returned ids {[n['id'] for n in expected_since]} (inclusive); date-only --since used T00:00:00Z")

    current_step, current_feature, current_entry = "cadence.due_order", "cadence-due", "./crm cadence due"
    order_db = Path(work_dir) / "cadence-order" / "crm.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(order_db))
    check(rc == 0 and res.get("ok") is True, f"cadence order init failed: {res}")
    lasts = sorted(oracle_due(order_db, far_as_of), key=lambda i: (i["last_interaction_at"], i["contact"]["id"]))
    early, late = lasts[0], lasts[-1]
    gap_days = (parse_ts(late["last_interaction_at"]) - parse_ts(early["last_interaction_at"])).days
    check(gap_days >= 1, f"need two tiered seed contacts whose last interactions are a day or more apart: {lasts}")
    # Give the earlier contact a longer cadence so both come due less than a day apart: equal overdue_days, different cadence.
    for tier_name, days, cid in (("ord-long", gap_days + 2, early["contact"]["id"]), ("ord-short", 2, late["contact"]["id"])):
        rc, res = run_crm(current_step, current_feature, ["tier", "add", "--name", tier_name, "--cadence-days", str(days), "--actor", "cadence-agent"], db_env=str(order_db))
        check(rc == 0 and res.get("ok") is True, f"tier add {tier_name} failed: {res}")
        rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(cid), "--tier", tier_name, "--actor", "cadence-agent"], db_env=str(order_db))
        check(rc == 0 and res.get("ok") is True, f"contact tier {cid} {tier_name} failed: {res}")
    tie_as_of = fmt_ts(parse_ts(late["last_interaction_at"]) + timedelta(days=2 + 10))
    expected_order = oracle_due(order_db, tie_as_of)
    pos = {i["contact"]["id"]: n for n, i in enumerate(expected_order)}
    tie_items = [i for i in expected_order if i["contact"]["id"] in (early["contact"]["id"], late["contact"]["id"])]
    check(len(tie_items) == 2 and tie_items[0]["overdue_days"] == tie_items[1]["overdue_days"] and pos[late["contact"]["id"]] < pos[early["contact"]["id"]], f"cadence tie not set up: {expected_order}")
    check(len({i["overdue_days"] for i in expected_order}) >= 2, f"need different overdue_days to prove the order: {expected_order}")
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", tie_as_of], db_env=str(order_db)))
    check(data == {"as_of": tie_as_of, "due": expected_order, "truncated": False}, f"cadence due order mismatch at {tie_as_of}: got {[(i['contact']['id'], i['overdue_days'], i['tier']['cadence_days']) for i in data['due']]}, expected {[(i['contact']['id'], i['overdue_days'], i['tier']['cadence_days']) for i in expected_order]}")
    # Two contacts added seconds apart in the same tier tie on overdue_days and cadence: contact id breaks the tie.
    probe_ids = []
    for probe_name in ("Order Probe A", "Order Probe B"):
        rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", probe_name, "--actor", "cadence-agent"], db_env=str(order_db))
        check(rc == 0 and res.get("ok") is True, f"probe contact add failed: {res}")
        probe_ids.append(res["data"]["contact"]["id"])
        last_probe_created = res["data"]["contact"]["created_at"]
        rc, res = run_crm(current_step, current_feature, ["contact", "tier", str(probe_ids[-1]), "--tier", "ord-short", "--actor", "cadence-agent"], db_env=str(order_db))
        check(rc == 0 and res.get("ok") is True, f"probe contact tier failed: {res}")
    id_as_of = fmt_ts(parse_ts(last_probe_created) + timedelta(days=2 + 10, hours=12))
    expected_ids = oracle_due(order_db, id_as_of)
    probe_items = [i for i in expected_ids if i["contact"]["id"] in probe_ids]
    check(len(probe_items) == 2 and probe_items[0]["overdue_days"] == probe_items[1]["overdue_days"], f"id tie not set up: {expected_ids}")
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", id_as_of, "--limit", "500"], db_env=str(order_db)))
    check(data["due"] == expected_ids and data["truncated"] is False, f"cadence due id tie-break mismatch: got {[i['contact']['id'] for i in data['due']]}, expected {[i['contact']['id'] for i in expected_ids]}")
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", id_as_of, "--limit", "1"], db_env=str(order_db)))
    check(data["due"] == expected_ids[:1] and data["truncated"] is True, f"--limit 1 must return the most overdue contact with truncated=true: {data}")
    data = cadence_ok(*run_crm(current_step, current_feature, ["cadence", "due", "--as-of", id_as_of, "--limit", str(len(expected_ids))], db_env=str(order_db)))
    check(data["due"] == expected_ids and data["truncated"] is False, f"--limit equal to the row count must not be truncated: {data}")
    record_step(current_step, current_feature, current_entry, True, f"order by overdue_days desc, cadence_days asc, contact id asc: {[(i['contact']['id'], i['overdue_days'], i['tier']['cadence_days']) for i in expected_order]} and probe id tie {probe_ids}; --limit set truncated")

    # Phase 8: Working tree isolation post-check.
    # Phase 9: schema v5 licence triggers, SQL digests, reconcile, and canonical changes (audit hardening P1).
    # Every direct-client step uses a bare sqlite3.connect (foreign keys off, default settings), never crm.
    p1_root = Path(real_ext_dir) / "p1"
    p1_db = p1_root / "crm.db"
    p1_ts = "2026-12-10T09:00:00Z"
    p1_tables = ("contacts", "notes", "followups", "tiers", "audit_entries")

    def p1_snapshot(db_path: Path) -> Dict[str, List[Tuple[Any, ...]]]:
        sconn = sqlite3.connect(str(db_path))
        try:
            return {t: sconn.execute(f"SELECT * FROM {t} ORDER BY id").fetchall() for t in p1_tables}
        finally:
            sconn.close()

    def p1_licence(c: sqlite3.Connection, action: str, etype: str, eid: Any, changes: Any, changes_text: Optional[str] = None) -> None:
        """Append a correctly chained and hashed audit entry from a direct client (a cooperative writer)."""
        head_id, head_hash = c.execute("SELECT id, hash FROM audit_entries ORDER BY id DESC LIMIT 1").fetchone()
        text = json.dumps(changes) if changes_text is None else changes_text
        c_hash = _va_changes_digest(text)
        row_hash = _va_audit_hash(head_hash, head_id + 1, "direct-client", action, etype, eid, c_hash, p1_ts)
        c.execute(
            "INSERT INTO audit_entries (id, actor, action, entity_type, entity_id, changes, created_at, "
            "changes_hash, prev_hash, hash) VALUES (?, 'direct-client', ?, ?, ?, ?, ?, ?, ?, ?)",
            (head_id + 1, action, etype, eid, text, p1_ts, c_hash, head_hash, row_hash),
        )

    def p1_attempt(db_path: Path, fn: Any) -> str:
        bconn = sqlite3.connect(str(db_path), isolation_level=None)
        try:
            check(bconn.execute("PRAGMA foreign_keys").fetchone()[0] == 0, "bare client must run with foreign keys off")
            bconn.execute("BEGIN IMMEDIATE")
            try:
                fn(bconn)
            except sqlite3.Error as exc:
                bconn.execute("ROLLBACK")
                return str(exc) or "refused"
            bconn.execute("COMMIT")
            return ""
        finally:
            bconn.close()

    def p1_refused(db_path: Path, label: str, fn: Any, expect_msg: Optional[str] = None) -> None:
        before = p1_snapshot(db_path)
        err = p1_attempt(db_path, fn)
        check(err != "", f"{label}: direct write was not refused")
        if expect_msg is not None:
            check(expect_msg in err, f"{label}: expected {expect_msg!r}, got {err!r}")
        check(p1_snapshot(db_path) == before, f"{label}: a refused write changed the tables")

    def p1_allowed(db_path: Path, label: str, fn: Any) -> None:
        err = p1_attempt(db_path, fn)
        check(err == "", f"{label}: licensed direct write was refused: {err}")

    def p1_next(c: sqlite3.Connection, table: str) -> int:
        return c.execute(f"SELECT COALESCE(MAX(id), 0) + 1 FROM {table}").fetchone()[0]

    def p1_contact_changes(cid: Any, name: str) -> Dict[str, Any]:
        return {"id": cid, "kind": "person", "name": name, "email": None, "created_at": p1_ts, "tier": None}

    def p1_copy(name: str) -> Path:
        dst = p1_root / name
        shutil.copy2(p1_db, dst)
        return dst

    def p1_reconcile_err(rc_val: int, payload: Dict[str, Any], label: str) -> List[Dict[str, Any]]:
        det = _check_audit_broken(rc_val, payload, "reconcile_mismatch", label)
        check(isinstance(det.get("problems"), list) and det.get("problem_count") == len(det["problems"]), f"{label}: bad problems: {det}")
        return det["problems"]

    current_step, current_feature, current_entry = "audit.direct_insert_refused", "audit-licence-triggers", "sqlite3"
    for argv in (
        ["init", "--mode", "real"],
        ["tier", "add", "--name", "key", "--cadence-days", "3"],
        ["tier", "add", "--name", "weekly", "--cadence-days", "7"],
        ["contact", "add", "--kind", "person", "--name", "Ada P1", "--email", "ada@example.com"],
        ["contact", "add", "--kind", "organization", "--name", "Org P1"],
        ["contact", "tier", "1", "--tier", "key"],
        ["note", "add", "--contact", "1", "--channel", "call", "--body", "P1 call note"],
        ["followup", "add", "--contact", "1", "--summary", "P1 follow-up", "--due", "2026-12-11"],
    ):
        rc, res = run_crm(current_step, current_feature, argv, db_env=str(p1_db), actor_env="p1-agent")
        check(rc == 0 and res.get("ok") is True, f"p1 setup {argv} failed: {res}")
    for table, sql, params in (
        ("contacts", "INSERT INTO contacts (id, kind, name, created_at) VALUES (3, 'person', 'Ghost', ?)", (p1_ts,)),
        ("notes", "INSERT INTO notes (id, contact_id, channel, body, created_at) VALUES (2, 1, 'note', 'ghost', ?)", (p1_ts,)),
        ("followups", "INSERT INTO followups (id, contact_id, summary, due_at, status, created_at) VALUES (2, 1, 'g', ?, 'open', ?)", (p1_ts, p1_ts)),
        ("tiers", "INSERT INTO tiers (id, name, cadence_days) VALUES (3, 'ghost', 5)", ()),
    ):
        p1_refused(p1_db, f"unaudited insert into {table}", lambda c, s=sql, p=params: c.execute(s, p), f"{table} insert requires its audit entry")

    def _p1_coop_insert(c: sqlite3.Connection) -> None:
        cid = p1_next(c, "contacts")
        p1_licence(c, "contact.add", "contact", cid, p1_contact_changes(cid, "Cooperative P1"))
        c.execute("INSERT INTO contacts (id, kind, name, email, created_at) VALUES (?, 'person', 'Cooperative P1', NULL, ?)", (cid, p1_ts))

    p1_allowed(p1_db, "licensed cooperative insert", _p1_coop_insert)
    record_step(current_step, current_feature, current_entry, True, "bare FK-off client: unaudited inserts into contacts, notes, followups, tiers refused with tables unchanged; an audit-first licensed insert committed")

    current_step, current_feature, current_entry = "audit.direct_update_refused", "audit-licence-triggers", "sqlite3"
    for label, sql, msg in (
        ("contact name", "UPDATE contacts SET name = 'Evil' WHERE id = 1", "contacts update requires its audit entry"),
        ("contact tier", "UPDATE contacts SET tier_id = 2 WHERE id = 1", "contacts update requires its audit entry"),
        ("note body", "UPDATE notes SET body = 'Evil' WHERE id = 1", "notes are append-only"),
        ("followup close", "UPDATE followups SET status = 'closed', closed_at = '2026-12-10T10:00:00Z' WHERE id = 1", "followups update requires its audit entry"),
        ("followup summary", "UPDATE followups SET summary = 'Evil' WHERE id = 1", "followups update requires its audit entry"),
        ("tier cadence", "UPDATE tiers SET cadence_days = 1 WHERE id = 1", "tiers update requires its audit entry"),
    ):
        p1_refused(p1_db, f"unaudited update of {label}", lambda c, s=sql: c.execute(s), msg)

    def _p1_note_update_with_licence(c: sqlite3.Connection) -> None:
        p1_licence(c, "note.add", "note", 1, {"id": 1, "contact_id": 1, "channel": "call", "body": "Evil", "created_at": p1_ts})
        c.execute("UPDATE notes SET body = 'Evil' WHERE id = 1")

    p1_refused(p1_db, "note update even with a note.add entry", _p1_note_update_with_licence, "notes are append-only")
    record_step(current_step, current_feature, current_entry, True, "bare client: unaudited updates of contact name and tier, note body, followup close and summary, and tier cadence refused; notes UPDATE refused even with an audit entry")

    current_step, current_feature, current_entry = "audit.direct_delete_refused", "audit-licence-triggers", "sqlite3"
    for table, msg in (
        ("notes", "notes are append-only"),
        ("followups", "followups rows are never deleted"),
        ("contacts", "contacts rows are never deleted"),
        ("tiers", "tiers rows are never deleted"),
    ):
        p1_refused(p1_db, f"DELETE FROM {table}", lambda c, t=table: c.execute(f"DELETE FROM {t}"), msg)
    record_step(current_step, current_feature, current_entry, True, "bare client: DELETE on notes, followups, contacts, and tiers refused with tables unchanged")

    current_step, current_feature, current_entry = "audit.licence_mismatch_refused", "audit-licence-triggers", "sqlite3"

    def _p1_wrong_body(c: sqlite3.Connection) -> None:
        nid = p1_next(c, "notes")
        p1_licence(c, "note.add", "note", nid, {"id": nid, "contact_id": 1, "channel": "call", "body": "audited", "created_at": p1_ts})
        c.execute("INSERT INTO notes (id, contact_id, channel, body, created_at) VALUES (?, 1, 'call', 'other', ?)", (nid, p1_ts))

    def _p1_text_id(c: sqlite3.Connection) -> None:
        cid = p1_next(c, "contacts")
        p1_licence(c, "contact.add", "contact", cid, p1_contact_changes(str(cid), "Text Id"))
        c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Text Id', ?)", (cid, p1_ts))

    def _p1_dupkey(c: sqlite3.Connection) -> None:
        cid = p1_next(c, "contacts")
        text = (
            f'{{"id": {cid}, "kind": "person", "name": "A", "name": "B", "email": null, '
            f'"created_at": "{p1_ts}", "tier": null}}'
        )
        p1_licence(c, "contact.add", "contact", cid, None, changes_text=text)
        c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'A', ?)", (cid, p1_ts))

    def _p1_nested_extra_key(c: sqlite3.Connection) -> None:
        p1_licence(c, "contact.tier", "contact", 2, {"tier": {"from": None, "to": "key", "note": "x"}})
        c.execute("UPDATE contacts SET tier_id = 1 WHERE id = 2")

    def _p1_missing_contact(c: sqlite3.Connection) -> None:
        nid = p1_next(c, "notes")
        p1_licence(c, "note.add", "note", nid, {"id": nid, "contact_id": 77, "channel": "note", "body": "x", "created_at": p1_ts})
        c.execute("INSERT INTO notes (id, contact_id, channel, body, created_at) VALUES (?, 77, 'note', 'x', ?)", (nid, p1_ts))

    def _p1_dangling_tier(c: sqlite3.Connection) -> None:
        p1_licence(c, "contact.tier", "contact", 2, {"tier": {"from": None, "to": None}})
        c.execute("UPDATE contacts SET tier_id = 999 WHERE id = 2")

    def _p1_two_rows(c: sqlite3.Connection) -> None:
        p1_licence(c, "contact.tier", "contact", 2, {"tier": {"from": None, "to": "weekly"}})
        c.execute("UPDATE contacts SET tier_id = 2 WHERE id IN (2, 3)")

    for label, fn in (
        ("field value differs from the licence", _p1_wrong_body),
        ("text id in the licence for an integer id", _p1_text_id),
        ("duplicate-key licence (7 keys, not 6)", _p1_dupkey),
        ("extra nested key in a contact.tier licence", _p1_nested_extra_key),
        ("note for a nonexistent contact", _p1_missing_contact),
        ("tier_id 999 with a to:null licence", _p1_dangling_tier),
        ("one contact.tier licence for two rows", _p1_two_rows),
    ):
        p1_refused(p1_db, label, fn)
    record_step(current_step, current_feature, current_entry, True, "licences that differ in a field, in JSON type, in key count (top level and nested), that name a missing contact or tier, or cover two rows were refused")

    current_step, current_feature, current_entry = "audit.licence_replay_refused", "audit-licence-triggers", "sqlite3"
    for days in ("4", "5"):
        rc, res = run_crm(current_step, current_feature, ["tier", "set", "--name", "key", "--cadence-days", days], db_env=str(p1_db), actor_env="p1-agent")
        check(rc == 0 and res.get("ok") is True, f"p1 tier set {days} failed: {res}")

    def _p1_replay_tier_set(c: sqlite3.Connection) -> None:  # an earlier licence (3 -> 4) re-appended while key holds 5
        p1_licence(c, "tier.set", "tier", 1, {"cadence_days": {"from": 3, "to": 4}})
        c.execute("UPDATE tiers SET cadence_days = 4 WHERE id = 1")

    p1_refused(p1_db, "replayed tier.set licence with a stale from", _p1_replay_tier_set, "tiers update requires its audit entry")

    def _p1_reuse_insert_licence(c: sqlite3.Connection) -> None:  # the newest licence was already used by a CLI write
        cid = p1_next(c, "contacts")
        c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Reuse', ?)", (cid, p1_ts))

    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Reuse"], db_env=str(p1_db), actor_env="p1-agent")
    check(rc == 0 and res.get("ok") is True, f"p1 contact add failed: {res}")
    p1_refused(p1_db, "second insert under an already-used contact.add licence", _p1_reuse_insert_licence)
    record_step(current_step, current_feature, current_entry, True, "a replayed tier.set licence whose from no longer matches and a reused contact.add licence were refused")

    current_step, current_feature, current_entry = "audit.dense_id_required", "audit-licence-triggers", "sqlite3"

    def _p1_omit_id_loop(c: sqlite3.Connection) -> None:
        p1_licence(c, "contact.add", "contact", -1, p1_contact_changes(-1, "Loop"))
        for _ in range(3):
            c.execute("INSERT INTO contacts (kind, name, created_at) VALUES ('person', 'Loop', ?)", (p1_ts,))

    def _p1_omit_id_next(c: sqlite3.Connection) -> None:
        cid = p1_next(c, "contacts")
        p1_licence(c, "contact.add", "contact", cid, p1_contact_changes(cid, "Omit"))
        c.execute("INSERT INTO contacts (kind, name, created_at) VALUES ('person', 'Omit', ?)", (p1_ts,))

    def _p1_gap_id(c: sqlite3.Connection) -> None:
        cid = p1_next(c, "contacts") + 5
        p1_licence(c, "contact.add", "contact", cid, p1_contact_changes(cid, "Gap"))
        c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Gap', ?)", (cid, p1_ts))

    def _p1_huge_id(c: sqlite3.Connection) -> None:
        huge = (1 << 63) - 1
        p1_licence(c, "contact.add", "contact", huge, p1_contact_changes(huge, "Huge"))
        c.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Huge', ?)", (huge, p1_ts))

    for label, fn in (
        ("one id -1 licence for three id-less inserts", _p1_omit_id_loop),
        ("id-less insert under a next-id licence", _p1_omit_id_next),
        ("licensed id gap max+6", _p1_gap_id),
        ("licensed id 2^63-1", _p1_huge_id),
    ):
        p1_refused(p1_db, label, fn, "contacts insert requires its audit entry")
    record_step(current_step, current_feature, current_entry, True, "inserts that omit id, skip ids, or use 2^63-1 were refused even with a matching licence")

    current_step, current_feature, current_entry = "audit.licence_replace_refused", "audit-licence-triggers", "sqlite3"

    def _p1_replace_tier_name(c: sqlite3.Connection) -> None:
        tid = p1_next(c, "tiers")
        p1_licence(c, "tier.add", "tier", tid, {"id": tid, "name": "key", "cadence_days": 9})
        c.execute("INSERT OR REPLACE INTO tiers (id, name, cadence_days) VALUES (?, 'key', 9)", (tid,))

    def _p1_replace_contact_pk(c: sqlite3.Connection) -> None:
        p1_licence(c, "contact.add", "contact", 1, p1_contact_changes(1, "Evil"))
        c.execute("INSERT OR REPLACE INTO contacts (id, kind, name, created_at) VALUES (1, 'person', 'Evil', ?)", (p1_ts,))

    def _p1_update_or_replace(c: sqlite3.Connection) -> None:
        c.execute("UPDATE OR REPLACE contacts SET id = 2 WHERE id = 1")

    def _p1_upsert(c: sqlite3.Connection) -> None:
        cid = p1_next(c, "contacts")
        p1_licence(c, "contact.add", "contact", cid, p1_contact_changes(cid, "Upsert"))
        c.execute(
            "INSERT INTO contacts (id, kind, name, created_at) VALUES (1, 'person', 'Upsert', ?) "
            "ON CONFLICT(id) DO UPDATE SET name = 'Upsert'",
            (p1_ts,),
        )

    for label, fn in (
        ("INSERT OR REPLACE on UNIQUE tiers.name", _p1_replace_tier_name),
        ("INSERT OR REPLACE on contacts.id", _p1_replace_contact_pk),
        ("UPDATE OR REPLACE contacts.id", _p1_update_or_replace),
        ("ON CONFLICT DO UPDATE upsert", _p1_upsert),
    ):
        p1_refused(p1_db, label, fn)
    record_step(current_step, current_feature, current_entry, True, "INSERT OR REPLACE on tiers.name (UNIQUE) and contacts.id (PK), UPDATE OR REPLACE, and an upsert were refused with all rows kept")

    current_step, current_feature, current_entry = "audit.trigger_sql_damaged", "audit-licence-triggers", "./crm status"
    for dmg_idx, (label, statements) in enumerate((
        (
            "neutered same-name trigger",
            [
                "DROP TRIGGER notes_no_update",
                "CREATE TRIGGER notes_no_update BEFORE UPDATE ON notes WHEN 0 BEGIN SELECT RAISE(ABORT, 'notes are append-only'); END",
            ],
        ),
        (
            "audit_head view ordered ascending",
            [
                "DROP VIEW audit_head",
                "CREATE VIEW audit_head AS SELECT id, action, entity_type, entity_id, changes FROM audit_entries ORDER BY id ASC LIMIT 1",
            ],
        ),
        ("rebuilt notes table without its channel CHECK", None),
    )):
        dmg_db = p1_copy(f"damaged-{dmg_idx}.db")
        dconn = sqlite3.connect(str(dmg_db), isolation_level=None)
        try:
            if statements is None:
                note_triggers = [r[0] for r in dconn.execute("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'notes'")]
                statements = [
                    "CREATE TABLE notes_new (id INTEGER PRIMARY KEY, contact_id INTEGER NOT NULL REFERENCES contacts(id), "
                    "channel TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)",
                    "INSERT INTO notes_new SELECT * FROM notes",
                    "DROP TABLE notes",
                    "ALTER TABLE notes_new RENAME TO notes",
                    *note_triggers,
                ]
            dconn.execute("BEGIN IMMEDIATE")
            for stmt in statements:
                dconn.execute(stmt)
            dconn.execute("COMMIT")
        finally:
            dconn.close()
        rc, st_dmg = run_crm(current_step, current_feature, ["status"], db_env=str(dmg_db))
        check(rc == 0 and st_dmg.get("ok") is True and st_dmg["data"]["kind"] == "damaged", f"{label}: expected kind damaged, got {st_dmg}")
        rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(dmg_db))
        check_error(rc, res, 1, "db_error", "verify-audit", f"{label}: verify-audit")
    record_step(current_step, current_feature, current_entry, True, "a neutered same-name trigger, a changed audit_head view, and a rebuilt notes table with the same columns but no CHECK each made the DB damaged (status) and verify-audit db_error")

    current_step, current_feature, current_entry = "audit.audited_write_one_row", "audit-licence-triggers", "crm module"
    import importlib.machinery
    import importlib.util
    aw_loader = importlib.machinery.SourceFileLoader("crm_under_test", os.path.join(work_dir, "crm"))
    aw_spec = importlib.util.spec_from_loader("crm_under_test", aw_loader)
    check(aw_spec is not None, "could not load crm as a module")
    crm_mod = importlib.util.module_from_spec(aw_spec)
    sys.modules["crm_under_test"] = crm_mod  # dataclasses resolve annotations through sys.modules
    aw_loader.exec_module(crm_mod)
    aw_db = p1_copy("audited-write.db")
    aw_conn = crm_mod.connect_sqlite(str(aw_db))
    try:
        aw_conn.execute("BEGIN IMMEDIATE")
        aw_err: Optional[str] = None
        try:
            crm_mod.audited_write(
                aw_conn, "p1-agent",
                crm_mod.AuditDraft("tier.set", "tier", 99, {"cadence_days": {"from": 1, "to": 2}}, p1_ts),
                crm_mod.DataStatement("UPDATE tiers SET cadence_days = 2 WHERE id = 99", ()),
            )
        except crm_mod.CrmError as exc:
            aw_err = exc.code
        aw_conn.execute("ROLLBACK")
    finally:
        aw_conn.close()
    check(aw_err == "db_error", f"audited_write must fail when its statement changes 0 rows, got {aw_err!r}")
    check(p1_snapshot(aw_db) == p1_snapshot(p1_db), "a failed audited_write left changes behind")
    record_step(current_step, current_feature, current_entry, True, "audited_write raised db_error when its data statement changed 0 rows and the transaction rolled back")

    current_step, current_feature, current_entry = "audit.reconcile_clean", "audit-reconcile", "./crm verify-audit"
    p1_counts = {t: len(rows) for t, rows in p1_snapshot(p1_db).items()}
    p1_rows = sum(p1_counts[t] for t in ("contacts", "notes", "followups", "tiers"))
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(p1_db))
    check(rc == 0 and res.get("ok") is True and res.get("mode") == "real", f"real verify-audit failed: {res}")
    check(
        res["data"]["reconcile"] == {"status": "ok", "checked": p1_rows, "unverifiable": 0, "problems": []},
        f"expected reconcile ok over {p1_rows} rows: {res['data']}",
    )
    p1_anchor = p1_root / "p1.anchor"
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(p1_anchor), "--anchor-new"], db_env=str(p1_db))
    check(rc == 0 and res["data"]["reconcile"]["status"] == "ok" and p1_anchor.exists(), f"anchored real verify-audit failed: {res}")
    tomb_db = p1_copy("tombstone.db")
    _tamper_audit_db(
        tomb_db, ("audit_entries_no_update",),
        lambda c: c.execute(
            "UPDATE audit_entries SET changes = '{\"redacted\":true}' WHERE id = "
            "(SELECT MIN(id) FROM audit_entries WHERE action = 'contact.add')"
        ),
    )
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(tomb_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["redacted"] == 1, f"tombstoned real verify-audit failed: {res}")
    check(
        res["data"]["reconcile"] == {"status": "ok", "checked": p1_rows - 1, "unverifiable": 1, "problems": []},
        f"a tombstoned contact.add must count as unverifiable, not as a match: {res['data']}",
    )
    record_step(current_step, current_feature, current_entry, True, f"real verify-audit reconciled {p1_rows} rows (CLI and cooperative audited writes) with no problems, with and without an anchor file; a tombstoned entry counted as unverifiable")

    current_step, current_feature, current_entry = "audit.reconcile_unaudited", "audit-reconcile", "./crm verify-audit"
    un_db = p1_copy("unaudited.db")
    ghost_id = p1_counts["contacts"] + 1
    direct_edit_around_triggers(un_db, [("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Ghost', ?)", (ghost_id, p1_ts))])
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(un_db))
    problems = p1_reconcile_err(rc, res, "reconcile_unaudited")
    check(problems == [{"table": "contacts", "id": ghost_id, "kind": "unaudited_row"}], f"unexpected problems: {problems}")
    un_anchor = p1_root / "unaudited.anchor"
    shutil.copy2(p1_anchor, un_anchor)
    un_anchor_bytes = un_anchor.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(un_anchor)], db_env=str(un_db))
    p1_reconcile_err(rc, res, "reconcile_unaudited anchored")
    check(un_anchor.read_bytes() == un_anchor_bytes, "a reconcile mismatch must not append an anchor line")
    record_step(current_step, current_feature, current_entry, True, f"a row inserted with triggers dropped and recreated failed verify-audit with reconcile_mismatch (contacts {ghost_id} unaudited_row) and appended no anchor line")

    current_step, current_feature, current_entry = "audit.reconcile_modified", "audit-reconcile", "./crm verify-audit"
    mod_db = p1_copy("modified.db")
    direct_edit_around_triggers(mod_db, [
        ("UPDATE notes SET body = 'rewritten' WHERE id = 1", ()),
        ("UPDATE contacts SET created_at = CAST(created_at AS BLOB) WHERE id = 2", ()),
    ])
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(mod_db))
    problems = p1_reconcile_err(rc, res, "reconcile_modified")
    check(
        problems == [
            {"table": "contacts", "id": 2, "kind": "fields_differ"},
            {"table": "notes", "id": 1, "kind": "fields_differ"},
        ],
        f"unexpected problems: {problems}",
    )
    record_step(current_step, current_feature, current_entry, True, "an edited note body and a same-text BLOB created_at failed verify-audit with reconcile_mismatch fields_differ")

    current_step, current_feature, current_entry = "audit.trigger_off_gap", "audit-reconcile", "sqlite3"
    gap_db = p1_copy("trigger-off.db")
    gap_cli = shutil.which("sqlite3")
    gap_how: Optional[str] = None
    if gap_cli is not None:
        transcript_lines.append(f"$ {gap_cli} {gap_db} 'UPDATE notes ...'  # plain client, triggers on")
        plain = subprocess.run([gap_cli, str(gap_db), "UPDATE notes SET body = 'silently changed' WHERE id = 1;"], capture_output=True, text=True, timeout=30)
        check(plain.returncode != 0 and "notes are append-only" in plain.stderr, f"plain sqlite3 update was not refused: {plain}")
        gap_argv = [gap_cli, str(gap_db), ".dbconfig enable_trigger off", "UPDATE notes SET body = 'silently changed' WHERE id = 1;", "DELETE FROM followups;"]
        transcript_lines.append("$ " + shlex.join(gap_argv))
        gap = subprocess.run(gap_argv, capture_output=True, text=True, timeout=30)
        transcript_lines.append(f"exit_code={gap.returncode}")
        check(gap.returncode == 0, f"sqlite3 with enable_trigger off failed: {gap}")
        gap_how = f"{gap_cli} .dbconfig enable_trigger off"
    elif hasattr(sqlite3.Connection, "setconfig"):
        gconn = sqlite3.connect(str(gap_db), isolation_level=None)
        try:
            gconn.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_TRIGGER, False)  # type: ignore[attr-defined]
            gconn.execute("UPDATE notes SET body = 'silently changed' WHERE id = 1")
            gconn.execute("DELETE FROM followups")
        finally:
            gconn.close()
        gap_how = "Python Connection.setconfig(SQLITE_DBCONFIG_ENABLE_TRIGGER, False)"
    if gap_how is None:
        record_step(current_step, current_feature, current_entry, True, "no sqlite3 CLI and no Connection.setconfig on this host", skipped=True)
    else:
        rc, st_gap = run_crm(current_step, current_feature, ["status"], db_env=str(gap_db))
        check(rc == 0 and st_gap["data"]["kind"] == "current", f"the trigger-off edit must leave the schema current: {st_gap}")
        rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(gap_db))
        problems = p1_reconcile_err(rc, res, "trigger_off_gap")
        check(
            problems == [
                {"table": "notes", "id": 1, "kind": "fields_differ"},
                {"table": "followups", "id": 1, "kind": "audited_but_missing"},
            ],
            f"unexpected problems: {problems}",
        )
        record_step(current_step, current_feature, current_entry, True, f"triggers switched off per connection ({gap_how}) let a note edit and a followups DELETE through with the schema still current; verify-audit failed with reconcile_mismatch")

    current_step, current_feature, current_entry = "audit.reconcile_demo_skipped", "audit-reconcile", "./crm verify-audit"
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(va_base_db))
    check(rc == 0 and res.get("ok") is True and res.get("mode") == "demo", f"demo verify-audit failed: {res}")
    check(
        res["data"]["reconcile"] == {"status": "skipped", "checked": 0, "unverifiable": 0, "problems": []},
        f"demo DBs (seed rows without audit entries) must report reconcile skipped: {res['data']}",
    )
    record_step(current_step, current_feature, current_entry, True, "demo verify-audit with seed rows and CLI writes reported reconcile status skipped")

    current_step, current_feature, current_entry = "audit.older_db_readonly", "audit-older-readonly", "./crm backup"
    # A schema v4 real file (hand-written v4 DDL) with one hashed audit entry: read commands open it
    # read-only (backup, verify-audit with anchor append, contact list); writes are refused naming crm migrate.
    older_dir = Path(real_ext_dir) / "older_v4_real"
    (older_dir / "out").mkdir(parents=True)
    older_db = older_dir / "crm.db"
    older_id = "11111111111111111111111111111111"
    older_ts = "2026-01-01T00:00:00Z"
    older_changes = json.dumps({
        "id": 1, "kind": "person", "name": "Real Contact", "email": "real@example.com", "created_at": older_ts, "tier": None,
    })
    older_chash = _va_changes_digest(older_changes)
    older_head = _va_audit_hash(real_genesis, 1, "triage-agent", "contact.add", "contact", 1, older_chash, older_ts)
    oconn = sqlite3.connect(str(older_db))
    try:
        oconn.executescript(hand_v4_real_sql)
        oconn.execute(
            "INSERT INTO audit_entries (id, actor, action, entity_type, entity_id, changes, created_at, "
            "changes_hash, prev_hash, hash) VALUES (1, 'triage-agent', 'contact.add', 'contact', 1, ?, ?, ?, ?, ?)",
            (older_changes, older_ts, older_chash, real_genesis, older_head),
        )
        oconn.commit()
    finally:
        oconn.close()
    older_bytes = older_db.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["status"], db_env=str(older_db))
    check(
        rc == 0 and (res["data"]["kind"], res["data"]["mode"], res["data"]["schema_version"]) == ("older", "real", 4),
        f"hand-built v4 real file must classify as older real v4: {res}",
    )
    older_out = older_dir / "out" / "backup.db"
    rc, res = run_crm(current_step, current_feature, ["backup", "--out", str(older_out)], db_env=str(older_db))
    check(rc == 0 and res.get("ok") is True and res.get("mode") == "real", f"backup of an older v4 real DB failed: {res}")
    bdata = res["data"]
    check(
        (bdata["db_id"], bdata["contacts"], bdata["audit_entries"], bdata["head_hash"], bdata["chain_ok"])
        == (older_id, 1, 1, older_head, True),
        f"older backup reported wrong data: {bdata}",
    )
    rc, res = run_crm(current_step, current_feature, ["status"], db_env=str(older_out))
    check(
        rc == 0 and (res["data"]["kind"], res["data"]["schema_version"], res["data"]["db_id"]) == ("older", 4, older_id),
        f"backup of a v4 file must be the same v4 database: {res}",
    )
    older_anchor = older_dir / "out" / "anchor.txt"
    rc, res = run_crm(
        current_step, current_feature, ["verify-audit", "--anchor-file", str(older_anchor), "--anchor-new"], db_env=str(older_db),
    )
    check(rc == 0 and res.get("ok") is True, f"verify-audit on an older v4 real DB failed: {res}")
    check(
        (res["data"]["entries"], res["data"]["head_hash"], res["data"]["bad_count"]) == (1, older_head, 0),
        f"older verify-audit reported a wrong chain: {res['data']}",
    )
    check(
        res["data"]["reconcile"] == {"status": "skipped", "reason": "schema_older", "checked": 0, "unverifiable": 0, "problems": []},
        f"older real DBs must report reconcile skipped with reason schema_older: {res['data']}",
    )
    check(
        older_anchor.read_text(encoding="utf-8") == f"{older_id}:1:{older_head}:0:0\n",
        f"older verify-audit did not anchor the head: {older_anchor.read_text(encoding='utf-8')!r}",
    )
    rc, res = run_crm(current_step, current_feature, ["contact", "list"], db_env=str(older_db))
    check(
        rc == 0 and [c["name"] for c in res["data"]["contacts"]] == ["Real Contact"],
        f"contact list on an older v4 real DB failed: {res}",
    )
    rc, res = run_crm(
        current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Blocked", "--actor", "triage-agent"],
        db_env=str(older_db),
    )
    check_error(rc, res, 1, "db_error", "contact.add", "contact add on an older v4 real DB")
    check("crm migrate" in res["error"]["message"], f"older write refusal must name crm migrate: {res}")
    check(older_db.read_bytes() == older_bytes, "older v4 real DB bytes changed during read-only commands")
    record_step(current_step, current_feature, current_entry, True, "hand-built v4 real DB: backup kept v4 with the same head, verify-audit checked the chain, anchored the head, and skipped reconcile (schema_older), contact list read it, contact add was refused naming crm migrate; bytes unchanged")

    current_step, current_feature, current_entry = "audit.noncanonical_changes", "audit-verify-chain", "./crm verify-audit"
    for label, text in (
        ("compact separators", '{"contacts":4}'),
        ("duplicate key", '{"contacts": 4, "contacts": 4}'),
    ):
        nc_db = Path(work_dir) / f"noncanonical-{len(text)}.db"
        shutil.copy2(va_base_db, nc_db)
        nc_entries = p1_snapshot(nc_db)["audit_entries"]
        nc_err = p1_attempt(nc_db, lambda c, t=text: p1_licence(c, "reset", "database", None, None, changes_text=t))
        check(nc_err == "", f"{label}: appending a hashed entry failed: {nc_err}")
        rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(nc_db))
        det = _check_audit_broken(rc, res, "noncanonical_changes", f"noncanonical {label}")
        check(det["first_bad_id"] == len(nc_entries) + 1 and det["bad_count"] == 1, f"{label}: unexpected details {det}")
    record_step(current_step, current_feature, current_entry, True, "correctly hashed entries whose changes are not canonical json.dumps (compact separators, duplicate key) failed verify-audit with noncanonical_changes")

    # Phase 10: crm migrate (audit hardening P2). The v3/v4 files are tests/fixtures/*.db, built by the
    # released crm of each schema version (tests/make_fixtures.py); every step works on a /tmp copy.
    mig_root = Path(real_ext_dir) / "migrate"
    mig_out = mig_root / "out"
    mig_out.mkdir(parents=True)
    mig_counter = [0]
    mig_tables = ("contacts", "notes", "followups", "tiers")

    def mig_copy(fixture: str) -> Path:
        src = Path(fixtures_dir) / f"{fixture}.db"
        check(src.is_file(), f"missing migrate fixture {src} (run tests/make_fixtures.py)")
        mig_counter[0] += 1
        dst_dir = mig_root / f"{fixture}-{mig_counter[0]}"
        dst_dir.mkdir()
        dst = dst_dir / "crm.db"
        shutil.copyfile(src, dst)
        os.chmod(dst, 0o600)
        return dst

    def mig_backup_path(label: str) -> Path:
        mig_counter[0] += 1
        return mig_out / f"{label}-{mig_counter[0]}.db"

    def mig_audit_rows(db_path: Path) -> List[Tuple[Any, ...]]:
        rconn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        rconn.text_factory = bytes
        try:
            cols = ["id", "actor", "action", "entity_type", "entity_id", "changes", "created_at", "changes_hash", "prev_hash", "hash"]
            return rconn.execute(f"SELECT {', '.join(cols + [f'typeof({c})' for c in cols])} FROM audit_entries ORDER BY id").fetchall()
        finally:
            rconn.close()

    def mig_data_rows(db_path: Path) -> Dict[str, List[Tuple[Any, ...]]]:
        rconn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            present = {r[0] for r in rconn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            out: Dict[str, List[Tuple[Any, ...]]] = {}
            for table in mig_tables:
                if table not in present:
                    out[table] = []
                    continue
                cols = [r[1] for r in rconn.execute(f"PRAGMA table_info({table})") if r[1] != "tier_id"]
                out[table] = rconn.execute(f"SELECT {', '.join(cols)} FROM {table} ORDER BY id").fetchall()
            return out
        finally:
            rconn.close()

    def mig_schema(db_path: Path) -> Dict[Tuple[str, str], str]:
        rconn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            return {(r[0], r[1]): r[2] for r in rconn.execute("SELECT type, name, sql FROM sqlite_master WHERE substr(name,1,7) <> 'sqlite_'")}
        finally:
            rconn.close()

    def mig_normalize(sql: str) -> str:
        collapsed = re.sub(r"\s+", " ", re.sub(r'"(\w+)"', r"\1", sql))
        return re.sub(r" ?([(),]) ?", r"\1", collapsed).strip()

    def mig_sha(db_path: Path) -> str:
        return hashlib.sha256(db_path.read_bytes()).hexdigest()

    def mig_tamper(db_path: Path, sql: str, drop: Tuple[str, ...]) -> None:
        tconn = sqlite3.connect(str(db_path), isolation_level=None)
        try:
            tconn.execute("BEGIN IMMEDIATE")
            saved = [tconn.execute("SELECT sql FROM sqlite_master WHERE name = ?", (n,)).fetchone()[0] for n in drop]
            for n in drop:
                tconn.execute(f"DROP TRIGGER {n}")
            tconn.execute(sql)
            for s in saved:
                tconn.execute(s)
            tconn.execute("COMMIT")
        finally:
            tconn.close()

    def mig_refused(rc_val: int, payload: Dict[str, Any], code: str, label: str, db_path: Path, sha_before: str, backup: Optional[Path]) -> Dict[str, Any]:
        check_error(rc_val, payload, 2 if code in ("invalid_args", "missing_actor") else 1, code, "migrate", label)
        check(mig_sha(db_path) == sha_before, f"{label}: a refused migrate changed the database file")
        if backup is not None:
            check(not backup.exists(), f"{label}: a refused migrate left a backup file at {backup}")
        return payload["error"].get("details") or {}

    def mig_status(db_path: Path, label: str) -> Dict[str, Any]:
        rc_s, st_s = run_crm(current_step, current_feature, ["status"], db_env=str(db_path))
        check(rc_s == 0 and st_s.get("ok") is True, f"{label}: status failed: {st_s}")
        return st_s["data"]

    def mig_ok(db_path: Path, fixture: str, backup: Path, label: str) -> Dict[str, Any]:
        """Migrate a fixture copy and check the envelope, the result, and the backup."""
        version = int(fixture[1])
        mode = fixture.split("-")[1]
        st0 = mig_status(db_path, label)
        check((st0["kind"], st0["schema_version"], st0["mode"]) == ("older", version, mode), f"{label}: fixture is not an older v{version} {mode} file: {st0}")
        rows_before = mig_audit_rows(db_path)
        data_before = mig_data_rows(db_path)
        rc_v, va0 = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(db_path))
        check(rc_v == 0 and va0["data"]["bad_count"] == 0, f"{label}: fixture chain is not clean: {va0}")
        rc_m, res_m = run_crm(
            current_step, current_feature, ["migrate", "--yes", "--backup-out", str(backup), "--actor", "mig-agent"], db_env=str(db_path),
        )
        check(rc_m == 0 and res_m.get("ok") is True and res_m.get("command") == "migrate" and res_m.get("mode") == mode, f"{label}: migrate failed: {res_m}")
        n = len(rows_before)
        data = res_m["data"]
        expected = {
            "db_path": str(db_path), "from_version": version, "to_version": 5, "migrated": True, "backup": str(backup),
            "entries_before": n, "entries_after": n + 1, "head_hash_before": va0["data"]["head_hash"], "migrate_audit_id": n + 1,
        }
        check({k: data.get(k) for k in expected} == expected, f"{label}: migrate envelope mismatch: {data} != {expected}")
        st1 = mig_status(db_path, label)
        check((st1["kind"], st1["schema_version"], st1["db_id"], st1["head_hash"]) == ("current", 5, st0["db_id"], data["head_hash_after"]), f"{label}: not current v5 after migrate: {st1}")
        rows_after = mig_audit_rows(db_path)
        check(rows_after[:n] == rows_before, f"{label}: pre-migration audit rows were not copied byte for byte")
        last = rows_after[-1]
        check(len(rows_after) == n + 1 and (last[1], last[2], last[3], last[4]) == (b"mig-agent", b"migrate", b"database", None), f"{label}: the newest entry is not the migrate entry: {last[:5]}")
        check(json.loads(last[5]) == {"from_version": version, "to_version": 5}, f"{label}: migrate entry changes: {last[5]!r}")
        check(mig_data_rows(db_path) == data_before, f"{label}: data rows changed during migrate")
        rc_v, va1 = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(db_path))
        check(rc_v == 0 and (va1["data"]["entries"], va1["data"]["bad_count"]) == (n + 1, 0), f"{label}: verify-audit after migrate failed: {va1}")
        expected_reconcile = (
            {"status": "ok", "checked": sum(len(v) for v in data_before.values()), "unverifiable": 0, "problems": []}
            if mode == "real" else {"status": "skipped", "checked": 0, "unverifiable": 0, "problems": []}
        )
        check(va1["data"]["reconcile"] == expected_reconcile, f"{label}: reconcile after migrate: {va1['data']['reconcile']}")
        check(backup.is_file() and (backup.stat().st_mode & 0o777) == 0o400, f"{label}: backup missing or not 0400: {backup}")
        bst = mig_status(backup, label + " backup")
        check((bst["kind"], bst["schema_version"], bst["db_id"]) == ("older", version, st0["db_id"]), f"{label}: backup is not the pre-migration file: {bst}")
        check(mig_audit_rows(backup) == rows_before and mig_data_rows(backup) == data_before, f"{label}: backup content differs from the pre-migration file")
        return data

    mig_fresh = mig_root / "fresh" / "crm.db"

    current_step, current_feature, current_entry = "migrate.requires_backup", "migrate-v3-v4", "./crm migrate"
    rb_db = mig_copy("v4-real")
    rb_sha = mig_sha(rb_db)
    rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--actor", "mig-agent"], db_env=str(rb_db))
    mig_refused(rc, res, "invalid_args", "missing --backup-out", rb_db, rb_sha, None)
    check("--backup-out" in res["error"]["message"], f"missing --backup-out must be named: {res}")
    rb_backup = mig_backup_path("rb")
    rc, res = run_crm(current_step, current_feature, ["migrate", "--backup-out", str(rb_backup), "--actor", "mig-agent"], db_env=str(rb_db))
    mig_refused(rc, res, "invalid_args", "missing --yes", rb_db, rb_sha, rb_backup)
    rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(rb_backup)], db_env=str(rb_db))
    mig_refused(rc, res, "missing_actor", "missing actor", rb_db, rb_sha, rb_backup)
    rb_existing = mig_out / "existing.db"
    rb_existing.write_bytes(b"keep me")
    rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(rb_existing), "--actor", "mig-agent"], db_env=str(rb_db))
    mig_refused(rc, res, "refused", "existing --backup-out", rb_db, rb_sha, None)
    check(rb_existing.read_bytes() == b"keep me", "an existing --backup-out file was overwritten")
    for label, path in (
        ("same directory as the DB", rb_db.parent / "backup.db"),
        ("the DB itself", rb_db),
        ("inside the repo (real)", Path(work_dir) / "migrate-backup.db"),
    ):
        rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(path), "--actor", "mig-agent"], db_env=str(rb_db))
        mig_refused(rc, res, "refused", f"--backup-out {label}", rb_db, rb_sha, None if path == rb_db else path)
    st = mig_status(rb_db, "requires_backup")
    check((st["kind"], st["schema_version"]) == ("older", 4), f"refusals must leave the file at v4: {st}")
    record_step(current_step, current_feature, current_entry, True, "migrate refused a missing --backup-out or --yes (invalid_args) and actor (missing_actor), and an existing, same-directory, self, or in-repo backup path (refused); file bytes unchanged and no backup left behind")

    current_step, current_feature, current_entry = "migrate.v3_to_v5", "migrate-v3-v4", "./crm migrate"
    for fixture in ("v3-demo", "v3-real"):
        v3_db = mig_copy(fixture)
        mig_ok(v3_db, fixture, mig_backup_path(fixture), fixture)
        rc, res = run_crm(current_step, current_feature, ["tier", "list"], db_env=str(v3_db))
        check(rc == 0 and res["data"]["tiers"] == [], f"{fixture}: a migrated v3 file has no tiers: {res}")
        rc, res = run_crm(current_step, current_feature, ["contact", "show", "1"], db_env=str(v3_db))
        check(rc == 0 and res["data"]["contact"]["tier"] is None, f"{fixture}: contacts are untiered after v3 migration: {res}")
    record_step(current_step, current_feature, current_entry, True, "v3 demo and real fixtures migrated to current v5: envelope, audit rows byte for byte plus one migrate entry, data rows unchanged, verify-audit clean (real reconcile ok), 0400 backup of the v3 file, no tiers")

    current_step, current_feature, current_entry = "migrate.v4_to_v5", "migrate-v3-v4", "./crm migrate"
    v4_db = mig_copy("v4-demo")
    mig_ok(v4_db, "v4-demo", mig_backup_path("v4-demo"), "v4-demo")
    v4r_db = mig_copy("v4-real")
    nconn = sqlite3.connect(str(v4r_db))
    nconn.execute("DROP TRIGGER crm_meta_immutable")
    nconn.execute("CREATE TRIGGER crm_meta_immutable BEFORE UPDATE ON crm_meta WHEN 0 BEGIN SELECT RAISE(ABORT, 'never'); END")
    nconn.commit()
    nconn.close()
    mig_ok(v4r_db, "v4-real", mig_backup_path("v4-real"), "v4-real (neutered crm_meta_immutable)")
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(mig_fresh))
    check(rc == 0, f"fresh real init failed: {res}")
    check(
        mig_schema(v4r_db)[("trigger", "crm_meta_immutable")] == mig_schema(mig_fresh)[("trigger", "crm_meta_immutable")],
        "the neutered crm_meta_immutable trigger was not rebuilt from the shipped SQL",
    )
    rc, res = run_crm(current_step, current_feature, ["contact", "show", "1"], db_env=str(v4r_db))
    check(rc == 0 and res["data"]["contact"]["tier"] == "vip", f"v4 tier assignment lost: {res}")
    rc, res = run_crm(current_step, current_feature, ["tier", "list"], db_env=str(v4r_db))
    check(rc == 0 and [(t["name"], t["cadence_days"]) for t in res["data"]["tiers"]] == [("vip", 14), ("quarterly", 90)], f"v4 tiers lost: {res}")
    record_step(current_step, current_feature, current_entry, True, "v4 demo and real fixtures migrated to current v5 with tiers and tier assignments kept; a neutered crm_meta_immutable (same name, WHEN 0) was replaced by the shipped trigger")

    current_step, current_feature, current_entry = "migrate.refuses_broken_chain", "migrate-v3-v4", "./crm migrate"
    for fixture in ("v4-real", "v3-demo"):
        bc_db = mig_copy(fixture)
        mig_tamper(bc_db, "UPDATE audit_entries SET actor = 'rewritten' WHERE id = 2", ("audit_entries_no_update",))
        bc_sha = mig_sha(bc_db)
        bc_backup = mig_backup_path("broken")
        rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(bc_backup), "--actor", "mig-agent"], db_env=str(bc_db))
        det = mig_refused(rc, res, "audit_broken", f"broken chain {fixture}", bc_db, bc_sha, bc_backup)
        check((det.get("reason"), det.get("first_bad_id")) == ("hash_mismatch", 2), f"broken chain {fixture}: expected hash_mismatch at id 2 from the pre-check: {res}")
        check("Refusing to migrate" in res["error"]["message"], f"broken chain {fixture}: message must say the migration was refused: {res}")
    record_step(current_step, current_feature, current_entry, True, "v4 real and v3 demo files with a rewritten audit actor were refused before any write (audit_broken, hash_mismatch at id 2); bytes unchanged, no backup")

    current_step, current_feature, current_entry = "migrate.anchor_checked", "migrate-v3-v4", "./crm migrate"
    ac_db = mig_copy("v4-real")
    ac_anchor = mig_out / "ac.anchor"
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(ac_anchor), "--anchor-new"], db_env=str(ac_db))
    check(rc == 0 and ac_anchor.is_file(), f"anchoring the v4 fixture failed: {res}")
    ac_good = ac_anchor.read_bytes()
    ac_db_id = ac_good.decode("utf-8").split(":")[0]
    ac_bad = mig_out / "ac-bad.anchor"
    ac_bad.write_bytes(ac_good + f"{ac_db_id}:3:{'0' * 64}:0:0\n".encode("utf-8"))
    ac_bad_bytes = ac_bad.read_bytes()
    ac_sha = mig_sha(ac_db)
    ac_backup = mig_backup_path("anchor")
    rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(ac_backup), "--anchor-file", str(ac_bad), "--actor", "mig-agent"], db_env=str(ac_db))
    det = mig_refused(rc, res, "audit_broken", "anchor mismatch", ac_db, ac_sha, ac_backup)
    check(det.get("reason") == "anchor_mismatch", f"expected anchor_mismatch: {res}")
    check(ac_bad.read_bytes() == ac_bad_bytes, "migrate must never append to the anchor file")
    tr_db = mig_copy("v4-real")
    mig_tamper(tr_db, "DELETE FROM audit_entries WHERE id = (SELECT MAX(id) FROM audit_entries)", ("audit_entries_no_delete",))
    tr_sha = mig_sha(tr_db)
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(tr_db))
    check(rc == 0 and res["data"]["bad_count"] == 0, f"a truncated chain must still verify without an anchor: {res}")
    rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(ac_backup), "--anchor-file", str(ac_anchor), "--actor", "mig-agent"], db_env=str(tr_db))
    det = mig_refused(rc, res, "audit_broken", "truncated chain", tr_db, tr_sha, ac_backup)
    check(det.get("reason") == "anchor_beyond_tail", f"expected anchor_beyond_tail for the truncated chain: {res}")
    rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(ac_backup), "--anchor-file", str(ac_anchor), "--actor", "mig-agent"], db_env=str(ac_db))
    check(rc == 0 and res["data"]["migrated"] is True, f"migrate with a matching anchor file failed: {res}")
    check(ac_anchor.read_bytes() == ac_good, "migrate appended to a matching anchor file")
    record_step(current_step, current_feature, current_entry, True, "--anchor-file: a mismatching line and a truncated chain (which verifies on its own) were refused with anchor_mismatch / anchor_beyond_tail, bytes and anchor file unchanged; a matching anchor file let the migration run and was not appended to")

    current_step, current_feature, current_entry = "migrate.refuses_reconcile_mismatch", "migrate-v3-v4", "./crm migrate"
    for fixture in ("v4-real", "v3-real", "v4-demo"):
        rm_db = mig_copy(fixture)
        rconn = sqlite3.connect(str(rm_db))
        rm_ghost = rconn.execute("SELECT MAX(id) + 1 FROM contacts").fetchone()[0]
        rconn.execute("INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Ghost', '2026-01-01T00:00:00Z')", (rm_ghost,))
        rconn.execute("UPDATE notes SET body = 'edited behind the CLI' WHERE id = 1")
        rconn.commit()
        rconn.close()
        rm_sha = mig_sha(rm_db)
        rm_backup = mig_backup_path("reconcile")
        rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(rm_backup), "--actor", "mig-agent"], db_env=str(rm_db))
        if fixture.endswith("demo"):
            check(rc == 0 and res["data"]["migrated"] is True, f"demo files skip reconcile and must migrate: {res}")
            continue
        det = mig_refused(rc, res, "audit_broken", f"reconcile mismatch {fixture}", rm_db, rm_sha, rm_backup)
        check(det.get("reason") == "reconcile_mismatch", f"{fixture}: expected reconcile_mismatch from the pre-check: {res}")
        check(
            det.get("problems") == [
                {"table": "contacts", "id": rm_ghost, "kind": "unaudited_row"},
                {"table": "notes", "id": 1, "kind": "fields_differ"},
            ],
            f"{fixture}: unexpected problem list: {det}",
        )
    record_step(current_step, current_feature, current_entry, True, "v4 and v3 real files with an unaudited contact and an edited note were refused with reconcile_mismatch and the problem list, bytes unchanged; the same edit on a demo file migrated (demo skips reconcile)")

    current_step, current_feature, current_entry = "migrate.schema_equals_fresh", "migrate-v3-v4", "./crm migrate"
    fresh_schema = mig_schema(mig_fresh)
    for fixture in ("v3-real", "v4-real", "v3-demo", "v4-demo"):
        sf_db = mig_copy(fixture)
        rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(mig_backup_path("fresh")), "--actor", "mig-agent"], db_env=str(sf_db))
        check(rc == 0, f"{fixture}: migrate failed: {res}")
        got = mig_schema(sf_db)
        check(set(got) == set(fresh_schema), f"{fixture}: schema objects differ from a fresh v5 init: {sorted(set(got) ^ set(fresh_schema))}")
        for key, sql in got.items():
            if fixture.startswith("v3") and key == ("table", "contacts"):
                check(mig_normalize(sql) == mig_normalize(fresh_schema[key]), f"{fixture}: contacts SQL differs beyond the ADD COLUMN splice: {sql!r}")
            else:
                check(sql == fresh_schema[key], f"{fixture}: {key} SQL differs from a fresh v5 init: {sql!r}")
    record_step(current_step, current_feature, current_entry, True, "every migrated fixture has the same schema objects as a fresh v5 init with identical SQL; only a v3 contacts table differs, by the whitespace ALTER TABLE ADD COLUMN leaves")

    current_step, current_feature, current_entry = "migrate.idempotent", "migrate-v3-v4", "./crm migrate"
    id_db = mig_copy("v4-real")
    rc, first = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(mig_backup_path("idem")), "--actor", "mig-agent"], db_env=str(id_db))
    check(rc == 0 and first["data"]["migrated"] is True, f"first migrate failed: {first}")
    id_sha = mig_sha(id_db)
    id_backup = mig_backup_path("idem-second")
    for label, db_path in (("second run", id_db), ("fresh v5", mig_fresh)):
        sha_before = mig_sha(db_path)
        rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(id_backup), "--actor", "mig-agent"], db_env=str(db_path))
        check(rc == 0 and res.get("ok") is True, f"{label}: migrate on a current file failed: {res}")
        d = res["data"]
        check(
            (d["from_version"], d["to_version"], d["migrated"], d["backup"], d["migrate_audit_id"]) == (5, 5, False, None, None)
            and d["entries_before"] == d["entries_after"] and d["head_hash_before"] == d["head_hash_after"],
            f"{label}: expected migrated=false with nothing written: {d}",
        )
        check(mig_sha(db_path) == sha_before and not id_backup.exists(), f"{label}: a no-op migrate wrote the DB or a backup")
    record_step(current_step, current_feature, current_entry, True, "migrate on an already migrated file and on a fresh v5 file returned migrated=false, backup null, entries unchanged; no bytes written and no backup created")

    current_step, current_feature, current_entry = "migrate.triggers_active_after", "migrate-v3-v4", "sqlite3"
    ta_db = mig_copy("v3-real")
    rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(mig_backup_path("ta")), "--actor", "mig-agent"], db_env=str(ta_db))
    check(rc == 0, f"migrate failed: {res}")
    ta_next = len(mig_data_rows(ta_db)["contacts"]) + 1
    for label, sql, params, msg in (
        ("unaudited contacts insert", "INSERT INTO contacts (id, kind, name, created_at) VALUES (?, 'person', 'Ghost', ?)", (ta_next, p1_ts), "contacts insert requires its audit entry"),
        ("notes update", "UPDATE notes SET body = 'x' WHERE id = 1", (), "notes are append-only"),
        ("followups delete", "DELETE FROM followups", (), "followups rows are never deleted"),
        ("audit delete", "DELETE FROM audit_entries", (), "audit_entries is append-only"),
    ):
        p1_refused(ta_db, f"after migrate: {label}", lambda c, s=sql, p=params: c.execute(s, p), msg)
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "After Migrate", "--actor", "mig-agent"], db_env=str(ta_db))
    check(rc == 0 and res["data"]["contact"]["id"] == ta_next, f"CLI write after migrate failed: {res}")
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(ta_db))
    check(rc == 0 and res["data"]["reconcile"]["status"] == "ok", f"verify-audit after migrate and a CLI write: {res}")
    record_step(current_step, current_feature, current_entry, True, "after migrating a v3 real file, a bare sqlite3 client's unaudited insert, notes update, followups delete, and audit delete were refused by the v5 triggers; a CLI contact add worked and reconcile stayed ok")

    current_step, current_feature, current_entry = "migrate.anchor_still_valid", "migrate-v3-v4", "./crm verify-audit"
    for fixture in ("v4-real", "v3-real"):
        av_db = mig_copy(fixture)
        av_anchor = mig_out / f"still-{fixture}.anchor"
        rc, va = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(av_anchor), "--anchor-new"], db_env=str(av_db))
        check(rc == 0, f"{fixture}: anchoring before migrate failed: {va}")
        av_first = av_anchor.read_text(encoding="utf-8")
        rc, res = run_crm(current_step, current_feature, ["migrate", "--yes", "--backup-out", str(mig_backup_path("still")), "--actor", "mig-agent"], db_env=str(av_db))
        check(rc == 0, f"{fixture}: migrate failed: {res}")
        rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(av_anchor)], db_env=str(av_db))
        check(rc == 0 and res.get("ok") is True, f"{fixture}: an anchor taken before migrate no longer verifies: {res}")
        av_lines = av_anchor.read_text(encoding="utf-8").splitlines()
        check(
            av_anchor.read_text(encoding="utf-8").startswith(av_first) and len(av_lines) == 2
            and int(av_lines[1].split(":")[1]) == va["data"]["entries"] + 1,
            f"{fixture}: expected the old line kept and one new line at entries+1: {av_lines}",
        )
    record_step(current_step, current_feature, current_entry, True, "anchor lines written before migrating v4 and v3 real files still verified afterwards; verify-audit appended one line at entries+1")

    current_step, current_feature, current_entry = "migrate.rollback_on_failure", "migrate-v3-v4", "crm module"
    import contextlib
    import io
    import importlib.machinery
    import importlib.util
    rf_loader = importlib.machinery.SourceFileLoader("crm_under_test_migrate", os.path.join(work_dir, "crm"))
    rf_spec = importlib.util.spec_from_loader("crm_under_test_migrate", rf_loader)
    check(rf_spec is not None, "could not load crm as a module")
    rf_mod = importlib.util.module_from_spec(rf_spec)
    sys.modules["crm_under_test_migrate"] = rf_mod
    rf_loader.exec_module(rf_mod)
    rf_real_rebuild = rf_mod._rebuild_audit_entries
    rf_real_meta = rf_mod._rebuild_crm_meta_triggers

    def _rf_rewrite_head(c: sqlite3.Connection) -> None:
        # A consistent rewrite of the old head after the copy: the chain verifies and the count is right.
        rf_real_rebuild(c)
        h = c.execute(
            "SELECT id, actor, action, entity_type, entity_id, changes_hash, created_at, prev_hash "
            "FROM audit_entries ORDER BY id DESC LIMIT 1"
        ).fetchone()
        c.execute("DROP TRIGGER audit_entries_no_update")
        c.execute(
            "UPDATE audit_entries SET actor = 'rewritten', hash = ? WHERE id = ?",
            (_va_audit_hash(h[7], h[0], "rewritten", h[2], h[3], h[4], h[5], h[6]), h[0]),
        )
        c.execute(rf_mod.SHIPPED_SQL_BY_NAME["audit_entries_no_update"])

    def _rf_neuter_meta(c: sqlite3.Connection) -> None:
        rf_real_meta(c)
        c.execute("DROP TRIGGER crm_meta_no_delete")
        c.execute("CREATE TRIGGER crm_meta_no_delete BEFORE DELETE ON crm_meta BEGIN SELECT 1; END")

    def _rf_explode(c: sqlite3.Connection) -> None:
        rf_real_rebuild(c)
        raise sqlite3.OperationalError("injected failure after the audit copy")

    rf_saved_env = {k: os.environ.get(k) for k in ("AGENT_CRM_DB", "AGENT_CRM_ACTOR", "AGENT_CRM_EXPECT_MODE")}
    rf_results: List[str] = []
    try:
        for attr, fault, failed in (
            ("_rebuild_audit_entries", _rf_rewrite_head, ["audit_copy"]),
            ("_rebuild_crm_meta_triggers", _rf_neuter_meta, ["classify"]),
            ("_rebuild_audit_entries", _rf_explode, None),
        ):
            rf_db = mig_copy("v4-real")
            rf_sha = mig_sha(rf_db)
            rf_backup = mig_backup_path("rollback")
            rf_argv = ["migrate", "--yes", "--backup-out", str(rf_backup), "--actor", "mig-agent"]
            os.environ.pop("AGENT_CRM_ACTOR", None)
            os.environ.pop("AGENT_CRM_EXPECT_MODE", None)
            os.environ["AGENT_CRM_DB"] = str(rf_db)
            transcript_lines.append(f"## {current_step} [feature={current_feature}] [entry=./crm migrate]")
            transcript_lines.append(f"$ AGENT_CRM_DB={shlex.quote(str(rf_db))} ./crm {shlex.join(rf_argv)}")
            transcript_lines.append(f"# in-process: crm loaded as a module, {attr} replaced by the fault {fault.__name__}")
            rf_out = io.StringIO()
            original = getattr(rf_mod, attr)
            setattr(rf_mod, attr, fault)
            try:
                with contextlib.redirect_stdout(rf_out):
                    rf_rc = rf_mod.main(rf_argv)
            finally:
                setattr(rf_mod, attr, original)
            transcript_lines.append(f"exit_code={rf_rc}")
            transcript_lines.append(f"stdout={rf_out.getvalue().rstrip()}")
            rf_res = parse_single_json(rf_out.getvalue(), "")
            check_error(rf_rc, rf_res, 1, "db_error", "migrate", f"rollback {fault.__name__}")
            if failed is not None:
                check(rf_res["error"].get("details") == {"reason": "post_check_failed", "failed_checks": failed}, f"{fault.__name__}: expected post_check_failed {failed}: {rf_res}")
            check(mig_sha(rf_db) == rf_sha, f"{fault.__name__}: the database changed after a failed migration")
            check(not rf_backup.exists(), f"{fault.__name__}: the backup was not removed after the rollback")
            check(not Path(str(rf_db) + "-journal").exists() or Path(str(rf_db) + "-journal").stat().st_size == 0, f"{fault.__name__}: hot journal left behind")
            rf_results.append(fault.__name__)
    finally:
        for k, v in rf_saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    # Nothing was left in the way: the CLI retry on the last rolled-back file reuses the same backup path.
    rc, res = run_crm(current_step, current_feature, rf_argv, db_env=str(rf_db))
    check(rc == 0 and res["data"]["migrated"] is True and rf_backup.is_file(), f"retry after a rolled-back migrate failed: {res}")
    record_step(current_step, current_feature, current_entry, True, f"injected faults ({', '.join(rf_results)}) made migrate fail with db_error (post_check_failed audit_copy / classify, or the raised error); the file bytes were unchanged and the backup was removed, and a CLI retry with the same --backup-out then migrated")

    # Phase 11: anchor publishing (audit hardening P3). verify-audit --anchor-readonly, then
    # scripts/anchor-publish.sh and scripts/anchor-verify.sh against local bare repos in the loop's
    # real-mode temp directory (paths with spaces). No network: the "remote" is a local bare repo.
    ap_root = Path(real_ext_dir) / "anchor publish"
    ap_root.mkdir()
    ap_git_env = base_env.copy()
    for ap_k in [k for k in ap_git_env if k.startswith(("GIT_", "ANCHOR_")) or k in ("EXPECT_DB_ID", "CRM")]:
        ap_git_env.pop(ap_k)
    ap_git_env.update({"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0"})
    ap_git_id = ["-c", "user.name=verify-loop", "-c", "user.email=verify-loop@example.invalid", "-c", "commit.gpgsign=false"]
    ap_counter = [0]

    def ap_git(*args: str, cwd: Optional[Path] = None, ok: bool = True) -> subprocess.CompletedProcess:
        proc = subprocess.run(
            ["git", *ap_git_id, *args], cwd=None if cwd is None else str(cwd), env=ap_git_env,
            capture_output=True, text=True, timeout=60,
        )
        if ok:
            check(proc.returncode == 0, f"git {' '.join(args)} failed: {proc.stdout}{proc.stderr}")
        return proc

    def ap_world(label: str, deny_non_ff: bool = False) -> Dict[str, Any]:
        """A real DB with two contacts, a bare anchors repo with one initial commit, a clone, and state."""
        ap_counter[0] += 1
        root = ap_root / f"{label} {ap_counter[0]}"
        (root / "state").mkdir(parents=True)
        w: Dict[str, Any] = {
            "root": root, "db": root / "db" / "crm.db", "remote": root / "remote anchors.git",
            "clone": root / "anchors clone", "state": root / "state",
        }
        ap_git("init", "--quiet", "--bare", str(w["remote"]))
        ap_git("symbolic-ref", "HEAD", "refs/heads/main", cwd=w["remote"])
        if deny_non_ff:
            ap_git("config", "receive.denyNonFastForwards", "true", cwd=w["remote"])
        seed = root / "seed"
        ap_git("clone", "--quiet", str(w["remote"]), str(seed))
        ap_git("commit", "--quiet", "--allow-empty", "-m", "init", cwd=seed)
        ap_git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=seed)
        shutil.rmtree(str(seed))
        ap_git("clone", "--quiet", str(w["remote"]), str(w["clone"]))
        rc_w, res_w = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(w["db"]))
        check(rc_w == 0, f"{label}: real init failed: {res_w}")
        for name in ("Ada", "Grace"):
            rc_w, res_w = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", name, "--actor", "anchor-agent"], db_env=str(w["db"]))
            check(rc_w == 0, f"{label}: contact add failed: {res_w}")
        rc_w, res_w = run_crm(current_step, current_feature, ["status"], db_env=str(w["db"]))
        w["db_id"] = res_w["data"]["db_id"]
        w["log_rel"] = f"anchors/{w['db_id']}.log"
        return w

    def ap_run(script: str, w: Dict[str, Any], args: List[str], remote_arg: Optional[str] = None) -> Tuple[int, str, str]:
        """Run scripts/<script> from the work copy (CRM defaults to the work copy's crm) and record it."""
        global active_proc
        env = ap_git_env.copy()
        shown = {"AGENT_CRM_DB": str(w["db"]), "AGENT_CRM_EXPECT_MODE": "real"}
        if script == "anchor-publish.sh":
            shown.update({"ANCHOR_CLONE": str(w["clone"]), "ANCHOR_STATE": str(w["state"]), "EXPECT_DB_ID": w["db_id"]})
        env.update(shown)
        argv = [os.path.join(work_dir, "scripts", script), *args]
        if remote_arg is not None:
            argv.append(remote_arg)
        transcript_lines.append(f"## {current_step} [feature={current_feature}] [entry=scripts/{script}]")
        transcript_lines.append(
            "$ " + " ".join(f"{k}={shlex.quote(v)}" for k, v in shown.items()) + " " + shlex.join(["scripts/" + script, *argv[1:]])
        )
        flush_evidence("INCOMPLETE", False, "run did not complete")
        proc = subprocess.Popen(argv, cwd=str(w["root"]), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        active_proc = proc
        try:
            out, err = proc.communicate(timeout=120)
        except subprocess.TimeoutExpired as exc:
            proc.kill()
            proc.communicate()
            raise AssertionError(f"{current_step}: {script} timed out after 120s") from exc
        finally:
            active_proc = None
        transcript_lines.append(f"exit_code={proc.returncode}")
        transcript_lines.append(f"stdout={out.rstrip()}")
        if err.strip():
            transcript_lines.append(f"stderr={err.rstrip()}")
        flush_evidence("INCOMPLETE", False, "run did not complete")
        return proc.returncode, out, err

    def ap_ok(w: Dict[str, Any], args: List[str], prefix: str, label: str) -> str:
        rc_p, out_p, err_p = ap_run("anchor-publish.sh", w, args)
        check(rc_p == 0 and out_p.startswith(prefix) and err_p == "", f"{label}: expected exit 0 and {prefix!r}, got {rc_p}: {out_p}{err_p}")
        return out_p

    def ap_alarm(
        w: Dict[str, Any], code: int, needle: str, label: str, script: str = "anchor-publish.sh", remote_arg: Optional[str] = None,
    ) -> None:
        rc_p, out_p, err_p = ap_run(script, w, [], remote_arg)
        lines = err_p.splitlines()
        check(rc_p == code, f"{label}: expected exit {code}, got {rc_p}: {out_p}{err_p}")
        check(
            len(lines) == 1 and lines[0].startswith("ALARM: ") and needle in lines[0],
            f"{label}: expected one ALARM line naming {needle!r}: {err_p!r}",
        )

    def ap_remote_head(w: Dict[str, Any]) -> str:
        return ap_git("rev-parse", "refs/heads/main", cwd=w["remote"]).stdout.strip()

    def ap_remote_log(w: Dict[str, Any]) -> List[str]:
        proc = ap_git("show", f"main:{w['log_rel']}", cwd=w["remote"], ok=False)
        return proc.stdout.splitlines() if proc.returncode == 0 else []

    def ap_saved(w: Dict[str, Any]) -> Optional[str]:
        path = w["state"] / "last_remote_sha"
        return path.read_text(encoding="utf-8").strip() if path.exists() else None

    def ap_unpublished(w: Dict[str, Any], head: str, sha: Optional[str], label: str) -> None:
        check(ap_remote_head(w) == head, f"{label}: the anchors remote moved")
        check(ap_saved(w) == sha, f"{label}: the saved sha changed")

    def ap_tamper(db_path: Path, fn: Any, drop_like: str) -> None:
        """Run fn(conn) with the matching triggers dropped, then recreate them identically (one transaction)."""
        tconn = sqlite3.connect(str(db_path), isolation_level=None)
        tconn.row_factory = sqlite3.Row
        try:
            tconn.execute("BEGIN IMMEDIATE")
            saved = tconn.execute(
                "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE ?", (drop_like,),
            ).fetchall()
            check(bool(saved), f"no triggers match {drop_like}")
            for row in saved:
                tconn.execute(f'DROP TRIGGER "{row["name"]}"')
            fn(tconn)
            for row in saved:
                tconn.execute(row["sql"])
            tconn.execute("COMMIT")
        finally:
            tconn.close()

    def ap_rewrite_from(c: sqlite3.Connection, start_id: int) -> None:
        """Rewrite the actor of entry start_id and re-link every later entry: plain verify-audit still passes."""
        prev = c.execute("SELECT genesis_hash FROM crm_meta").fetchone()[0]
        for row in c.execute("SELECT * FROM audit_entries ORDER BY id").fetchall():
            d = dict(row)
            if d["id"] == start_id:
                d["actor"] = "rewritten"
            if d["id"] >= start_id:
                d["hash"] = _va_audit_hash(
                    prev, d["id"], d["actor"], d["action"], d["entity_type"], d["entity_id"], d["changes_hash"], d["created_at"],
                )
                c.execute(
                    "UPDATE audit_entries SET actor = ?, prev_hash = ?, hash = ? WHERE id = ?", (d["actor"], prev, d["hash"], d["id"]),
                )
            prev = d["hash"]

    def ap_edit_line_one(evil: Path, log_rel: str) -> bytes:
        """A fast-forward commit (no force) that zeroes the hash on line 1 of the published log."""
        path = evil / log_rel
        original = path.read_bytes()
        fields = original.split(b"\n")[0].split(b":")
        fields[2] = b"0" * 64
        path.write_bytes(b":".join(fields) + original[original.index(b"\n"):])
        ap_git("commit", "--quiet", "-am", "tidy", cwd=evil)
        ap_git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=evil)
        return original

    current_step, current_feature, current_entry = "anchor.readonly_verify", "anchor-publish", "./crm verify-audit"
    ro_db = ap_root / "readonly" / "crm.db"
    ro_anchor = ap_root / "readonly anchors" / "crm.anchor"
    ro_anchor.parent.mkdir()
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(ro_db))
    check(rc == 0, f"real init failed: {res}")
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(ro_anchor), "--anchor-readonly"], db_env=str(ro_db))
    check_error(rc, res, 2, "invalid_args", "verify-audit", "--anchor-readonly on a missing file")
    check(not ro_anchor.exists(), "--anchor-readonly created a missing anchor file")
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-readonly"], db_env=str(ro_db))
    check_error(rc, res, 2, "invalid_args", "verify-audit", "--anchor-readonly without --anchor-file")
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(ro_anchor), "--anchor-new", "--anchor-readonly"], db_env=str(ro_db))
    check_error(rc, res, 2, "invalid_args", "verify-audit", "--anchor-new with --anchor-readonly")
    check(not ro_anchor.exists(), "--anchor-new with --anchor-readonly created the anchor file")
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Ada", "--actor", "anchor-agent"], db_env=str(ro_db))
    check(rc == 0, f"contact add failed: {res}")
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(ro_anchor), "--anchor-new"], db_env=str(ro_db))
    check(rc == 0 and ro_anchor.is_file(), f"--anchor-new failed: {res}")
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Grace", "--actor", "anchor-agent"], db_env=str(ro_db))
    check(rc == 0, f"contact add failed: {res}")
    ro_bytes = ro_anchor.read_bytes()
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(ro_anchor), "--anchor-readonly"], db_env=str(ro_db))
    check(
        rc == 0 and res.get("ok") is True and res.get("command") == "verify-audit" and res.get("mode") == "real",
        f"--anchor-readonly on a matching file failed: {res}",
    )
    check(
        (res["data"]["entries"], res["data"]["known_bad"], res["data"]["new_bad_ids"], res["data"]["reconcile"]["status"]) == (2, 0, [], "ok"),
        f"unexpected --anchor-readonly data: {res}",
    )
    check(ro_anchor.read_bytes() == ro_bytes, "--anchor-readonly appended to the anchor file")
    ap_tamper(ro_db, lambda c: c.execute("UPDATE contacts SET name = 'edited behind the CLI' WHERE id = 1"), "contacts_%")
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(ro_anchor), "--anchor-readonly"], db_env=str(ro_db))
    check_error(rc, res, 1, "audit_broken", "verify-audit", "--anchor-readonly after a trigger-off edit")
    check(res["error"]["details"]["reason"] == "reconcile_mismatch", f"expected reconcile_mismatch: {res}")
    ap_tamper(ro_db, lambda c: ap_rewrite_from(c, 1), "audit_entries_%")
    rc, res = run_crm(current_step, current_feature, ["verify-audit", "--anchor-file", str(ro_anchor), "--anchor-readonly"], db_env=str(ro_db))
    check_error(rc, res, 1, "audit_broken", "verify-audit", "--anchor-readonly after a re-linked rewrite")
    check(res["error"]["details"]["reason"] == "anchor_mismatch", f"expected anchor_mismatch: {res}")
    check(ro_anchor.read_bytes() == ro_bytes, "--anchor-readonly changed the anchor file")
    record_step(current_step, current_feature, current_entry, True, "--anchor-readonly checked a matching anchor file without appending (the chain had advanced past its last line), refused a missing file without creating it and refused a missing --anchor-file or the --anchor-new combination (invalid_args), and failed a trigger-off edit (reconcile_mismatch) and a re-linked chain rewrite (anchor_mismatch); the file never changed")

    current_step, current_feature, current_entry = "anchor.first_publish", "anchor-publish", "scripts/anchor-publish.sh"
    apw = ap_world("main")
    ap_head0 = ap_remote_head(apw)
    ap_alarm(apw, 5, apw["log_rel"], "publish without --first on an empty anchors repo")
    ap_unpublished(apw, ap_head0, None, "missing log without --first")
    ap_ok(apw, ["--first"], f"published: {apw['db_id']} n=2 commit ", "first publish")
    ap_lines1 = ap_remote_log(apw)
    check(len(ap_lines1) == 1 and ap_lines1[0].split(":")[:2] == [apw["db_id"], "2"], f"first publish: unexpected remote log {ap_lines1}")
    check(ap_saved(apw) == ap_remote_head(apw) != ap_head0, "first publish: the saved sha is not the new remote head")
    check(
        sorted(p.name for p in apw["state"].iterdir()) == ["last_remote_sha", "last_verify.json"],
        f"publisher left extra files in ANCHOR_STATE: {sorted(p.name for p in apw['state'].iterdir())}",
    )
    record_step(current_step, current_feature, current_entry, True, "without --first an anchors repo with no log raised ALARM exit 5 and published nothing; --first pushed anchors/<db_id>.log with one line n=2 and saved the new remote sha")

    current_step, current_feature, current_entry = "anchor.unchanged_silent", "anchor-publish", "scripts/anchor-publish.sh"
    ap_head1 = ap_remote_head(apw)
    ap_ok(apw, [], f"unchanged: {apw['db_id']}", "unchanged run")
    ap_unpublished(apw, ap_head1, ap_head1, "unchanged run")
    record_step(current_step, current_feature, current_entry, True, "a second run with no new audit entries exited 0 printing only 'unchanged', nothing on stderr, no new commit")

    current_step, current_feature, current_entry = "anchor.advance", "anchor-publish", "scripts/anchor-publish.sh"
    ap_older = apw["root"] / "older copy.db"
    shutil.copyfile(str(apw["db"]), str(ap_older))
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Linus", "--actor", "anchor-agent"], db_env=str(apw["db"]))
    check(rc == 0, f"contact add failed: {res}")
    ap_ok(apw, [], f"published: {apw['db_id']} n=3 commit ", "advance")
    ap_lines2 = ap_remote_log(apw)
    check(
        len(ap_lines2) == 2 and ap_lines2[0] == ap_lines1[0] and ap_lines2[1].split(":")[1] == "3",
        f"advance: unexpected remote log {ap_lines2}",
    )
    check(ap_saved(apw) == ap_remote_head(apw) != ap_head1, "advance: the saved sha is not the new head")
    record_step(current_step, current_feature, current_entry, True, "after one more write the publisher appended line n=3 (line 1 unchanged), pushed without force, and saved the new head")

    current_step, current_feature, current_entry = "anchor.rewrite_detected", "anchor-publish", "scripts/anchor-publish.sh"
    ap_head2, ap_sha2 = ap_remote_head(apw), ap_saved(apw)
    ap_good = apw["root"] / "good copy.db"
    shutil.copyfile(str(apw["db"]), str(ap_good))
    ap_tamper(apw["db"], lambda c: ap_rewrite_from(c, 2), "audit_entries_%")
    rc, res = run_crm(current_step, current_feature, ["verify-audit"], db_env=str(apw["db"]))
    check(
        rc == 0 and res["data"]["bad_count"] == 0 and res["data"]["reconcile"]["status"] == "ok",
        f"the re-linked rewrite must pass plain verify-audit: {res}",
    )
    ap_alarm(apw, 2, "anchor_mismatch", "chain rewritten from entry 2")
    ap_unpublished(apw, ap_head2, ap_sha2, "chain rewritten from entry 2")
    shutil.copyfile(str(ap_good), str(apw["db"]))
    ap_tamper(apw["db"], lambda c: c.execute("UPDATE contacts SET name = 'edited behind the CLI' WHERE id = 1"), "contacts_%")
    ap_alarm(apw, 2, "reconcile_mismatch", "trigger-off edit")
    ap_unpublished(apw, ap_head2, ap_sha2, "trigger-off edit")
    shutil.copyfile(str(ap_good), str(apw["db"]))
    record_step(current_step, current_feature, current_entry, True, "a chain rewritten from entry 2 and re-linked (plain verify-audit passes) raised ALARM exit 2 anchor_mismatch, and a contacts edit with its triggers dropped raised ALARM exit 2 reconcile_mismatch; nothing was pushed and the saved sha was kept")

    current_step, current_feature, current_entry = "anchor.truncation_detected", "anchor-publish", "scripts/anchor-publish.sh"
    ap_tamper(apw["db"], lambda c: c.execute("DELETE FROM audit_entries WHERE id = (SELECT MAX(id) FROM audit_entries)"), "audit_entries_no_delete")
    ap_alarm(apw, 2, "anchor_beyond_tail", "newest entry deleted")
    ap_unpublished(apw, ap_head2, ap_sha2, "newest entry deleted")
    shutil.copyfile(str(ap_good), str(apw["db"]))
    record_step(current_step, current_feature, current_entry, True, "deleting the newest audit entry (trigger dropped and recreated) raised ALARM exit 2 anchor_beyond_tail; nothing was pushed")

    current_step, current_feature, current_entry = "anchor.rollback_detected", "anchor-publish", "scripts/anchor-publish.sh"
    shutil.copyfile(str(ap_older), str(apw["db"]))
    ap_alarm(apw, 2, "anchor_beyond_tail", "rollback to an older copy")
    ap_unpublished(apw, ap_head2, ap_sha2, "rollback to an older copy")
    shutil.copyfile(str(ap_good), str(apw["db"]))
    record_step(current_step, current_feature, current_entry, True, "restoring an older copy of the database (n=2 after n=3 was published) raised ALARM exit 2 anchor_beyond_tail; nothing was pushed")

    current_step, current_feature, current_entry = "anchor.lineage_pinned", "anchor-publish", "scripts/anchor-publish.sh"
    apw["db"].unlink()
    rc, res = run_crm(current_step, current_feature, ["init", "--mode", "real"], db_env=str(apw["db"]))
    check(rc == 0, f"fresh real init failed: {res}")
    for name in ("Ada", "Grace", "Linus"):
        rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", name, "--actor", "anchor-agent"], db_env=str(apw["db"]))
        check(rc == 0, f"contact add failed: {res}")
    ap_alarm(apw, 4, "lineage", "fresh database swapped in")
    ap_unpublished(apw, ap_head2, ap_sha2, "fresh database swapped in")
    shutil.copyfile(str(ap_good), str(apw["db"]))
    record_step(current_step, current_feature, current_entry, True, "a fresh real database at the same path (new db_id, same entry count) raised ALARM exit 4 before any check ran; nothing was pushed")

    current_step, current_feature, current_entry = "anchor.push_failure_not_alarm", "anchor-publish", "scripts/anchor-publish.sh"
    ap_hook = apw["remote"] / "hooks" / "pre-receive"
    ap_hook.write_text("#!/bin/sh\necho 'remote is read-only' >&2\nexit 1\n", encoding="utf-8")
    ap_hook.chmod(0o755)
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Ken", "--actor", "anchor-agent"], db_env=str(apw["db"]))
    check(rc == 0, f"contact add failed: {res}")
    rc, out, err = ap_run("anchor-publish.sh", apw, [])
    check(rc == 6 and err.startswith("RETRY: ") and "push" in err and "ALARM" not in err, f"push failure: expected exit 6 RETRY, got {rc}: {out}{err}")
    ap_unpublished(apw, ap_head2, ap_sha2, "push failure")
    ap_hook.unlink()
    ap_url = ap_git("remote", "get-url", "origin", cwd=apw["clone"]).stdout.strip()
    ap_git("remote", "set-url", "origin", str(apw["root"] / "no such remote.git"), cwd=apw["clone"])
    rc, out, err = ap_run("anchor-publish.sh", apw, [])
    check(rc == 6 and err.startswith("RETRY: ") and "ALARM" not in err, f"fetch failure: expected exit 6 RETRY, got {rc}: {out}{err}")
    ap_unpublished(apw, ap_head2, ap_sha2, "fetch failure")
    ap_git("remote", "set-url", "origin", ap_url, cwd=apw["clone"])
    ap_ok(apw, [], f"published: {apw['db_id']} n=4 commit ", "retry after the failures")
    record_step(current_step, current_feature, current_entry, True, "a remote refusing the push and an unreachable remote each gave exit 6 with one RETRY line and no ALARM, keeping the saved sha; the next run published n=4")

    current_step, current_feature, current_entry = "anchor.remote_rewrite_detected", "anchor-publish", "scripts/anchor-publish.sh"
    rrw = ap_world("remote rewrite", deny_non_ff=True)
    ap_ok(rrw, ["--first"], "published:", "first publish")
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "Linus", "--actor", "anchor-agent"], db_env=str(rrw["db"]))
    check(rc == 0, f"contact add failed: {res}")
    ap_ok(rrw, [], "published:", "advance")
    rr_sha = ap_saved(rrw)
    rr_evil = rrw["root"] / "evil clone"
    ap_git("clone", "--quiet", str(rrw["remote"]), str(rr_evil))
    ap_git("reset", "--quiet", "--hard", "HEAD~1", cwd=rr_evil)
    ap_git("commit", "--quiet", "--allow-empty", "-m", "rewritten", cwd=rr_evil)
    rr_refused = ap_git("push", "--force", "origin", "HEAD:refs/heads/main", cwd=rr_evil, ok=False)
    check(rr_refused.returncode != 0, "receive.denyNonFastForwards did not refuse a force push")
    ap_git("config", "receive.denyNonFastForwards", "false", cwd=rrw["remote"])
    ap_git("push", "--quiet", "--force", "origin", "HEAD:refs/heads/main", cwd=rr_evil)
    rr_head = ap_remote_head(rrw)
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "After", "--actor", "anchor-agent"], db_env=str(rrw["db"]))
    check(rc == 0, f"contact add failed: {res}")
    ap_alarm(rrw, 3, "rewritten", "force-pushed history")
    ap_unpublished(rrw, rr_head, rr_sha, "force-pushed history")
    record_step(current_step, current_feature, current_entry, True, "a force push was refused while receive.denyNonFastForwards was on; with it off (as on a free private repo) the force-pushed history raised ALARM exit 3 (last seen sha not an ancestor) and nothing was pushed")

    current_step, current_feature, current_entry = "anchor.fast_forward_edit_detected", "anchor-publish", "scripts/anchor-publish.sh"
    ffw = ap_world("ff edit", deny_non_ff=True)
    ap_ok(ffw, ["--first"], "published:", "first publish")
    ff_sha = ap_saved(ffw)
    ff_evil = ffw["root"] / "evil clone"
    ap_git("clone", "--quiet", str(ffw["remote"]), str(ff_evil))
    ap_edit_line_one(ff_evil, ffw["log_rel"])
    ff_head = ap_remote_head(ffw)
    check(ap_git("merge-base", "--is-ancestor", str(ff_sha), ff_head, cwd=ffw["remote"], ok=False).returncode == 0, "the edit must be a fast-forward")
    rc, res = run_crm(current_step, current_feature, ["contact", "add", "--kind", "person", "--name", "After", "--actor", "anchor-agent"], db_env=str(ffw["db"]))
    check(rc == 0, f"contact add failed: {res}")
    ap_alarm(ffw, 7, "edited", "fast-forward commit editing line 1")
    ap_unpublished(ffw, ff_head, ff_sha, "fast-forward commit editing line 1")
    erw = ap_world("edit restore", deny_non_ff=True)
    ap_ok(erw, ["--first"], "published:", "first publish")
    er_sha = ap_saved(erw)
    er_evil = erw["root"] / "evil clone"
    ap_git("clone", "--quiet", str(erw["remote"]), str(er_evil))
    er_original = ap_edit_line_one(er_evil, erw["log_rel"])
    er_edit = ap_git("rev-parse", "HEAD", cwd=er_evil).stdout.strip()
    (er_evil / erw["log_rel"]).write_bytes(er_original)
    ap_git("commit", "--quiet", "-am", "restore", cwd=er_evil)
    ap_git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=er_evil)
    er_head = ap_remote_head(erw)
    ap_alarm(erw, 7, er_edit, "edit then restore")
    ap_unpublished(erw, er_head, er_sha, "edit then restore")
    record_step(current_step, current_feature, current_entry, True, "a fast-forward commit (accepted even with denyNonFastForwards on) that zeroed line 1 raised ALARM exit 7, and an edit restored in the next commit raised ALARM exit 7 naming the editing commit; nothing was pushed")

    current_step, current_feature, current_entry = "anchor.verify_fresh_clone", "anchor-publish", "scripts/anchor-verify.sh"
    rc, out, err = ap_run("anchor-verify.sh", apw, [], str(apw["remote"]))
    check(rc == 0 and err == "" and out.startswith("anchor-verify: ok"), f"anchor-verify on a clean history failed: {rc}: {out}{err}")
    check(
        "4 commits checked from the root" in out and "3 lines; newest anchored n=4" in out and "claims, not proof of push time" in out,
        f"anchor-verify summary: {out}",
    )
    ap_alarm(erw, 7, er_edit, "anchor-verify on an edited history", script="anchor-verify.sh", remote_arg=str(erw["remote"]))
    record_step(current_step, current_feature, current_entry, True, "anchor-verify on a fresh clone of the clean anchors repo exited 0 (history walked from the root, every published line checked read-only); on the edit-then-restore history it raised ALARM exit 7")

    current_step, current_feature, current_entry = "isolation.working_tree", "init-create-and-idempotent", "stat"
    source_db_after = stat_file(source_db)
    check(
        source_db_after == source_db_before,
        f"working tree DB changed during run: before={source_db_before!r} after={source_db_after!r}",
    )
    record_step(current_step, current_feature, current_entry, True, "source working tree data/crm.db unchanged before and after run")

    overall_passed = True
except _TerminatedError as exc:
    failure_message = str(exc)
    record_step(current_step, current_feature, current_entry, False, failure_message)
except Exception as exc:
    failure_message = str(exc)
    record_step(current_step, current_feature, current_entry, False, failure_message)
finally:
    if real_ext_dir is not None:
        shutil.rmtree(real_ext_dir, ignore_errors=True)
    finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    flush_evidence("PASS" if overall_passed else "FAIL", overall_passed, failure_message, finished_at)

sys.exit(0 if overall_passed else 1)
PY
CHILD_PID=$!
wait "$CHILD_PID"
RC=$?
CHILD_PID=""

EVIDENCE_MD="$EVIDENCE_DIR/evidence.md"
REPORT_RC=0
"$PYTHON_BIN" "$SCRIPT_DIR/evidence_report.py" --evidence-dir "$EVIDENCE_DIR"
REPORT_RC=$?
if [ -f "$EVIDENCE_MD" ]; then
    echo "Evidence report: $EVIDENCE_MD"
else
    echo "Evidence report: not written"
fi

if [ "$RC" -ne 0 ]; then
    exit "$RC"
fi
exit "$REPORT_RC"
