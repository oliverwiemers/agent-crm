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

SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd -P)" || exit 1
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
from typing import Callable, List, Optional, Tuple

source_dir = Path(sys.argv[1])
verify_script = Path(sys.argv[2])


def replace_once(src: str, old: str, new: str) -> str:
    count = src.count(old)
    if count != 1:
        raise RuntimeError(f"Expected 1 occurrence of patch target, found {count}: {old!r}")
    return src.replace(old, new, 1)


# --- Round 1 mutants (22) ---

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


# --- Round 2 mutants (21, covering all 19 review-verify-2 gaps + audit default limits) ---

def mut_init_wipes_existing_db(src: str) -> str:
    return replace_once(
        src,
        '            if os.path.getsize(db_path) > 0:\n'
        '                ensure_agent_crm_tables(conn)\n'
        '                return {"db_path": db_path, "created": False, **query_counts(conn)}',
        '            if os.path.getsize(db_path) > 0:\n'
        '                ensure_agent_crm_tables(conn)\n'
        '                for table in ("followups", "notes", "contacts", "audit_entries"):\n'
        '                    conn.execute(f"DELETE FROM {table}")\n'
        '                insert_seed_rows(conn, load_demo_seed())\n'
        '                return {"db_path": db_path, "created": False, **query_counts(conn)}',
    )


def mut_name_filter_sql_like(src: str) -> str:
    return replace_once(
        src,
        '        if args["name"] is not None:\n'
        '            conn.create_function("contains_ci", 2, lambda text, sub: sub.casefold() in text.casefold())\n'
        '            sql += " WHERE contains_ci(name, ?)"\n'
        '            params.append(args["name"])',
        '        if args["name"] is not None:\n'
        '            sql += " WHERE lower(name) LIKE \'%\' || lower(?) || \'%\'"\n'
        '            params.append(args["name"])',
    )


def mut_reset_alters_seeded_rows(src: str) -> str:
    return replace_once(
        src,
        '        insert_seed_rows(conn, seed)\n        audit_id: Optional[int] = None',
        '        if reset_actor is not None and seed["contacts"]:\n'
        '            seed = {**seed, "contacts": [{**seed["contacts"][0], "name": seed["contacts"][0]["name"] + " (altered)"}, *seed["contacts"][1:]]}\n'
        '        insert_seed_rows(conn, seed)\n        audit_id: Optional[int] = None',
    )


def mut_followup_due_strict_lt(src: str) -> str:
    return replace_once(
        src,
        '"WHERE f.status = \'open\' AND f.due_at <= ? ORDER BY f.due_at ASC, f.id ASC",',
        '"WHERE f.status = \'open\' AND f.due_at < ? ORDER BY f.due_at ASC, f.id ASC",',
    )


def mut_contact_show_followups_desc(src: str) -> str:
    return replace_once(
        src,
        '"WHERE contact_id = ? ORDER BY due_at ASC, id ASC",',
        '"WHERE contact_id = ? ORDER BY due_at DESC, id DESC",',
    )


def mut_invalid_kind_accepted(src: str) -> str:
    src = replace_once(
        src,
        "        kind TEXT NOT NULL CHECK (kind IN ('person', 'organization')),",
        "        kind TEXT NOT NULL,",
    )
    return replace_once(
        src,
        '"--kind": FlagSpec("kind", parse_choice(VALID_KINDS), required=True),',
        '"--kind": FlagSpec("kind", parse_text, required=True),',
    )


def mut_duplicate_flags_accepted(src: str) -> str:
    return replace_once(
        src,
        '            if token in raw_flags:\n                raise CrmError("invalid_args", f"Duplicate flag: {token}")',
        "            pass",
    )


def mut_invalid_calendar_date_accepted(src: str) -> str:
    return replace_once(
        src,
        '        if DATE_ONLY_RE.fullmatch(raw):\n'
        '            try:\n'
        '                datetime.strptime(raw, "%Y-%m-%d")\n'
        '            except ValueError:\n'
        '                raise CrmError("invalid_args", f"{label} is not a valid calendar date.")\n'
        '            return f"{raw}{date_only_suffix}"',
        '        if DATE_ONLY_RE.fullmatch(raw):\n'
        '            return f"{raw}{date_only_suffix}"',
    )


def mut_full_timestamp_due_mangled(src: str) -> str:
    return replace_once(
        src,
        '        cursor = conn.execute(\n'
        '            "INSERT INTO followups (contact_id, summary, due_at, status, created_at, closed_at) "\n'
        '            "VALUES (?, ?, ?, \'open\', ?, NULL)",\n'
        '            (contact_id, args["summary"], args["due"], created_at),\n'
        '        )\n'
        '        followup = {\n'
        '            "id": int(cursor.lastrowid), "contact_id": contact_id, "summary": args["summary"],\n'
        '            "due_at": args["due"], "status": "open", "created_at": created_at, "closed_at": None,\n'
        '        }',
        '        due_val = args["due"][:10] + "T00:00:00Z"\n'
        '        cursor = conn.execute(\n'
        '            "INSERT INTO followups (contact_id, summary, due_at, status, created_at, closed_at) "\n'
        '            "VALUES (?, ?, ?, \'open\', ?, NULL)",\n'
        '            (contact_id, args["summary"], due_val, created_at),\n'
        '        )\n'
        '        followup = {\n'
        '            "id": int(cursor.lastrowid), "contact_id": contact_id, "summary": args["summary"],\n'
        '            "due_at": due_val, "status": "open", "created_at": created_at, "closed_at": None,\n'
        '        }',
    )


def mut_full_timestamp_as_of_mangled(src: str) -> str:
    return replace_once(
        src,
        '    as_of = args["as_of"] if args["as_of"] is not None else now_utc()',
        '    as_of = (args["as_of"][:10] + "T23:59:59Z") if args["as_of"] is not None else now_utc()',
    )


def mut_followup_add_missing_contact_db_error(src: str) -> str:
    return replace_once(
        src,
        'def handle_followup_add(args: Dict[str, Any], actor: Optional[str], db_path: str) -> Dict[str, Any]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with write_tx(db_path) as conn:\n'
        '        fetch_by_id(conn, "SELECT 1 FROM contacts WHERE id = ?", contact_id, "Contact")',
        'def handle_followup_add(args: Dict[str, Any], actor: Optional[str], db_path: str) -> Dict[str, Any]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with write_tx(db_path) as conn:\n'
        '        pass',
    )


def mut_followup_close_missing_id_already_closed(src: str) -> str:
    return replace_once(
        src,
        '        row = fetch_by_id(\n'
        '            conn,\n'
        '            "SELECT id, contact_id, summary, due_at, status, created_at, closed_at FROM followups WHERE id = ?",\n'
        '            followup_id,\n'
        '            "Follow-up",\n'
        '        )',
        '        row = conn.execute(\n'
        '            "SELECT id, contact_id, summary, due_at, status, created_at, closed_at FROM followups WHERE id = ?",\n'
        '            (followup_id,),\n'
        '        ).fetchone()\n'
        '        if row is None:\n'
        '            raise CrmError("already_closed", f"Follow-up {followup_id} is already closed.")',
    )


def mut_whitespace_env_actor_accepted(src: str) -> str:
    return replace_once(
        src,
        '    env_actor = check_utf8(os.environ.get("AGENT_CRM_ACTOR", ""), "AGENT_CRM_ACTOR").strip()',
        '    env_actor = check_utf8(os.environ.get("AGENT_CRM_ACTOR", ""), "AGENT_CRM_ACTOR")',
    )


def mut_actor_flag_untrimmed(src: str) -> str:
    return replace_once(
        src,
        '    if "--actor" in raw_flags:\n'
        '        actor = check_utf8(str(raw_flags["--actor"]), "--actor").strip()\n'
        '        if not actor:\n'
        '            raise CrmError("missing_actor", "Provide --actor or set AGENT_CRM_ACTOR.")\n'
        '        return actor',
        '    if "--actor" in raw_flags:\n'
        '        raw_actor = check_utf8(str(raw_flags["--actor"]), "--actor")\n'
        '        if not raw_actor.strip():\n'
        '            raise CrmError("missing_actor", "Provide --actor or set AGENT_CRM_ACTOR.")\n'
        '        return raw_actor',
    )


def mut_short_help_broken(src: str) -> str:
    return replace_once(
        src,
        '    if argv[0] in ("--help", "-h"):',
        '    if argv[0] == "--help":',
    )


def mut_subcommand_help_broken(src: str) -> str:
    return replace_once(
        src,
        '        if token in ("--help", "-h"):\n            return None, {}, True',
        "        pass",
    )


def mut_contact_add_created_at_hardcoded(src: str) -> str:
    return replace_once(
        src,
        'def handle_contact_add(args: Dict[str, Any], actor: Optional[str], db_path: str) -> Dict[str, Any]:\n'
        '    assert actor is not None\n'
        '    with write_tx(db_path) as conn:\n'
        '        created_at = now_utc()',
        'def handle_contact_add(args: Dict[str, Any], actor: Optional[str], db_path: str) -> Dict[str, Any]:\n'
        '    assert actor is not None\n'
        '    with write_tx(db_path) as conn:\n'
        '        created_at = "2020-01-01T00:00:00Z"',
    )


def mut_contact_list_default_limit_500(src: str) -> str:
    return replace_once(
        src,
        '{"--name": FlagSpec("name", parse_text), "--limit": FlagSpec("limit", parse_limit, default=20)},',
        '{"--name": FlagSpec("name", parse_text), "--limit": FlagSpec("limit", parse_limit, default=500)},',
    )


def mut_contact_list_default_limit_7(src: str) -> str:
    return replace_once(
        src,
        '{"--name": FlagSpec("name", parse_text), "--limit": FlagSpec("limit", parse_limit, default=20)},',
        '{"--name": FlagSpec("name", parse_text), "--limit": FlagSpec("limit", parse_limit, default=7)},',
    )


def mut_audit_default_limit_500(src: str) -> str:
    return replace_once(
        src,
        '{"--by": FlagSpec("by", parse_text), "--limit": FlagSpec("limit", parse_limit, default=20)},',
        '{"--by": FlagSpec("by", parse_text), "--limit": FlagSpec("limit", parse_limit, default=500)},',
    )


def mut_audit_default_limit_7(src: str) -> str:
    return replace_once(
        src,
        '{"--by": FlagSpec("by", parse_text), "--limit": FlagSpec("limit", parse_limit, default=20)},',
        '{"--by": FlagSpec("by", parse_text), "--limit": FlagSpec("limit", parse_limit, default=7)},',
    )


# (group, name, expected_failed_step, mutator)
MUTANTS: List[Tuple[str, str, str, Callable[[str], str]]] = [
    # 17 round-1 previously-missed mutants
    ("round1-missed", "writes_accepted_without_actor", "preinit.missing_actor_over_db_error", mut_writes_no_actor),
    ("round1-missed", "every_error_exits_0", "preinit.read_before_init", mut_errors_exit_zero),
    ("round1-missed", "reset_without_yes", "reset.guard_missing_yes", mut_reset_without_yes),
    ("round1-missed", "read_creates_db_before_init", "preinit.read_before_init", mut_read_creates_db_before_init),
    ("round1-missed", "contact_list_returns_empty", "contact.list.all", mut_contact_list_empty),
    ("round1-missed", "audit_by_substring_match", "audit.by_non_substring", mut_audit_by_substring),
    ("round1-missed", "closing_twice_allowed", "followup.close.already_closed", mut_close_twice_allowed),
    ("round1-missed", "no_text_trimming", "preinit.invalid_over_missing_actor", mut_no_trimming),
    ("round1-missed", "abbreviated_flags_accepted", "guard.abbreviated_flag", mut_abbreviated_flags_accepted),
    ("round1-missed", "equals_flag_syntax_accepted", "guard.equals_flag", mut_equals_flags_accepted),
    ("round1-missed", "invalid_channel_accepted", "guard.invalid_channel", mut_invalid_channel_accepted),
    ("round1-missed", "limit_cap_removed", "guard.limit_bounds", mut_limit_cap_removed),
    ("round1-missed", "date_only_as_of_midnight", "followup.due.date_only_as_of", mut_date_only_as_of_midnight),
    ("round1-missed", "empty_changes_on_contact_add", "audit.all", mut_empty_changes_contact_add),
    ("round1-missed", "notes_ordered_descending", "contact.show.before_close", mut_notes_ordered_desc),
    ("round1-missed", "blank_lines_on_stdout", "init", mut_blank_lines_stdout),
    ("round1-missed", "default_as_of_hardcoded", "followup.due.before_close", mut_default_as_of_hardcoded),
    # 5 round-1 originally-caught mutants
    ("round1-caught", "close_not_persisted", "followup.due.after_close", mut_close_not_persisted),
    ("round1-caught", "actor_override_ignored", "guard.blank_actor_override", mut_actor_override_ignored),
    ("round1-caught", "followup_due_ignores_status", "followup.due.before_close", mut_followup_due_ignores_status),
    ("round1-caught", "stdout_noise", "init", mut_stdout_noise),
    ("round1-caught", "wrong_audit_entity_id", "audit.all", mut_wrong_audit_entity_id),
    # 21 round-2 mutants from review-verify-2.txt
    ("round2-new", "init_wipes_existing_db", "init.idempotent", mut_init_wipes_existing_db),
    ("round2-new", "name_filter_sql_like", "contact.list.filter", mut_name_filter_sql_like),
    ("round2-new", "reset_alters_seeded_rows", "reset.full_readback", mut_reset_alters_seeded_rows),
    ("round2-new", "followup_due_strict_lt", "followup.due.exact_boundary", mut_followup_due_strict_lt),
    ("round2-new", "contact_show_followups_desc", "contact.show.before_close", mut_contact_show_followups_desc),
    ("round2-new", "invalid_kind_accepted", "guard.invalid_kind", mut_invalid_kind_accepted),
    ("round2-new", "duplicate_flags_accepted", "guard.duplicate_flag", mut_duplicate_flags_accepted),
    ("round2-new", "invalid_calendar_date_accepted", "guard.invalid_calendar_date", mut_invalid_calendar_date_accepted),
    ("round2-new", "full_timestamp_due_mangled", "followup.add.full_timestamp", mut_full_timestamp_due_mangled),
    ("round2-new", "full_timestamp_as_of_mangled", "followup.due.exact_boundary", mut_full_timestamp_as_of_mangled),
    ("round2-new", "followup_add_missing_contact_db_error", "guard.not_found_followup_contact", mut_followup_add_missing_contact_db_error),
    ("round2-new", "followup_close_missing_id_already_closed", "guard.not_found_followup_close", mut_followup_close_missing_id_already_closed),
    ("round2-new", "whitespace_env_actor_accepted", "guard.whitespace_env_actor", mut_whitespace_env_actor_accepted),
    ("round2-new", "actor_flag_untrimmed", "audit.all", mut_actor_flag_untrimmed),
    ("round2-new", "short_help_broken", "preinit.help_short", mut_short_help_broken),
    ("round2-new", "subcommand_help_broken", "preinit.help_subcommand", mut_subcommand_help_broken),
    ("round2-new", "contact_add_created_at_hardcoded", "contact.add", mut_contact_add_created_at_hardcoded),
    ("round2-new", "contact_list_default_limit_500", "default_limit.twenty", mut_contact_list_default_limit_500),
    ("round2-new", "contact_list_default_limit_7", "contact.list.all", mut_contact_list_default_limit_7),
    ("round2-new", "audit_default_limit_500", "default_limit.twenty", mut_audit_default_limit_500),
    ("round2-new", "audit_default_limit_7", "audit.all", mut_audit_default_limit_7),
]

orig_crm = (source_dir / "crm").read_text(encoding="utf-8")
orig_demo = (source_dir / "demo.json").read_text(encoding="utf-8")


def run_verify_against(repo_copy: Path, ev_dir: Path) -> Tuple[int, Optional[str], str]:
    env = os.environ.copy()
    env["VERIFY_EVIDENCE_DIR"] = str(ev_dir)
    proc = subprocess.run(
        [str(verify_script), str(repo_copy)],
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    summaries = sorted(ev_dir.glob("run.*/summary.json"))
    if len(summaries) != 1:
        return proc.returncode, None, f"expected 1 per-run summary.json, found {len(summaries)}"
    data = json.loads(summaries[0].read_text(encoding="utf-8"))
    failed_steps = [s["step"] for s in data.get("steps", []) if not s.get("passed")]
    failed_step = failed_steps[0] if failed_steps else None
    detail = f"failed_step={failed_step}" if failed_step else f"status={data.get('status')}"
    return proc.returncode, failed_step, detail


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
    ctrl_rc, ctrl_failed, ctrl_detail = run_verify_against(ctrl_repo, ctrl_ev)
    if ctrl_rc != 0 or ctrl_failed is not None:
        print(f"[FAIL] control (unmutated) exited {ctrl_rc}: {ctrl_detail}", file=sys.stderr)
        sys.exit(1)
    print(f"[PASS] control (unmutated): exit 0 ({ctrl_detail})")

    caught = 0
    missed: List[str] = []
    wrong_step: List[str] = []
    group_counts: dict[str, List[int]] = {}

    for group, name, expected_step, mutator in MUTANTS:
        counts = group_counts.setdefault(group, [0, 0])
        counts[1] += 1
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

        rc, failed_step, detail = run_verify_against(m_repo, m_ev)
        if rc == 0:
            missed.append(name)
            print(f"[MISSED] ({group}) {name}: exited 0 (expected failed_step={expected_step})")
        elif failed_step != expected_step:
            wrong_step.append(f"{name} (expected={expected_step}, got={failed_step})")
            print(f"[WRONG-STEP] ({group}) {name}: exit {rc} ({detail}, expected={expected_step})")
        else:
            caught += 1
            counts[0] += 1
            print(f"[CAUGHT] ({group}) {name}: exit {rc} ({detail})")

    print("")
    breakdown = ", ".join(f"{c[0]}/{c[1]} {g}" for g, c in group_counts.items())
    print(f"Mutation check summary: {caught}/{len(MUTANTS)} caught on expected step ({breakdown})")
    if missed:
        print(f"Uncaught mutants: {', '.join(missed)}", file=sys.stderr)
    if wrong_step:
        print(f"Wrong failing step: {', '.join(wrong_step)}", file=sys.stderr)
    if missed or wrong_step:
        sys.exit(1)
finally:
    shutil.rmtree(tmp_root, ignore_errors=True)
PY
