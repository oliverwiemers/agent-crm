#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO_DIR="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
SOURCE_DIR="${1:-$DEFAULT_REPO_DIR}"

if [ ! -d "$SOURCE_DIR" ]; then
	echo "FAIL: source directory does not exist: $SOURCE_DIR" >&2
	exit 1
fi

SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd)"

if [ ! -f "$SOURCE_DIR/crm" ] || [ ! -f "$SOURCE_DIR/demo.json" ]; then
	echo "FAIL: source directory must contain crm and demo.json: $SOURCE_DIR" >&2
	exit 1
fi

RUN_STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
if [ -n "${VERIFY_EVIDENCE_DIR:-}" ]; then
	EVIDENCE_DIR="$VERIFY_EVIDENCE_DIR"
	mkdir -p "$EVIDENCE_DIR"
else
	EVIDENCE_DIR="$(mktemp -d "/tmp/verify-agent-crm-evidence.${RUN_STAMP}.XXXXXX")"
fi

WORK_DIR="$(mktemp -d "/tmp/verify-agent-crm-work.${RUN_STAMP}.XXXXXX")"
TRANSCRIPT="$EVIDENCE_DIR/transcript.log"
SUMMARY_JSON="$EVIDENCE_DIR/summary.json"

cleanup() {
	rm -rf "$WORK_DIR"
	echo "Evidence directory: $EVIDENCE_DIR"
	echo "Transcript file: $TRANSCRIPT"
}
trap cleanup EXIT

cp "$SOURCE_DIR/crm" "$WORK_DIR/crm"
cp "$SOURCE_DIR/demo.json" "$WORK_DIR/demo.json"
chmod +x "$WORK_DIR/crm"

python3 - "$SOURCE_DIR" "$WORK_DIR" "$EVIDENCE_DIR" "$TRANSCRIPT" "$SUMMARY_JSON" <<'PY'
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

source_dir, work_dir, evidence_dir, transcript_path, summary_path = sys.argv[1:6]
utc_re = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")

assert sys.version_info >= (3, 9), f"Python 3.9+ required, found {sys.version}"

seed = json.loads(Path(work_dir, "demo.json").read_text(encoding="utf-8"))
expected_seed_counts = {
    "contacts": len(seed["contacts"]),
    "notes": len(seed["notes"]),
    "followups": len(seed["followups"]),
}

base_env = os.environ.copy()
base_env.pop("AGENT_CRM_DB", None)
base_env.pop("AGENT_CRM_ACTOR", None)

transcript_lines: List[str] = [
    f"# agent-crm verification transcript",
    f"source_dir={source_dir}",
    f"work_dir={work_dir}",
    f"evidence_dir={evidence_dir}",
    f"started_at={datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}",
    "",
]
step_records: List[Dict[str, Any]] = []


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def check_utc(value: Any, label: str) -> None:
    check(isinstance(value, str) and bool(utc_re.fullmatch(value)), f"{label} must be UTC ISO-8601, got {value!r}")


def parse_single_json(stdout: str, stderr: str) -> Dict[str, Any]:
    lines = [line for line in stdout.splitlines() if line.strip()]
    check(len(lines) == 1, f"expected 1 JSON line on stdout, got {len(lines)}: {stdout!r} (stderr={stderr!r})")
    payload = json.loads(lines[0])
    check(isinstance(payload, dict), f"expected JSON object, got {type(payload).__name__}")
    return payload


def run_crm(
    step_name: str,
    argv: List[str],
    actor_env: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    env = base_env.copy()
    if actor_env is not None:
        env["AGENT_CRM_ACTOR"] = actor_env

    cmd = ["./crm", *argv]
    proc = subprocess.run(cmd, cwd=work_dir, env=env, capture_output=True, text=True)

    env_prefix = f"AGENT_CRM_ACTOR={actor_env} " if actor_env is not None else ""
    transcript_lines.append(f"## {step_name}")
    transcript_lines.append(f"$ {env_prefix}{' '.join(cmd)}")
    transcript_lines.append(f"exit_code={proc.returncode}")
    transcript_lines.append(f"stdout={proc.stdout.rstrip()}")
    if proc.stderr.strip():
        transcript_lines.append(f"stderr={proc.stderr.rstrip()}")

    payload = parse_single_json(proc.stdout, proc.stderr)
    return proc.returncode, payload


def record_step(step_name: str, passed: bool, detail: str) -> None:
    status = "PASS" if passed else "FAIL"
    transcript_lines.append(f"result={status}: {detail}")
    transcript_lines.append("")
    step_records.append({"step": step_name, "passed": passed, "detail": detail})
    print(f"[{status}] {step_name}: {detail}")


overall_passed = False
failure_message: Optional[str] = None
current_step = "setup"

try:
    # 0. Initialize fresh temp copy DB from demo.json and confirm isolation.
    current_step = "init"
    rc, res = run_crm(current_step, ["init"])
    check(rc == 0, f"init exited {rc}: {res}")
    check(res.get("ok") is True and res.get("command") == "init", f"unexpected init envelope: {res}")
    init_data = res["data"]
    real_db = os.path.realpath(init_data["db_path"])
    real_work = os.path.realpath(work_dir)
    real_source = os.path.realpath(source_dir)
    check(real_db.startswith(real_work + os.sep), f"db_path escaped work_dir: {real_db}")
    check(not real_db.startswith(real_source + os.sep), f"db_path points inside source_dir: {real_db}")
    check(init_data["created"] is True, f"expected created=true, got {init_data}")
    for key, count in expected_seed_counts.items():
        check(init_data[key] == count, f"expected {key}={count}, got {init_data[key]}")
    check(init_data["audit_entries"] == 0, f"expected 0 audit entries after init, got {init_data['audit_entries']}")
    record_step(current_step, True, f"created isolated DB at {real_db} with demo counts {expected_seed_counts}")

    # 0b. Confirm init is idempotent (read-only doctor check on existing DB).
    current_step = "init.idempotent"
    rc, res = run_crm(current_step, ["init"])
    check(rc == 0 and res.get("ok") is True, f"second init failed: rc={rc} res={res}")
    check(res["data"]["created"] is False, f"expected created=false on second init: {res}")
    check(res["data"]["audit_entries"] == 0, f"second init must not add audit entries: {res}")
    record_step(current_step, True, "second init preserved DB and returned created=false")

    # 1. Add a contact using AGENT_CRM_ACTOR.
    current_step = "contact.add"
    rc, res = run_crm(
        current_step,
        ["contact", "add", "--kind", "person", "--name", "Ada Lovelace", "--email", "ada@example.com"],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.add", f"contact add failed: {res}")
    contact = res["data"]["contact"]
    contact_id = contact["id"]
    check(isinstance(contact_id, int) and contact_id > 0, f"invalid contact id: {contact_id!r}")
    check(contact["kind"] == "person", f"unexpected kind: {contact}")
    check(contact["name"] == "Ada Lovelace", f"unexpected name: {contact}")
    check(contact["email"] == "ada@example.com", f"unexpected email: {contact}")
    check_utc(contact["created_at"], "contact.created_at")
    check(res["data"]["audit_id"] == 1, f"expected audit_id=1, got {res['data']}")
    record_step(current_step, True, f"created contact id={contact_id}, audit_id={res['data']['audit_id']}")

    # 2. Log a note on the new contact.
    current_step = "note.add"
    rc, res = run_crm(
        current_step,
        ["note", "add", "--contact", str(contact_id), "--channel", "email", "--body", "Sent v1 project scope."],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "note.add", f"note add failed: {res}")
    note = res["data"]["note"]
    note_id = note["id"]
    check(isinstance(note_id, int) and note_id > 0, f"invalid note id: {note_id!r}")
    check(note["contact_id"] == contact_id, f"note contact_id mismatch: {note}")
    check(note["channel"] == "email", f"unexpected channel: {note}")
    check(note["body"] == "Sent v1 project scope.", f"unexpected body: {note}")
    check_utc(note["created_at"], "note.created_at")
    check(res["data"]["audit_id"] == 2, f"expected audit_id=2, got {res['data']}")
    record_step(current_step, True, f"created note id={note_id} on contact id={contact_id}")

    # 3. Add a follow-up due today in UTC.
    current_step = "followup.add"
    today_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    rc, res = run_crm(
        current_step,
        ["followup", "add", "--contact", str(contact_id), "--summary", "Review scope reply", "--due", today_utc],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.add", f"followup add failed: {res}")
    followup = res["data"]["followup"]
    followup_id = followup["id"]
    check(isinstance(followup_id, int) and followup_id > 0, f"invalid followup id: {followup_id!r}")
    check(followup["contact_id"] == contact_id, f"followup contact_id mismatch: {followup}")
    check(followup["summary"] == "Review scope reply", f"unexpected summary: {followup}")
    check(followup["due_at"] == f"{today_utc}T00:00:00Z", f"unexpected due_at: {followup}")
    check(followup["status"] == "open", f"expected status=open: {followup}")
    check(followup["closed_at"] is None, f"expected closed_at=null: {followup}")
    check_utc(followup["created_at"], "followup.created_at")
    check(res["data"]["audit_id"] == 3, f"expected audit_id=3, got {res['data']}")
    record_step(current_step, True, f"created followup id={followup_id} due {followup['due_at']}")

    # 4a. List open follow-ups due now.
    current_step = "followup.due.before_close"
    rc, res = run_crm(current_step, ["followup", "due"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.due", f"followup due failed: {res}")
    as_of = res["data"]["as_of"]
    check_utc(as_of, "followup.due.as_of")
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
    record_step(current_step, True, f"due list contains ids={due_ids} (as_of={as_of})")

    # 4b. Inspect the contact with its notes and follow-ups.
    current_step = "contact.show.before_close"
    rc, res = run_crm(current_step, ["contact", "show", str(contact_id)])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "contact.show", f"contact show failed: {res}")
    check(res["data"]["contact"] == contact, f"contact show record mismatch: {res['data']['contact']}")
    check([n["id"] for n in res["data"]["notes"]] == [note_id], f"unexpected notes: {res['data']['notes']}")
    check([f["id"] for f in res["data"]["followups"]] == [followup_id], f"unexpected followups: {res['data']['followups']}")
    check(res["data"]["followups"][0]["status"] == "open", f"expected open followup before close: {res['data']['followups']}")
    record_step(current_step, True, f"contact id={contact_id} shows note id={note_id} and open followup id={followup_id}")

    # 5. Close the follow-up with --actor overriding AGENT_CRM_ACTOR.
    current_step = "followup.close"
    rc, res = run_crm(
        current_step,
        ["followup", "close", str(followup_id), "--actor", "triage-agent"],
        actor_env="outreach-agent",
    )
    check(rc == 0 and res.get("ok") is True and res.get("command") == "followup.close", f"followup close failed: {res}")
    closed_followup = res["data"]["followup"]
    check(closed_followup["id"] == followup_id, f"closed followup id mismatch: {closed_followup}")
    check(closed_followup["status"] == "closed", f"expected status=closed, got {closed_followup}")
    check_utc(closed_followup["closed_at"], "followup.closed_at")
    check(res["data"]["audit_id"] == 4, f"expected audit_id=4, got {res['data']}")
    closed_at = closed_followup["closed_at"]
    record_step(current_step, True, f"closed followup id={followup_id} at {closed_at} as triage-agent")

    # 6. Confirm closed follow-up leaves the due list while seeded overdue items stay.
    current_step = "followup.due.after_close"
    rc, res = run_crm(current_step, ["followup", "due"])
    check(rc == 0 and res.get("ok") is True, f"followup due after close failed: {res}")
    due_after_ids = [item["id"] for item in res["data"]["followups"]]
    check(followup_id not in due_after_ids, f"closed followup id={followup_id} still in due list: {due_after_ids}")
    for sid in expected_seed_due_ids:
        check(sid in due_after_ids, f"seeded due followup id={sid} disappeared after closing {followup_id}: {due_after_ids}")
    record_step(current_step, True, f"closed followup id={followup_id} removed from due list (remaining ids={due_after_ids})")

    # 7. Confirm persisted closed status via contact show.
    current_step = "contact.show.after_close"
    rc, res = run_crm(current_step, ["contact", "show", str(contact_id)])
    check(rc == 0 and res.get("ok") is True, f"contact show after close failed: {res}")
    persisted_followups = res["data"]["followups"]
    check(len(persisted_followups) == 1, f"expected 1 followup on contact, got {persisted_followups}")
    check(
        persisted_followups[0]["status"] == "closed" and persisted_followups[0]["closed_at"] == closed_at,
        f"followup close did not persist in DB: {persisted_followups[0]}",
    )
    record_step(current_step, True, f"contact show confirmed persisted status=closed and closed_at={closed_at}")

    # 8. Verify full audit trail actors, actions, entity IDs, and --by filter.
    current_step = "audit"
    rc, res = run_crm(current_step, ["audit"])
    check(rc == 0 and res.get("ok") is True and res.get("command") == "audit", f"audit failed: {res}")
    entries = res["data"]["entries"]
    check(len(entries) == 4, f"expected 4 audit entries, got {len(entries)}: {entries}")
    check([e["id"] for e in entries] == [4, 3, 2, 1], f"audit entries not newest-first [4,3,2,1]: {entries}")
    expected_audit = [
        ("triage-agent", "followup.close", "followup", followup_id),
        ("outreach-agent", "followup.add", "followup", followup_id),
        ("outreach-agent", "note.add", "note", note_id),
        ("outreach-agent", "contact.add", "contact", contact_id),
    ]
    for entry, (exp_actor, exp_action, exp_type, exp_id) in zip(entries, expected_audit):
        check(entry["actor"] == exp_actor, f"audit actor mismatch for {exp_action}: {entry}")
        check(entry["action"] == exp_action, f"audit action mismatch: {entry}")
        check(entry["entity_type"] == exp_type, f"audit entity_type mismatch: {entry}")
        check(entry["entity_id"] == exp_id, f"audit entity_id mismatch: {entry}")
        check_utc(entry["created_at"], f"audit[{entry['id']}].created_at")
    check(
        entries[0]["changes"] == {"status": {"from": "open", "to": "closed"}, "closed_at": {"from": None, "to": closed_at}},
        f"followup.close audit changes mismatch: {entries[0]['changes']}",
    )
    record_step(current_step, True, "verified 4 audit entries with actors triage-agent and outreach-agent")

    current_step = "audit.by_actor"
    rc, res = run_crm(current_step, ["audit", "--by", "triage-agent"])
    check(rc == 0 and res.get("ok") is True, f"audit --by failed: {res}")
    filtered = res["data"]["entries"]
    check(
        len(filtered) == 1 and filtered[0]["actor"] == "triage-agent" and filtered[0]["action"] == "followup.close",
        f"unexpected filtered audit entries: {filtered}",
    )
    record_step(current_step, True, "audit --by triage-agent returned only followup.close entry")

    overall_passed = True
except Exception as exc:
    failure_message = str(exc)
    record_step(current_step, False, failure_message)
finally:
    finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    transcript_lines.append(f"finished_at={finished_at}")
    transcript_lines.append(f"overall={'PASS' if overall_passed else 'FAIL'}")
    Path(transcript_path).write_text("\n".join(transcript_lines) + "\n", encoding="utf-8")
    summary = {
        "passed": overall_passed,
        "failure": failure_message,
        "source_dir": source_dir,
        "evidence_dir": evidence_dir,
        "transcript": transcript_path,
        "finished_at": finished_at,
        "steps": step_records,
    }
    Path(summary_path).write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

sys.exit(0 if overall_passed else 1)
PY
