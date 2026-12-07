#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEFAULT_REPO_DIR="$(cd "$SCRIPT_DIR/../../../.." && pwd -P)"
SOURCE_DIR="${1:-$DEFAULT_REPO_DIR}"

if [ ! -d "$SOURCE_DIR" ]; then
    echo "FAIL: source directory does not exist: $SOURCE_DIR" >&2
    exit 1
fi

SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd -P)"

if [ ! -f "$SOURCE_DIR/crm" ] || [ ! -f "$SOURCE_DIR/demo.json" ]; then
    echo "FAIL: source directory must contain crm and demo.json: $SOURCE_DIR" >&2
    exit 1
fi

RUN_STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
if [ -n "${VERIFY_EVIDENCE_DIR:-}" ]; then
    mkdir -p "$VERIFY_EVIDENCE_DIR"
    if [ -n "$(ls -A "$VERIFY_EVIDENCE_DIR")" ]; then
        EVIDENCE_DIR="$(mktemp -d "$VERIFY_EVIDENCE_DIR/run.${RUN_STAMP}.XXXXXX")"
    else
        EVIDENCE_DIR="$VERIFY_EVIDENCE_DIR"
    fi
else
    EVIDENCE_DIR="$(mktemp -d "/tmp/verify-agent-crm-evidence.${RUN_STAMP}.XXXXXX")"
fi

WORK_DIR="$(cd "$(mktemp -d "/tmp/verify-agent-crm-work.${RUN_STAMP}.XXXXXX")" && pwd -P)"
TRANSCRIPT="$EVIDENCE_DIR/transcript.log"
SUMMARY_JSON="$EVIDENCE_DIR/summary.json"
PYTHON_BIN="${VERIFY_PYTHON:-python3}"

cleanup() {
    rm -rf "$WORK_DIR"
    echo "Evidence directory: $EVIDENCE_DIR"
    echo "Transcript file: $TRANSCRIPT"
}
trap cleanup EXIT

cp "$SOURCE_DIR/crm" "$WORK_DIR/crm"
cp "$SOURCE_DIR/demo.json" "$WORK_DIR/demo.json"
chmod +x "$WORK_DIR/crm"

"$PYTHON_BIN" - "$SOURCE_DIR" "$WORK_DIR" "$EVIDENCE_DIR" "$TRANSCRIPT" "$SUMMARY_JSON" <<'PY'
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shlex
import sqlite3
import subprocess
import sys
from typing import Any, Dict, List, Optional, Tuple

source_dir, work_dir, evidence_dir, transcript_path, summary_path = sys.argv[1:6]
utc_re = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")

base_env = os.environ.copy()
base_env.pop("AGENT_CRM_DB", None)
base_env.pop("AGENT_CRM_ACTOR", None)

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
    if argv[0] in ("contact", "note", "followup") and len(argv) > 1 and not argv[1].startswith("-"):
        return f"./crm {argv[0]} {argv[1]}"
    return f"./crm {argv[0]}"


def run_crm(
    step_name: str,
    feature_id: str,
    argv: List[str],
    actor_env: Optional[str] = None,
    db_env: Optional[str] = None,
    expect_json: bool = True,
) -> Tuple[int, Any]:
    env = base_env.copy()
    env_parts: List[str] = []
    if db_env is not None:
        env["AGENT_CRM_DB"] = db_env
        env_parts.append(f"AGENT_CRM_DB={shlex.quote(db_env)}")
    if actor_env is not None:
        env["AGENT_CRM_ACTOR"] = actor_env
        env_parts.append(f"AGENT_CRM_ACTOR={shlex.quote(actor_env)}")

    cmd = ["./crm", *argv]
    entry_point = derive_entry_point(argv)
    prefix = (" ".join(env_parts) + " ") if env_parts else ""
    transcript_lines.append(f"## {step_name} [feature={feature_id}] [entry={entry_point}]")
    transcript_lines.append(f"$ {prefix}{shlex.join(cmd)}")
    flush_evidence("INCOMPLETE", False, "run did not complete")

    try:
        proc = subprocess.run(cmd, cwd=work_dir, env=env, capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired as exc:
        transcript_lines.append("exit_code=TIMEOUT")
        if exc.stdout:
            out_text = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else exc.stdout
            transcript_lines.append(f"stdout={out_text.rstrip()}")
        if exc.stderr:
            err_text = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else exc.stderr
            transcript_lines.append(f"stderr={err_text.rstrip()}")
        flush_evidence("INCOMPLETE", False, f"{step_name} timed out after 30s")
        raise AssertionError(f"{step_name} timed out after 30s") from exc

    transcript_lines.append(f"exit_code={proc.returncode}")
    transcript_lines.append(f"stdout={proc.stdout.rstrip()}")
    if proc.stderr.strip():
        transcript_lines.append(f"stderr={proc.stderr.rstrip()}")
    flush_evidence("INCOMPLETE", False, "run did not complete")

    if not expect_json:
        return proc.returncode, proc.stdout
    return proc.returncode, parse_single_json(proc.stdout, proc.stderr)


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


def record_step(step_name: str, feature_id: str, entry_point: str, passed: bool, detail: str) -> None:
    status = "PASS" if passed else "FAIL"
    transcript_lines.append(f"result={status}: {detail}")
    transcript_lines.append("")
    step_records.append({
        "step": step_name,
        "feature_id": feature_id,
        "entry_point": entry_point,
        "passed": passed,
        "detail": detail,
    })
    flush_evidence("INCOMPLETE", False, "run did not complete")
    print(f"[{status}] {step_name} ({feature_id}): {detail}")


overall_passed = False
failure_message: Optional[str] = None
current_step = "setup"
current_feature = "init-create-and-idempotent"
current_entry = "setup"

try:
    check(sys.version_info >= (3, 9), f"Python 3.9+ required, found {sys.version}")
    seed = json.loads(Path(work_dir, "demo.json").read_text(encoding="utf-8"))
    check(
        isinstance(seed, dict) and all(isinstance(seed.get(k), list) for k in ("contacts", "notes", "followups")),
        "demo.json must contain contacts, notes, and followups lists",
    )
    expected_seed_counts = {
        "contacts": len(seed["contacts"]),
        "notes": len(seed["notes"]),
        "followups": len(seed["followups"]),
    }

    source_db = Path(source_dir) / "data" / "crm.db"
    source_db_before = stat_file(source_db)
    work_db = Path(work_dir) / "data" / "crm.db"
    real_work = os.path.realpath(work_dir)
    real_source = os.path.realpath(source_dir)

    # Phase 1: Pre-init guards, error envelopes, precedence, and help exception.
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

    current_step, current_feature, current_entry = "preinit.help", "help-exception", "./crm --help"
    rc, help_out = run_crm(current_step, current_feature, ["--help"], expect_json=False)
    check(rc == 0 and help_out.startswith("Usage:"), f"expected Usage text on --help, got rc={rc} out={help_out!r}")
    record_step(current_step, current_feature, current_entry, True, "--help exited 0 with plain-text Usage")

    # Phase 2: Initialize isolated DB, verify idempotency, parent dirs, and non-CRM file protection.
    current_step, current_feature, current_entry = "init", "init-create-and-idempotent", "./crm init"
    rc, res = run_crm(current_step, current_feature, ["init"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "init", f"init failed: rc={rc} res={res}")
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

    current_step, current_feature, current_entry = "init.idempotent", "init-create-and-idempotent", "./crm init"
    rc, res = run_crm(current_step, current_feature, ["init"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "init", f"second init failed: rc={rc} res={res}")
    check(res["data"]["created"] is False, f"expected created=false on second init: {res}")
    check(res["data"]["audit_entries"] == 0, f"second init must not add audit entries: {res}")
    record_step(current_step, current_feature, current_entry, True, "second init preserved DB and returned created=false")

    current_step, current_feature, current_entry = "init.parent_dirs", "init-parent-dirs", "./crm init"
    nested_db = Path(work_dir) / "nested" / "deep" / "crm.db"
    rc, res = run_crm(current_step, current_feature, ["init"], db_env=str(nested_db))
    check(rc == 0 and res.get("ok") is True and res["data"]["created"] is True, f"nested init failed: rc={rc} res={res}")
    check(nested_db.is_file(), f"nested parent dirs DB not created: {nested_db}")
    record_step(current_step, current_feature, current_entry, True, "init created missing parent directories for AGENT_CRM_DB")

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

    # Phase 3: Core CRM loop (with trimming, duplicate orgs, 2 notes for ascending order, clock-checked as_of).
    current_step, current_feature, current_entry = "contact.add", "contact-add", "./crm contact add"
    rc, res = run_crm(
        current_step,
        current_feature,
        ["contact", "add", "--kind", "person", "--name", "  Ada Lovelace  ", "--email", "  ada@example.com  "],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.add", f"contact add failed: {res}")
    contact = res["data"]["contact"]
    contact_id = contact["id"]
    check(isinstance(contact_id, int) and contact_id > 0, f"invalid contact id: {contact_id!r}")
    check(contact["kind"] == "person", f"unexpected kind: {contact}")
    check(contact["name"] == "Ada Lovelace", f"name was not trimmed: {contact}")
    check(contact["email"] == "ada@example.com", f"email was not trimmed: {contact}")
    check_utc(contact["created_at"], "contact.created_at")
    check(res["data"]["audit_id"] == 1, f"expected audit_id=1, got {res['data']}")
    record_step(current_step, current_feature, current_entry, True, f"created trimmed contact id={contact_id}, audit_id=1")

    current_step, current_feature, current_entry = "contact.add.duplicates", "contact-add-duplicates", "./crm contact add"
    rc, res1 = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "organization", "--name", "100% Real_Corp"],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res1.get("ok") is True, f"first org add failed: {res1}")
    org1 = res1["data"]["contact"]
    check(org1["email"] is None and res1["data"]["audit_id"] == 2, f"unexpected org1: {res1}")
    rc, res2 = run_crm(
        current_step, current_feature,
        ["contact", "add", "--kind", "organization", "--name", "100% Real_Corp"],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res2.get("ok") is True, f"second org add failed: {res2}")
    org2 = res2["data"]["contact"]
    check(org2["id"] > org1["id"] and org2["email"] is None and res2["data"]["audit_id"] == 3, f"unexpected org2: {res2}")
    record_step(current_step, current_feature, current_entry, True, f"created duplicate orgs ids=[{org1['id']}, {org2['id']}] with email=null")

    current_step, current_feature, current_entry = "note.add.email", "note-add-channel", "./crm note add"
    rc, res = run_crm(
        current_step,
        current_feature,
        ["note", "add", "--contact", str(contact_id), "--channel", "email", "--body", "  Sent v1 project scope.  "],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "note.add", f"note add failed: {res}")
    note1 = res["data"]["note"]
    note1_id = note1["id"]
    check(isinstance(note1_id, int) and note1_id > 0, f"invalid note id: {note1_id!r}")
    check(note1["contact_id"] == contact_id and note1["channel"] == "email", f"unexpected note1: {note1}")
    check(note1["body"] == "Sent v1 project scope.", f"note body not trimmed: {note1}")
    check_utc(note1["created_at"], "note1.created_at")
    check(res["data"]["audit_id"] == 4, f"expected audit_id=4, got {res['data']}")
    record_step(current_step, current_feature, current_entry, True, f"created email note id={note1_id} on contact id={contact_id}")

    current_step, current_feature, current_entry = "note.add.default", "note-add-default", "./crm note add"
    rc, res = run_crm(
        current_step,
        current_feature,
        ["note", "add", "--contact", str(contact_id), "--body", "Follow-up call prep."],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "note.add", f"default note add failed: {res}")
    note2 = res["data"]["note"]
    note2_id = note2["id"]
    check(note2_id > note1_id and note2["channel"] == "note" and note2["body"] == "Follow-up call prep.", f"unexpected note2: {note2}")
    check_utc(note2["created_at"], "note2.created_at")
    check(res["data"]["audit_id"] == 5, f"expected audit_id=5, got {res['data']}")
    record_step(current_step, current_feature, current_entry, True, f"created default-channel note id={note2_id} on contact id={contact_id}")

    current_step, current_feature, current_entry = "followup.add", "followup-add", "./crm followup add"
    today_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    rc, res = run_crm(
        current_step,
        current_feature,
        ["followup", "add", "--contact", str(contact_id), "--summary", "  Review scope reply  ", "--due", today_utc],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.add", f"followup add failed: {res}")
    followup = res["data"]["followup"]
    followup_id = followup["id"]
    check(isinstance(followup_id, int) and followup_id > 0, f"invalid followup id: {followup_id!r}")
    check(followup["contact_id"] == contact_id, f"followup contact_id mismatch: {followup}")
    check(followup["summary"] == "Review scope reply", f"followup summary not trimmed: {followup}")
    check(followup["due_at"] == f"{today_utc}T00:00:00Z", f"unexpected due_at: {followup}")
    check(followup["status"] == "open" and followup["closed_at"] is None, f"unexpected followup status: {followup}")
    check_utc(followup["created_at"], "followup.created_at")
    check(res["data"]["audit_id"] == 6, f"expected audit_id=6, got {res['data']}")
    record_step(current_step, current_feature, current_entry, True, f"created followup id={followup_id} due {followup['due_at']}")

    current_step, current_feature, current_entry = "followup.due.before_close", "followup-due", "./crm followup due"
    before_due = datetime.now(timezone.utc)
    rc, res = run_crm(current_step, current_feature, ["followup", "due"])
    after_due = datetime.now(timezone.utc)
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.due", f"followup due failed: {res}")
    as_of = res["data"]["as_of"]
    as_of_dt = check_utc(as_of, "followup.due.as_of")
    check(
        before_due - timedelta(seconds=5) <= as_of_dt <= after_due + timedelta(seconds=5),
        f"default as_of {as_of} outside helper UTC clock window [{before_due.isoformat()}, {after_due.isoformat()}]",
    )
    due_items = res["data"]["followups"]
    due_ids = [item["id"] for item in due_items]
    expected_seed_due_ids = sorted(
        f["id"] for f in seed["followups"] if f["status"] == "open" and f["due_at"] <= as_of
    )
    expected_seed_excluded_ids = sorted(
        f["id"] for f in seed["followups"] if not (f["status"] == "open" and f["due_at"] <= as_of)
    )
    for sid in expected_seed_due_ids:
        check(sid in due_ids, f"seeded due followup id={sid} missing from due list: {due_ids}")
    for sid in expected_seed_excluded_ids:
        check(sid not in due_ids, f"non-due seeded followup id={sid} leaked into due list: {due_ids}")
    check(followup_id in due_ids, f"new followup id={followup_id} missing from due list: {due_ids}")
    check(
        [(item["due_at"], item["id"]) for item in due_items] == sorted((item["due_at"], item["id"]) for item in due_items),
        f"due list not ordered by (due_at, id): {due_items}",
    )
    new_due_item = next(item for item in due_items if item["id"] == followup_id)
    check(
        new_due_item["contact"] == {"id": contact_id, "kind": "person", "name": "Ada Lovelace"},
        f"embedded contact mismatch in due list: {new_due_item}",
    )
    record_step(current_step, current_feature, current_entry, True, f"due list verified against UTC clock (as_of={as_of}, ids={due_ids})")

    current_step, current_feature, current_entry = "followup.due.date_only_as_of", "followup-due", "./crm followup due"
    rc, res = run_crm(current_step, current_feature, ["followup", "due", "--as-of", "2025-03-15"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.due", f"date-only --as-of failed: {res}")
    check(res["data"]["as_of"] == "2025-03-15T23:59:59Z", f"date-only --as-of did not normalize to 23:59:59Z: {res['data']}")
    cutoff_ids = [item["id"] for item in res["data"]["followups"]]
    check(1 in cutoff_ids and 2 not in cutoff_ids, f"date-only --as-of returned unexpected IDs: {cutoff_ids}")
    record_step(current_step, current_feature, current_entry, True, "date-only --as-of normalized to 23:59:59Z and included ID 1 only")

    current_step, current_feature, current_entry = "contact.show.before_close", "contact-show", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(contact_id)])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.show", f"contact show failed: {res}")
    check(res["data"]["contact"] == contact, f"contact show record mismatch: {res['data']['contact']}")
    check([n["id"] for n in res["data"]["notes"]] == [note1_id, note2_id], f"notes not ordered ascending [{note1_id}, {note2_id}]: {res['data']['notes']}")
    check([f["id"] for f in res["data"]["followups"]] == [followup_id], f"unexpected followups: {res['data']['followups']}")
    check(res["data"]["followups"][0]["status"] == "open", f"expected open followup before close: {res['data']['followups']}")
    record_step(current_step, current_feature, current_entry, True, f"contact id={contact_id} shows ascending notes [{note1_id}, {note2_id}] and open followup id={followup_id}")

    current_step, current_feature, current_entry = "followup.close", "followup-close", "./crm followup close"
    rc, res = run_crm(
        current_step,
        current_feature,
        ["followup", "close", str(followup_id), "--actor", "triage-agent"],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.close", f"followup close failed: {res}")
    closed_followup = res["data"]["followup"]
    check(closed_followup["id"] == followup_id and closed_followup["status"] == "closed", f"unexpected closed followup: {closed_followup}")
    check_utc(closed_followup["closed_at"], "followup.closed_at")
    check(res["data"]["audit_id"] == 7, f"expected audit_id=7, got {res['data']}")
    closed_at = closed_followup["closed_at"]
    record_step(current_step, current_feature, current_entry, True, f"closed followup id={followup_id} at {closed_at} as triage-agent")

    current_step, current_feature, current_entry = "followup.due.after_close", "followup-due", "./crm followup due"
    rc, res = run_crm(current_step, current_feature, ["followup", "due"])
    check(rc == 0 and res.get("ok") is True, f"followup due after close failed: {res}")
    due_after_ids = [item["id"] for item in res["data"]["followups"]]
    check(followup_id not in due_after_ids, f"closed followup id={followup_id} still in due list: {due_after_ids}")
    for sid in expected_seed_due_ids:
        check(sid in due_after_ids, f"seeded due followup id={sid} disappeared after closing {followup_id}: {due_after_ids}")
    record_step(current_step, current_feature, current_entry, True, f"closed followup id={followup_id} removed from due list")

    current_step, current_feature, current_entry = "contact.show.after_close", "contact-show", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", str(contact_id)])
    check(rc == 0 and res.get("ok") is True, f"contact show after close failed: {res}")
    persisted_followups = res["data"]["followups"]
    check(
        len(persisted_followups) == 1
        and persisted_followups[0]["status"] == "closed"
        and persisted_followups[0]["closed_at"] == closed_at,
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

    # Phase 4: List and filter checks.
    current_step, current_feature, current_entry = "contact.list.all", "contact-list", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.list", f"contact list failed: {res}")
    all_contacts = res["data"]["contacts"]
    all_ids = [c["id"] for c in all_contacts]
    check(len(all_contacts) == expected_seed_counts["contacts"] + 3, f"expected {expected_seed_counts['contacts'] + 3} contacts, got {len(all_contacts)}")
    check(all_ids == sorted(all_ids), f"contact list not sorted ascending: {all_ids}")
    check(contact_id in all_ids and org1["id"] in all_ids and org2["id"] in all_ids, f"added contacts missing from contact list: {all_ids}")
    record_step(current_step, current_feature, current_entry, True, f"contact list returned {len(all_contacts)} contacts in ascending id order")

    current_step, current_feature, current_entry = "contact.list.filter", "contact-list", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--name", "100% real_"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.list", f"contact list filter failed: {res}")
    filtered_contacts = res["data"]["contacts"]
    check([c["id"] for c in filtered_contacts] == [org1["id"], org2["id"]], f"literal substring filter mismatch: {filtered_contacts}")
    record_step(current_step, current_feature, current_entry, True, "contact list --name matched literal % and _ case-insensitively")

    current_step, current_feature, current_entry = "contact.list.limit", "contact-list", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "2"])
    check(rc == 0 and res.get("ok") is True, f"contact list --limit 2 failed: {res}")
    check([c["id"] for c in res["data"]["contacts"]] == [1, 2], f"contact list --limit 2 mismatch: {res['data']['contacts']}")
    record_step(current_step, current_feature, current_entry, True, "contact list --limit 2 returned IDs [1, 2]")

    # Phase 5: Error envelopes and guard checks on initialized DB.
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

    current_step, current_feature, current_entry = "guard.invalid_channel", "note-add-channel", "./crm note add"
    rc, res = run_crm(
        current_step, current_feature,
        ["note", "add", "--contact", str(contact_id), "--channel", "sms", "--body", "Bad channel"],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 2, "invalid_args", "note.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "invalid --channel exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.not_found_contact", "note-add-missing-contact", "./crm note add"
    rc, res = run_crm(
        current_step, current_feature,
        ["note", "add", "--contact", "9999", "--body", "Orphan note"],
        actor_env="outreach-agent",
    )
    check_error(rc, res, 1, "not_found", "note.add", current_step)
    record_step(current_step, current_feature, current_entry, True, "note add for missing contact exited 1 with not_found")

    current_step, current_feature, current_entry = "guard.not_found_show", "contact-show", "./crm contact show"
    rc, res = run_crm(current_step, current_feature, ["contact", "show", "9999"])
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
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--actor", "a"])
    check_error(rc, res, 2, "invalid_args", "contact.list", current_step)
    record_step(current_step, current_feature, current_entry, True, "--actor on read command exited 2 with invalid_args")

    current_step, current_feature, current_entry = "guard.limit_bounds", "error-exit-mapping", "./crm contact list"
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "501"])
    check_error(rc, res, 2, "invalid_args", "contact.list", "contact list --limit 501")
    rc, res = run_crm(current_step, current_feature, ["contact", "list", "--limit", "0"])
    check_error(rc, res, 2, "invalid_args", "contact.list", "contact list --limit 0")
    rc, res = run_crm(current_step, current_feature, ["audit", "--limit", "501"])
    check_error(rc, res, 2, "invalid_args", "audit", "audit --limit 501")
    record_step(current_step, current_feature, current_entry, True, "out-of-range --limit (0, 501) exited 2 with invalid_args")

    # Phase 6: Audit trail verification (all actions, changes payloads, zero failed-write entries, --by exact match, --limit).
    current_step, current_feature, current_entry = "audit.all", "audit-write-attribution", "./crm audit"
    rc, res = run_crm(current_step, current_feature, ["audit"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "audit", f"audit failed: {res}")
    entries = res["data"]["entries"]
    check(len(entries) == 7, f"expected exactly 7 audit entries (0 from failed writes), got {len(entries)}: {entries}")
    check([e["id"] for e in entries] == [7, 6, 5, 4, 3, 2, 1], f"audit entries not newest-first [7..1]: {entries}")
    expected_audit = [
        ("triage-agent", "followup.close", "followup", followup_id, {"status": {"from": "open", "to": "closed"}, "closed_at": {"from": None, "to": closed_at}}),
        ("outreach-agent", "followup.add", "followup", followup_id, followup),
        ("outreach-agent", "note.add", "note", note2_id, note2),
        ("outreach-agent", "note.add", "note", note1_id, note1),
        ("outreach-agent", "contact.add", "contact", org2["id"], org2),
        ("outreach-agent", "contact.add", "contact", org1["id"], org1),
        ("outreach-agent", "contact.add", "contact", contact_id, contact),
    ]
    for entry, (exp_actor, exp_action, exp_type, exp_id, exp_changes) in zip(entries, expected_audit):
        check(entry["actor"] == exp_actor, f"audit actor mismatch for {exp_action}: {entry}")
        check(entry["action"] == exp_action, f"audit action mismatch: {entry}")
        check(entry["entity_type"] == exp_type, f"audit entity_type mismatch: {entry}")
        check(entry["entity_id"] == exp_id, f"audit entity_id mismatch: {entry}")
        check(entry["changes"] == exp_changes, f"audit changes mismatch for {exp_action}: got {entry['changes']!r}, expected {exp_changes!r}")
        check_utc(entry["created_at"], f"audit[{entry['id']}].created_at")
    record_step(current_step, current_feature, current_entry, True, "verified 7 audit entries with exact actors, entity IDs, changes payloads, and zero failed-write entries")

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
    check([e["id"] for e in res["data"]["entries"]] == [7, 6], f"audit --limit 2 mismatch: {res['data']['entries']}")
    record_step(current_step, current_feature, current_entry, True, "audit --limit 2 returned IDs [7, 6]")

    # Phase 7: Reset safety guards and reset execution.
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
    rc, res = run_crm(current_step, current_feature, ["reset", "--yes", "--actor", "triage-agent"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "reset", f"reset failed: {res}")
    reset_data = res["data"]
    for key, count in expected_seed_counts.items():
        check(reset_data[key] == count, f"reset {key}={reset_data[key]}, expected {count}")
    check(reset_data["audit_entries"] == 1 and reset_data["audit_id"] == 1, f"unexpected reset audit counts: {reset_data}")
    record_step(current_step, current_feature, current_entry, True, f"reset reloaded demo counts {expected_seed_counts} with audit_id=1")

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
        and re0["changes"] == expected_seed_counts,
        f"unexpected reset audit entry: {re0}",
    )
    record_step(current_step, current_feature, current_entry, True, "audit after reset contains only the reset database entry")

    # Phase 8: Working tree isolation post-check.
    current_step, current_feature, current_entry = "isolation.working_tree", "init-create-and-idempotent", "stat"
    source_db_after = stat_file(source_db)
    check(
        source_db_after == source_db_before,
        f"working tree DB changed during run: before={source_db_before!r} after={source_db_after!r}",
    )
    record_step(current_step, current_feature, current_entry, True, "source working tree data/crm.db unchanged before and after run")

    overall_passed = True
except Exception as exc:
    failure_message = str(exc)
    record_step(current_step, current_feature, current_entry, False, failure_message)
finally:
    finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    flush_evidence("PASS" if overall_passed else "FAIL", overall_passed, failure_message, finished_at)

sys.exit(0 if overall_passed else 1)
PY
