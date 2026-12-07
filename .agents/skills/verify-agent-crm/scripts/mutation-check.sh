#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEFAULT_REPO_DIR="$(cd "$SCRIPT_DIR/../../../.." && pwd -P)"
SOURCE_DIR="${1:-$DEFAULT_REPO_DIR}"
VERIFY_SCRIPT="$SCRIPT_DIR/verify-loop.sh"

if [ ! -d "$SOURCE_DIR" ]; then
    echo "FAIL: source directory does not exist: $SOURCE_DIR" >&2
    exit 1
fi

SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd -P)"
if [ ! -f "$SOURCE_DIR/crm" ] || [ ! -f "$SOURCE_DIR/demo.json" ]; then
    echo "FAIL: source directory must contain crm and demo.json: $SOURCE_DIR" >&2
    exit 1
fi

PYTHON_BIN="${VERIFY_PYTHON:-python3}"

"$PYTHON_BIN" - "$SOURCE_DIR" "$VERIFY_SCRIPT" <<'PY'
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
from typing import Callable, List, Tuple

source_dir = Path(sys.argv[1])
verify_script = Path(sys.argv[2])


def replace_once(src: str, old: str, new: str) -> str:
    count = src.count(old)
    if count != 1:
        raise RuntimeError(f"Expected 1 occurrence of patch target, found {count}: {old!r}")
    return src.replace(old, new, 1)


def mut_writes_no_actor(src: str) -> str:
    return replace_once(
        src,
        '    if not env_actor:\n        raise CrmError("missing_actor", "Provide --actor or set AGENT_CRM_ACTOR.")\n    return env_actor',
        '    if not env_actor:\n        return "anonymous"\n    return env_actor',
    )


def mut_errors_exit_zero(src: str) -> str:
    return replace_once(
        src,
        "    return ERROR_EXIT_CODES[code]",
        "    return 0",
    )


def mut_reset_without_yes(src: str) -> str:
    return replace_once(
        src,
        '{"--yes": FlagSpec("yes", required=True, takes_value=False), "--actor": ACTOR_FLAG}',
        '{"--yes": FlagSpec("yes", required=False, takes_value=False), "--actor": ACTOR_FLAG}',
    )


def mut_read_creates_db_before_init(src: str) -> str:
    return replace_once(
        src,
        '    if db_file_state(db_path) == "absent":\n        raise CrmError("db_error", f"Database does not exist. Run \'./crm init\' first: {db_path}")',
        '    if db_file_state(db_path) == "absent":\n        seed_db(db_path)',
    )


def mut_contact_list_empty(src: str) -> str:
    return replace_once(
        src,
        '    return {"contacts": [dict(row) for row in rows]}',
        '    return {"contacts": []}',
    )


def mut_audit_by_substring(src: str) -> str:
    return replace_once(
        src,
        '            sql += " WHERE actor = ?"',
        '            sql += " WHERE instr(actor, ?) > 0"',
    )


def mut_close_twice_allowed(src: str) -> str:
    return replace_once(
        src,
        '        if row["status"] == "closed":\n            raise CrmError("already_closed", f"Follow-up {followup_id} is already closed.")',
        '        pass',
    )


def mut_no_trimming(src: str) -> str:
    return replace_once(
        src,
        "    trimmed = check_utf8(raw, label).strip()",
        "    trimmed = check_utf8(raw, label)",
    )


def mut_abbreviated_flags_accepted(src: str) -> str:
    return replace_once(
        src,
        '            flag_spec = spec.flags.get(token)\n            if flag_spec is None:\n                raise CrmError("invalid_args", f"Unknown flag: {token}")',
        '            flag_spec = spec.flags.get(token)\n            if flag_spec is None:\n                matches = [k for k in spec.flags if k.startswith(token)]\n                if len(matches) == 1:\n                    token = matches[0]\n                    flag_spec = spec.flags[token]\n                else:\n                    raise CrmError("invalid_args", f"Unknown flag: {token}")',
    )


def mut_equals_flags_accepted(src: str) -> str:
    return replace_once(
        src,
        '        if token.startswith("--"):\n            flag_spec = spec.flags.get(token)',
        '        if token.startswith("--"):\n            eq_val = None\n            if "=" in token:\n                token, eq_val = token.split("=", 1)\n            flag_spec = spec.flags.get(token)',
    ).replace(
        '            if flag_spec.takes_value:\n                if idx + 1 >= len(tokens):\n                    raise CrmError("invalid_args", f"Missing value for {token}.")\n                raw_flags[token] = tokens[idx + 1]\n                idx += 2',
        '            if flag_spec.takes_value:\n                if eq_val is not None:\n                    raw_flags[token] = eq_val\n                    idx += 1\n                else:\n                    if idx + 1 >= len(tokens):\n                        raise CrmError("invalid_args", f"Missing value for {token}.")\n                    raw_flags[token] = tokens[idx + 1]\n                    idx += 2',
        1,
    )


def mut_invalid_channel_accepted(src: str) -> str:
    src = replace_once(
        src,
        "        channel TEXT NOT NULL CHECK (channel IN ('note', 'call', 'email', 'meeting')),",
        "        channel TEXT NOT NULL,",
    )
    return replace_once(
        src,
        '"--channel": FlagSpec("channel", parse_choice(VALID_CHANNELS), default="note"),',
        '"--channel": FlagSpec("channel", parse_text, default="note"),',
    )


def mut_limit_cap_removed(src: str) -> str:
    return replace_once(
        src,
        "    if not BASE10_INT_RE.fullmatch(raw) or not digits or len(digits) > 3 or int(digits) > 500:",
        "    if not BASE10_INT_RE.fullmatch(raw) or not digits:",
    )


def mut_date_only_as_of_midnight(src: str) -> str:
    return replace_once(
        src,
        '{"--as-of": FlagSpec("as_of", parse_timestamp("T23:59:59Z"))}',
        '{"--as-of": FlagSpec("as_of", parse_timestamp("T00:00:00Z"))}',
    )


def mut_empty_changes_contact_add(src: str) -> str:
    return replace_once(
        src,
        'audit_id = insert_audit_entry(conn, actor, "contact.add", "contact", contact["id"], contact, created_at)',
        'audit_id = insert_audit_entry(conn, actor, "contact.add", "contact", contact["id"], {}, created_at)',
    )


def mut_notes_ordered_desc(src: str) -> str:
    return replace_once(
        src,
        '"SELECT id, contact_id, channel, body, created_at FROM notes WHERE contact_id = ? ORDER BY id ASC",',
        '"SELECT id, contact_id, channel, body, created_at FROM notes WHERE contact_id = ? ORDER BY id DESC",',
    )


def mut_blank_lines_stdout(src: str) -> str:
    return replace_once(
        src,
        "    print(output)",
        '    print("\\n" + output + "\\n")',
    )


def mut_default_as_of_hardcoded(src: str) -> str:
    return replace_once(
        src,
        '    as_of = args["as_of"] if args["as_of"] is not None else now_utc()',
        '    as_of = args["as_of"] if args["as_of"] is not None else "2028-01-01T00:00:00Z"',
    )


def mut_close_not_persisted(src: str) -> str:
    return replace_once(
        src,
        '        conn.execute("UPDATE followups SET status = \'closed\', closed_at = ? WHERE id = ?", (closed_at, followup_id))',
        "        pass",
    )


def mut_actor_override_ignored(src: str) -> str:
    return replace_once(
        src,
        'def resolve_actor(raw_flags: Dict[str, Any]) -> str:\n    if "--actor" in raw_flags:',
        'def resolve_actor(raw_flags: Dict[str, Any]) -> str:\n    env_first = check_utf8(os.environ.get("AGENT_CRM_ACTOR", ""), "AGENT_CRM_ACTOR").strip()\n    if env_first:\n        return env_first\n    if "--actor" in raw_flags:',
    )


def mut_followup_due_ignores_status(src: str) -> str:
    return replace_once(
        src,
        '"WHERE f.status = \'open\' AND f.due_at <= ? ORDER BY f.due_at ASC, f.id ASC",',
        '"WHERE f.due_at <= ? ORDER BY f.due_at ASC, f.id ASC",',
    )


def mut_stdout_noise(src: str) -> str:
    return replace_once(
        src,
        "    print(output)",
        '    print("debug noise")\n    print(output)',
    )


def mut_wrong_audit_entity_id(src: str) -> str:
    return replace_once(
        src,
        'audit_id = insert_audit_entry(conn, actor, "contact.add", "contact", contact["id"], contact, created_at)',
        'audit_id = insert_audit_entry(conn, actor, "contact.add", "contact", 999, contact, created_at)',
    )


MUTANTS: List[Tuple[str, str, Callable[[str], str]]] = [
    # 17 previously passed-green mutants from review-verify.txt
    ("previously-missed", "writes_accepted_without_actor", mut_writes_no_actor),
    ("previously-missed", "every_error_exits_0", mut_errors_exit_zero),
    ("previously-missed", "reset_without_yes", mut_reset_without_yes),
    ("previously-missed", "read_creates_db_before_init", mut_read_creates_db_before_init),
    ("previously-missed", "contact_list_returns_empty", mut_contact_list_empty),
    ("previously-missed", "audit_by_substring_match", mut_audit_by_substring),
    ("previously-missed", "closing_twice_allowed", mut_close_twice_allowed),
    ("previously-missed", "no_text_trimming", mut_no_trimming),
    ("previously-missed", "abbreviated_flags_accepted", mut_abbreviated_flags_accepted),
    ("previously-missed", "equals_flag_syntax_accepted", mut_equals_flags_accepted),
    ("previously-missed", "invalid_channel_accepted", mut_invalid_channel_accepted),
    ("previously-missed", "limit_cap_removed", mut_limit_cap_removed),
    ("previously-missed", "date_only_as_of_midnight", mut_date_only_as_of_midnight),
    ("previously-missed", "empty_changes_on_contact_add", mut_empty_changes_contact_add),
    ("previously-missed", "notes_ordered_descending", mut_notes_ordered_desc),
    ("previously-missed", "blank_lines_on_stdout", mut_blank_lines_stdout),
    ("previously-missed", "default_as_of_hardcoded", mut_default_as_of_hardcoded),
    # 5 originally caught mutants from review-verify.txt
    ("originally-caught", "close_not_persisted", mut_close_not_persisted),
    ("originally-caught", "actor_override_ignored", mut_actor_override_ignored),
    ("originally-caught", "followup_due_ignores_status", mut_followup_due_ignores_status),
    ("originally-caught", "stdout_noise", mut_stdout_noise),
    ("originally-caught", "wrong_audit_entity_id", mut_wrong_audit_entity_id),
]

orig_crm = (source_dir / "crm").read_text(encoding="utf-8")
orig_demo = (source_dir / "demo.json").read_text(encoding="utf-8")


def run_verify_against(repo_copy: Path, ev_dir: Path) -> Tuple[int, str]:
    env = os.environ.copy()
    env["VERIFY_EVIDENCE_DIR"] = str(ev_dir)
    proc = subprocess.run(
        [str(verify_script), str(repo_copy)],
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    summary_file = ev_dir / "summary.json"
    detail = ""
    if summary_file.is_file():
        data = json.loads(summary_file.read_text(encoding="utf-8"))
        failed_steps = [s["step"] for s in data.get("steps", []) if not s.get("passed")]
        detail = f"failed_step={failed_steps[0]}" if failed_steps else f"status={data.get('status')}"
    return proc.returncode, detail


tmp_root = Path(tempfile.mkdtemp(prefix="verify-agent-crm-mutants."))
try:
    # Control run: unmutated crm MUST pass.
    ctrl_repo = tmp_root / "control"
    ctrl_ev = tmp_root / "control-ev"
    ctrl_repo.mkdir()
    ctrl_crm = ctrl_repo / "crm"
    ctrl_crm.write_text(orig_crm, encoding="utf-8")
    ctrl_crm.chmod(ctrl_crm.stat().st_mode | stat.S_IXUSR)
    (ctrl_repo / "demo.json").write_text(orig_demo, encoding="utf-8")
    ctrl_rc, ctrl_detail = run_verify_against(ctrl_repo, ctrl_ev)
    if ctrl_rc != 0:
        print(f"[FAIL] control (unmutated) exited {ctrl_rc}: {ctrl_detail}", file=sys.stderr)
        sys.exit(1)
    print(f"[PASS] control (unmutated): exit 0 ({ctrl_detail})")

    caught = 0
    missed: List[str] = []
    prev_missed_caught = 0
    prev_missed_total = 0

    for group, name, mutator in MUTANTS:
        if group == "previously-missed":
            prev_missed_total += 1
        patched = mutator(orig_crm)
        if patched == orig_crm:
            raise RuntimeError(f"Mutator {name} produced no diff")
        m_repo = tmp_root / f"mutant-{name}"
        m_ev = tmp_root / f"ev-{name}"
        m_repo.mkdir()
        m_crm = m_repo / "crm"
        m_crm.write_text(patched, encoding="utf-8")
        m_crm.chmod(m_crm.stat().st_mode | stat.S_IXUSR)
        (m_repo / "demo.json").write_text(orig_demo, encoding="utf-8")

        rc, detail = run_verify_against(m_repo, m_ev)
        if rc != 0:
            caught += 1
            if group == "previously-missed":
                prev_missed_caught += 1
            print(f"[CAUGHT] ({group}) {name}: exit {rc} ({detail})")
        else:
            missed.append(name)
            print(f"[MISSED] ({group}) {name}: exited 0")

    print("")
    print(
        f"Mutation check summary: {caught}/{len(MUTANTS)} caught "
        f"({prev_missed_caught}/{prev_missed_total} previously-missed, "
        f"{caught - prev_missed_caught}/{len(MUTANTS) - prev_missed_total} originally-caught)"
    )
    if missed:
        print(f"Uncaught mutants: {', '.join(missed)}")
        sys.exit(1)
finally:
    shutil.rmtree(tmp_root, ignore_errors=True)
PY
