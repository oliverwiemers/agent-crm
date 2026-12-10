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

"$PYTHON_BIN" - "$SOURCE_DIR" "$VERIFY_SCRIPT" "$DEFAULT_REPO_DIR" <<'PY'
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from typing import Callable, List, Optional, Tuple

source_dir = Path(sys.argv[1])
verify_script = Path(sys.argv[2])
default_repo_dir = Path(sys.argv[3])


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
        '    if is_absent_path(target.path):\n        raise CrmError("db_error", f"Database does not exist. Run \'./crm init\' first: {target.path}")',
        '    if is_absent_path(target.path):\n        handle_init({}, None, target)',
    )


def mut_contact_list_empty(src: str) -> str:
    return replace_once(
        src,
        '    return info.mode, {"contacts": [dict(row) for row in rows]}',
        '    return info.mode, {"contacts": []}',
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
        'AuditDraft("contact.add", "contact", contact_id, contact, created_at)',
        'AuditDraft("contact.add", "contact", contact_id, {}, created_at)',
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
        '        audit_id = audited_write(\n'
        '            conn, actor,\n'
        '            AuditDraft("followup.close", "followup", followup["id"], changes, closed_at),\n'
        '            DataStatement(\n'
        '                "UPDATE followups SET status = \'closed\', closed_at = ? WHERE id = ?", (closed_at, followup["id"]),\n'
        '            ),\n'
        '        )',
        '        audit_id = _append_audit(conn, actor, "followup.close", "followup", followup["id"], changes, closed_at)',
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
        'AuditDraft("contact.add", "contact", contact_id, contact, created_at)',
        'AuditDraft("contact.add", "contact", 999, contact, created_at)',
    )


# --- Round 2 mutants (21, covering all 19 review-verify-2 gaps + audit default limits) ---

def mut_init_wipes_existing_db(src: str) -> str:
    return replace_once(
        src,
        '            check_expect_mode(info.mode)\n'
        '            return info.mode, {"db_path": db_path, "created": False, **query_counts(conn)}',
        '            check_expect_mode(info.mode)\n'
        '            for table in ("followups", "notes", "contacts", "audit_entries"):\n'
        '                conn.execute(f"DELETE FROM {table}")\n'
        '            insert_seed_rows(conn, load_demo_seed())\n'
        '            return info.mode, {"db_path": db_path, "created": False, **query_counts(conn)}',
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
        '        create_schema(conn, "demo", uuid.uuid4().hex, seed=seed)\n'
        '        changes = {k: len(seed[k]) for k in ("contacts", "notes", "followups")}',
        '        if seed["contacts"]:\n'
        '            seed = {**seed, "contacts": [{**seed["contacts"][0], "name": seed["contacts"][0]["name"] + " (altered)"}, *seed["contacts"][1:]]}\n'
        '        create_schema(conn, "demo", uuid.uuid4().hex, seed=seed)\n'
        '        changes = {k: len(seed[k]) for k in ("contacts", "notes", "followups")}',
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
        '        followup_id = next_id(conn, "followups")\n',
        '        followup_id = next_id(conn, "followups")\n'
        '        args = {**args, "due": args["due"][:10] + "T00:00:00Z"}\n',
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
        'def handle_followup_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with open_db(target, write=True) as (conn, info):\n'
        '        fetch_by_id(conn, "SELECT 1 FROM contacts WHERE id = ?", contact_id, "Contact")',
        'def handle_followup_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with open_db(target, write=True) as (conn, info):\n'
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
        'def handle_contact_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    with open_db(target, write=True) as (conn, info):\n'
        '        created_at = now_utc()',
        'def handle_contact_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    with open_db(target, write=True) as (conn, info):\n'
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


# --- Round 3 mutants (22, covering all review-verify-3 gaps) ---

def mut_contact_show_followups_id_desc(src: str) -> str:
    return replace_once(
        src,
        '"WHERE contact_id = ? ORDER BY due_at ASC, id ASC",',
        '"WHERE contact_id = ? ORDER BY id DESC",',
    )


def mut_contact_show_followups_tiebreak_id_desc(src: str) -> str:
    return replace_once(
        src,
        '"WHERE contact_id = ? ORDER BY due_at ASC, id ASC",',
        '"WHERE contact_id = ? ORDER BY due_at ASC, id DESC",',
    )


def mut_contact_show_followups_id_asc(src: str) -> str:
    return replace_once(
        src,
        '"WHERE contact_id = ? ORDER BY due_at ASC, id ASC",',
        '"WHERE contact_id = ? ORDER BY id ASC",',
    )


def mut_followup_due_tiebreak_id_desc(src: str) -> str:
    return replace_once(
        src,
        '"WHERE f.status = \'open\' AND f.due_at <= ? ORDER BY f.due_at ASC, f.id ASC",',
        '"WHERE f.status = \'open\' AND f.due_at <= ? ORDER BY f.due_at ASC, f.id DESC",',
    )


def mut_note_add_created_at_hardcoded(src: str) -> str:
    return replace_once(
        src,
        'def handle_note_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with open_db(target, write=True) as (conn, info):\n'
        '        fetch_by_id(conn, "SELECT 1 FROM contacts WHERE id = ?", contact_id, "Contact")\n'
        '        created_at = now_utc()',
        'def handle_note_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with open_db(target, write=True) as (conn, info):\n'
        '        fetch_by_id(conn, "SELECT 1 FROM contacts WHERE id = ?", contact_id, "Contact")\n'
        '        created_at = "2020-01-01T00:00:00Z"',
    )


def mut_followup_add_created_at_hardcoded(src: str) -> str:
    return replace_once(
        src,
        'def handle_followup_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with open_db(target, write=True) as (conn, info):\n'
        '        fetch_by_id(conn, "SELECT 1 FROM contacts WHERE id = ?", contact_id, "Contact")\n'
        '        created_at = now_utc()',
        'def handle_followup_add(args: Dict[str, Any], actor: Optional[str], target: Target) -> Tuple[Optional[str], Dict[str, Any]]:\n'
        '    assert actor is not None\n'
        '    contact_id = args["contact"]\n'
        '    with open_db(target, write=True) as (conn, info):\n'
        '        fetch_by_id(conn, "SELECT 1 FROM contacts WHERE id = ?", contact_id, "Contact")\n'
        '        created_at = "2020-01-01T00:00:00Z"',
    )


def mut_followup_close_closed_at_hardcoded(src: str) -> str:
    return replace_once(
        src,
        '        closed_at = now_utc()\n'
        '        followup = {**dict(row), "status": "closed", "closed_at": closed_at}',
        '        closed_at = "2020-01-01T00:00:00Z"\n'
        '        followup = {**dict(row), "status": "closed", "closed_at": closed_at}',
    )


def mut_followup_close_before_created_at(src: str) -> str:
    return replace_once(
        src,
        '        closed_at = now_utc()\n'
        '        followup = {**dict(row), "status": "closed", "closed_at": closed_at}',
        '        from datetime import timedelta\n'
        '        closed_at = (datetime.strptime(row["created_at"], "%Y-%m-%dT%H:%M:%SZ") - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%SZ")\n'
        '        followup = {**dict(row), "status": "closed", "closed_at": closed_at}',
    )


def mut_audit_created_at_hardcoded(src: str) -> str:
    return replace_once(
        src,
        '    ts = created_at if created_at is not None else now_utc()',
        '    ts = "2020-01-01T00:00:00Z"',
    )


def mut_reset_audit_created_at_hardcoded(src: str) -> str:
    return replace_once(
        src,
        '        audit_id = _append_audit(conn, actor, "reset", "database", None, changes, now_utc())',
        '        audit_id = _append_audit(conn, actor, "reset", "database", None, changes, "2020-01-01T00:00:00Z")',
    )


def mut_no_args_prints_help(src: str) -> str:
    return replace_once(
        src,
        '    if not argv:\n        return emit_error(None, "invalid_args", "Missing subcommand. Run with --help.")',
        '    if not argv:\n        print(format_help())\n        return 0',
    )


def mut_bare_group_prints_help(src: str) -> str:
    return replace_once(
        src,
        '        if len(argv) == 1:\n            return emit_error(None, "invalid_args", f"Missing subcommand after \'{argv[0]}\'.")',
        '        if len(argv) == 1:\n            print(format_help((argv[0],)))\n            return 0',
    )


def mut_non_int_id_not_found(src: str) -> str:
    return replace_once(
        src,
        'def parse_positive_int(raw: str, label: str) -> int:\n'
        '    digits = raw.lstrip("0")\n'
        '    if not BASE10_INT_RE.fullmatch(raw) or not digits:\n'
        '        raise CrmError("invalid_args", f"{label} must be a positive base-10 integer.")',
        'def parse_positive_int(raw: str, label: str) -> int:\n'
        '    digits = raw.lstrip("0")\n'
        '    if not BASE10_INT_RE.fullmatch(raw) or not digits:\n'
        '        raise CrmError("not_found", f"{label} was not found.")',
    )


def mut_zero_id_accepted(src: str) -> str:
    return replace_once(
        src,
        '    if not BASE10_INT_RE.fullmatch(raw) or not digits:\n'
        '        raise CrmError("invalid_args", f"{label} must be a positive base-10 integer.")\n'
        '    return SQLITE_MAX_INT + 1 if len(digits) > 19 else int(digits)',
        '    if not BASE10_INT_RE.fullmatch(raw):\n'
        '        raise CrmError("invalid_args", f"{label} must be a positive base-10 integer.")\n'
        '    return 0 if not digits else (SQLITE_MAX_INT + 1 if len(digits) > 19 else int(digits))',
    )


def mut_extra_positional_ignored(src: str) -> str:
    return replace_once(
        src,
        '    if len(positionals) > 1:\n        raise CrmError("invalid_args", f"Unexpected positional argument: {positionals[1]}")',
        '    if len(positionals) > 1:\n        pass',
    )


def mut_actor_accepted_on_init(src: str) -> str:
    return replace_once(
        src,
        '    ("init",): CommandSpec(\n'
        '        "init", None,\n'
        '        {"--mode": FlagSpec("mode", parse_choice(VALID_MODES))},\n'
        '        False, "crm init [--mode <demo|real>]", handle_init,\n'
        '    ),',
        '    ("init",): CommandSpec(\n'
        '        "init", None,\n'
        '        {"--mode": FlagSpec("mode", parse_choice(VALID_MODES)), "--actor": ACTOR_FLAG},\n'
        '        False, "crm init [--mode <demo|real>]", handle_init,\n'
        '    ),',
    )


def mut_actor_accepted_on_followup_due(src: str) -> str:
    return replace_once(
        src,
        '        {"--as-of": FlagSpec("as_of", parse_timestamp("T23:59:59Z"))},',
        '        {"--as-of": FlagSpec("as_of", parse_timestamp("T23:59:59Z")), "--actor": ACTOR_FLAG},',
    )


def mut_actor_accepted_on_contact_show(src: str) -> str:
    return replace_once(
        src,
        '        "contact.show", "id", {}, False, "crm contact show <id>", handle_contact_show,',
        '        "contact.show", "id", {"--actor": ACTOR_FLAG}, False, "crm contact show <id>", handle_contact_show,',
    )


def mut_actor_accepted_on_audit(src: str) -> str:
    return replace_once(
        src,
        '        {"--by": FlagSpec("by", parse_text), "--limit": FlagSpec("limit", parse_limit, default=20)},',
        '        {"--by": FlagSpec("by", parse_text), "--limit": FlagSpec("limit", parse_limit, default=20), "--actor": ACTOR_FLAG},',
    )


def mut_name_filter_prefix_only(src: str) -> str:
    return replace_once(
        src,
        '            conn.create_function("contains_ci", 2, lambda text, sub: sub.casefold() in text.casefold())',
        '            conn.create_function("contains_ci", 2, lambda text, sub: text.casefold().startswith(sub.casefold()))',
    )


def mut_blank_email_accepted(src: str) -> str:
    return replace_once(
        src,
        '            "--email": FlagSpec("email", parse_text),',
        '            "--email": FlagSpec("email", lambda raw, label: check_utf8(raw, label).strip()),',
    )


def mut_relative_db_from_script_dir(src: str) -> str:
    return replace_once(
        src,
        '    return os.path.abspath(env_db) if env_db else os.path.abspath(str(DEFAULT_DB_PATH))',
        '    return os.path.abspath(str(SCRIPT_DIR / env_db)) if env_db else os.path.abspath(str(DEFAULT_DB_PATH))',
    )


# --- R1 mutants (6) ---

def mut_status_reports_wrong_mode(src: str) -> str:
    return replace_once(
        src,
        '        if kind in ("current", "older"):\n'
        '            info = read_db_info(conn)\n'
        '            mode = info.mode',
        '        if kind in ("current", "older"):\n'
        '            info = read_db_info(conn)\n'
        '            mode = "real" if info.mode == "demo" else "demo"',
    )


def mut_legacy_check_skipped(src: str) -> str:
    return replace_once(
        src,
        '        kind = classify(conn)\n'
        '        if kind != "current":\n'
        '            # Writes never open an older file; reads open v3/v4 files read-only.\n'
        '            older_version = read_db_info(conn).schema_version if kind == "older" else None\n'
        '            if write or older_version is None or older_version not in READ_ONLY_OLDER_VERSIONS:\n'
        '                raise db_error_for_kind(kind, conn, target.path)\n'
        '            _make_older_read_only(conn, older_version)\n'
        '        info = read_db_info(conn)',
        '        kind = classify(conn)\n'
        '        if kind == "legacy_v1":\n'
        '            info = DbInfo(mode="demo", schema_version=1, db_id="")\n'
        '        else:\n'
        '            if kind != "current":\n'
        '                older_version = read_db_info(conn).schema_version if kind == "older" else None\n'
        '                if write or older_version is None or older_version not in READ_ONLY_OLDER_VERSIONS:\n'
        '                    raise db_error_for_kind(kind, conn, target.path)\n'
        '                _make_older_read_only(conn, older_version)\n'
        '            info = read_db_info(conn)',
    )


def mut_reset_ignores_mode(src: str) -> str:
    return replace_once(
        src,
        '                if info.mode != "demo":\n'
        '                    raise CrmError("refused", f"Cannot reset a \'{info.mode}\' database.")',
        '                pass',
    )


def mut_second_row_trigger_missing(src: str) -> str:
    src = replace_once(
        src,
        '    ("trigger", "crm_meta_no_second_insert"),\n',
        '',
    )
    return replace_once(
        src,
        '    """CREATE TRIGGER crm_meta_no_second_insert\n'
        '    BEFORE INSERT ON crm_meta\n'
        '    WHEN (SELECT COUNT(*) FROM crm_meta) >= 1\n'
        '    BEGIN\n'
        '        SELECT RAISE(ABORT, \'crm_meta already initialized\');\n'
        '    END""",\n',
        '',
    )


def mut_expect_mode_ignored(src: str) -> str:
    return replace_once(
        src,
        'def check_expect_mode(actual_mode: str) -> None:\n'
        '    expected = get_expect_mode()',
        'def check_expect_mode(actual_mode: str) -> None:\n'
        '    return\n'
        '    expected = get_expect_mode()',
    )


def mut_manifest_like_wildcard(src: str) -> str:
    # Both sqlite_master scans in classify (manifest and v5 SQL check) use the wildcard filter.
    src = replace_once(
        src,
        '"SELECT type, name FROM sqlite_master WHERE substr(name,1,7) <> \'sqlite_\'"',
        '"SELECT type, name FROM sqlite_master WHERE name NOT LIKE \'sqlite_%\'"',
    )
    return replace_once(
        src,
        '"SELECT name, sql FROM sqlite_master WHERE type = ? AND substr(name,1,7) <> \'sqlite_\'"',
        '"SELECT name, sql FROM sqlite_master WHERE type = ? AND name NOT LIKE \'sqlite_%\'"',
    )


# --- R2 mutants (4) ---

def mut_audit_triggers_not_created(src: str) -> str:
    src = replace_once(
        src,
        'V3_OBJECTS: FrozenSet[Tuple[str, str]] = V2_OBJECTS | frozenset({\n'
        '    ("trigger", "audit_entries_no_update"),\n'
        '    ("trigger", "audit_entries_no_delete"),\n'
        '    ("trigger", "audit_entries_append_only"),\n'
        '})',
        'V3_OBJECTS: FrozenSet[Tuple[str, str]] = V2_OBJECTS',
    )
    return replace_once(
        src,
        '    """CREATE TRIGGER audit_entries_no_update\n'
        '    BEFORE UPDATE ON audit_entries\n'
        '    BEGIN\n'
        '        SELECT RAISE(ABORT, \'audit_entries is append-only\');\n'
        '    END""",\n'
        '    """CREATE TRIGGER audit_entries_no_delete\n'
        '    BEFORE DELETE ON audit_entries\n'
        '    BEGIN\n'
        '        SELECT RAISE(ABORT, \'audit_entries is append-only\');\n'
        '    END""",\n'
        '    """CREATE TRIGGER audit_entries_append_only\n'
        '    BEFORE INSERT ON audit_entries\n'
        '    WHEN NEW.id IS NOT COALESCE((SELECT MAX(id) FROM audit_entries), 0) + 1\n'
        '        OR (\n'
        '            NOT EXISTS (SELECT 1 FROM audit_entries)\n'
        '            AND NEW.prev_hash IS NOT (SELECT genesis_hash FROM crm_meta WHERE id = 1)\n'
        '        )\n'
        '        OR (\n'
        '            EXISTS (SELECT 1 FROM audit_entries)\n'
        '            AND NEW.prev_hash IS NOT (SELECT hash FROM audit_entries ORDER BY id DESC LIMIT 1)\n'
        '        )\n'
        '    BEGIN\n'
        '        SELECT RAISE(ABORT, \'audit_entries is append-only\');\n'
        '    END""",\n',
        '',
    )


def mut_audit_insert_trigger_missing(src: str) -> str:
    src = replace_once(
        src,
        '    ("trigger", "audit_entries_append_only"),\n',
        '',
    )
    return replace_once(
        src,
        '    """CREATE TRIGGER audit_entries_append_only\n'
        '    BEFORE INSERT ON audit_entries\n'
        '    WHEN NEW.id IS NOT COALESCE((SELECT MAX(id) FROM audit_entries), 0) + 1\n'
        '        OR (\n'
        '            NOT EXISTS (SELECT 1 FROM audit_entries)\n'
        '            AND NEW.prev_hash IS NOT (SELECT genesis_hash FROM crm_meta WHERE id = 1)\n'
        '        )\n'
        '        OR (\n'
        '            EXISTS (SELECT 1 FROM audit_entries)\n'
        '            AND NEW.prev_hash IS NOT (SELECT hash FROM audit_entries ORDER BY id DESC LIMIT 1)\n'
        '        )\n'
        '    BEGIN\n'
        '        SELECT RAISE(ABORT, \'audit_entries is append-only\');\n'
        '    END""",\n',
        '',
    )


def mut_genesis_link_unchecked(src: str) -> str:
    return replace_once(
        src,
        '        OR (\n'
        '            NOT EXISTS (SELECT 1 FROM audit_entries)\n'
        '            AND NEW.prev_hash IS NOT (SELECT genesis_hash FROM crm_meta WHERE id = 1)\n'
        '        )\n',
        '',
    )


def mut_append_audit_skips_prev_hash(src: str) -> str:
    return replace_once(
        src,
        '        next_id = head_id + 1',
        '        next_id = head_id + 1\n        prev_hash = ""',
    )


# --- R3 mutants (12) ---

def mut_verify_always_intact(src: str) -> str:
    return replace_once(
        src,
        '    if anchor_path is None:\n        if not chain.ok:',
        '    if anchor_path is None:\n        if False:',
    )


def mut_verify_skips_prev_link(src: str) -> str:
    return replace_once(
        src,
        '        elif expected_prev_bytes is None or prev_hash.encode("utf-8") != expected_prev_bytes:',
        '        elif False:',
    )


def mut_verify_hashes_parsed_changes(src: str) -> str:
    return replace_once(
        src,
        '            if not is_tombstone and changes_digest(changes) != c_hash:',
        '            if not is_tombstone and changes_digest(json.dumps(json.loads(changes))) != c_hash:',
    )


def mut_verify_anchor_ignored(src: str) -> str:
    # Rejecting empty `anchors` without --anchor-new (ea7961e) turned a loop-skip alone
    # into a fail-closed invalid_args error caught at verify_anchor_prefix_ok; bypass
    # that empty-anchors guard too so the mutant stays fail-open (silently ignoring
    # existing anchor lines) and exercises audit.verify_anchor_mismatch.
    src = replace_once(
        src,
        '    for line_no, raw_line in enumerate(raw_lines, start=1):',
        '    for line_no, raw_line in enumerate([], start=1):',
    )
    return replace_once(
        src,
        '    if not anchors:\n'
        '        if not anchor_new:\n'
        '            raise CrmError(\n'
        '                "invalid_args",\n'
        '                "Anchor file is empty (pass --anchor-new to initialize it).",\n'
        '            )',
        '    if not anchors:\n'
        '        if False:\n'
        '            raise CrmError(\n'
        '                "invalid_args",\n'
        '                "Anchor file is empty (pass --anchor-new to initialize it).",\n'
        '            )',
    )


def mut_verify_anchor_exact_match(src: str) -> str:
    return replace_once(
        src,
        '        if anchor.n > chain.entries:',
        '        if anchor.n != chain.entries:',
    )


def mut_verify_anchor_skips_beyond_tail(src: str) -> str:
    return replace_once(
        src,
        '        if anchor.n > chain.entries:\n'
        '            raise CrmError(\n'
        '                "audit_broken",\n'
        '                f"Anchor line {line_no} expects {anchor.n} entries, but chain has only {chain.entries}.",\n'
        '                details={"reason": "anchor_beyond_tail", "anchor_entries": anchor.n, "line": line_no},\n'
        '            )',
        '        if anchor.n > chain.entries:\n'
        '            continue',
    )


def mut_verify_stops_at_first_break(src: str) -> str:
    return replace_once(
        src,
        '        if reason is not None:\n            record_break(row_id, reason)',
        '        if reason is not None:\n            record_break(row_id, reason)\n            break',
    )


def mut_verify_anchor_ignores_b(src: str) -> str:
    return replace_once(
        src,
        '        if bad_le_n > anchor.b:',
        '        if False:',
    )


def mut_verify_anchor_appends_new_break(src: str) -> str:
    return replace_once(
        src,
        '    if new_bad_ids:',
        '    if False:',
    )


def mut_verify_anchor_ignores_r(src: str) -> str:
    return replace_once(
        src,
        '        if redacted_le_n > anchor.r:',
        '        if False:',
    )


def mut_anchor_n_by_row_id(src: str) -> str:
    src = replace_once(
        src,
        '    hashes_by_pos: List[Optional[str]] = []',
        '    hashes_by_pos: Dict[int, Optional[str]] = {}',
    )
    src = replace_once(
        src,
        '            record_break(row_id, "type_error")\n'
        '            hashes_by_pos.append(stored_hash)',
        '            record_break(row_id, "type_error")\n'
        '            if row_id is not None:\n'
        '                hashes_by_pos[row_id] = stored_hash',
    )
    src = replace_once(
        src,
        '        hashes_by_pos.append(stored_hash)\n'
        '        is_tombstone = changes == TOMBSTONE_CHANGES',
        '        hashes_by_pos[row_id] = stored_hash\n'
        '        is_tombstone = changes == TOMBSTONE_CHANGES',
    )
    src = replace_once(
        src,
        '        hashes_by_pos=tuple(hashes_by_pos),',
        '        hashes_by_pos=hashes_by_pos,',
    )
    return replace_once(
        src,
        '        actual_hash: Optional[str] = genesis if anchor.n == 0 else chain.hashes_by_pos[anchor.n - 1]',
        '        actual_hash: Optional[str] = genesis if anchor.n == 0 else chain.hashes_by_pos.get(anchor.n)',
    )


def mut_anchor_empty_rebaselines(src: str) -> str:
    # Bypass both halves of the ea7961e empty-anchor guard (the early check in
    # handle_verify_audit and the defense-in-depth check in evaluate_anchors) so
    # an existing 0-byte anchor file silently re-baselines without --anchor-new.
    src = replace_once(
        src,
        '            if not anchor_new and not existing_bytes.strip():\n'
        '                raise CrmError(\n'
        '                    "invalid_args",\n'
        '                    f"Anchor file is empty (pass --anchor-new to initialize it): {anchor_path}",\n'
        '                )',
        '            if False:\n'
        '                raise CrmError(\n'
        '                    "invalid_args",\n'
        '                    f"Anchor file is empty (pass --anchor-new to initialize it): {anchor_path}",\n'
        '                )',
    )
    return replace_once(
        src,
        '    if not anchors:\n'
        '        if not anchor_new:\n'
        '            raise CrmError(\n'
        '                "invalid_args",\n'
        '                "Anchor file is empty (pass --anchor-new to initialize it).",\n'
        '            )',
        '    if not anchors:\n'
        '        if False:\n'
        '            raise CrmError(\n'
        '                "invalid_args",\n'
        '                "Anchor file is empty (pass --anchor-new to initialize it).",\n'
        '            )',
    )


# --- R4 mutants (9) ---

def mut_real_path_check_removed(src: str) -> str:
    return replace_once(
        src,
        '        and outside_repo(db_path)',
        '        and True',
    )


def mut_real_symlink_check_removed(src: str) -> str:
    return replace_once(
        src,
        '    if _ancestor_matches_dir(path, repo_dir):\n        return False\n',
        '',
    )


def mut_real_case_folding_removed(src: str) -> str:
    return replace_once(
        src,
        '        return os.path.samefile(path, repo_dir)',
        '        return os.path.realpath(path) == repo_dir',
    )


def mut_real_nlink_check_removed(src: str) -> str:
    return replace_once(
        src,
        '        and _path_nlink_ok(db_path)',
        '        and True',
    )


def mut_real_init_seeds_demo(src: str) -> str:
    return replace_once(
        src,
        '            create_schema(conn, "real", uuid.uuid4().hex)\n'
        '            counts = query_counts(conn)',
        '            create_schema(conn, "real", uuid.uuid4().hex, seed=load_demo_seed())\n'
        '            counts = query_counts(conn)',
    )


def mut_real_file_mode_umask(src: str) -> str:
    return replace_once(
        src,
        '        _makedirs_0700(os.path.dirname(db_path) or ".")\n'
        '        created_key = _precreate_real_file(db_path)',
        '        os.makedirs(os.path.dirname(db_path) or ".", exist_ok=True)\n'
        '        open(db_path, "ab").close()\n'
        '        _mst = os.stat(db_path)\n'
        '        created_key = (_mst.st_dev, _mst.st_ino)',
    )


def mut_real_anchor_outside_repo_removed(src: str) -> str:
    return replace_once(
        src,
        '    if anchor_path is not None and info.mode == "real" and not outside_repo(anchor_path):',
        '    if False:',
    )


def mut_outside_repo_no_realpath(src: str) -> str:
    return replace_once(
        src,
        '    resolved = os.path.realpath(path)\n'
        '    if _ancestor_matches_dir(resolved, repo_dir) or _physical_ancestor_matches_dir(resolved, repo_dir):\n'
        '        return False\n',
        '',
    )


def mut_outside_repo_lexical_only(src: str) -> str:
    src = replace_once(
        src,
        '    if _physical_ancestor_matches_dir(path, repo_dir):\n        return False\n',
        '',
    )
    return replace_once(
        src,
        '    if _ancestor_matches_dir(resolved, repo_dir) or _physical_ancestor_matches_dir(resolved, repo_dir):',
        '    if _ancestor_matches_dir(resolved, repo_dir):',
    )


# --- R5 mutants (6) ---

def mut_backup_existing_check_removed(src: str) -> str:
    return replace_once(
        src,
        '        fd = os.open(out_path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)',
        '        fd = os.open(out_path, os.O_CREAT | os.O_TRUNC | os.O_RDWR, 0o600)',
    )


def mut_backup_same_dir_check_removed(src: str) -> str:
    return replace_once(
        src,
        '        if _is_same_dir_as_source(out_path, target.path):',
        '        if False:',
    )


def mut_backup_in_repo_check_removed(src: str) -> str:
    return replace_once(
        src,
        '        if info.mode == "real" and not outside_repo(out_path):',
        '        if False:',
    )


def mut_backup_chmod_0400_skipped(src: str) -> str:
    return replace_once(
        src,
        '            os.fchmod(claim_fd, 0o400)',
        '            pass',
    )


def mut_backup_head_hash_from_source(src: str) -> str:
    return replace_once(
        src,
        '            dst_rows = fetch_audit_chain_rows(verify_conn)',
        '            dst_rows = fetch_audit_chain_rows(conn)',
    )


def mut_backup_raw_file_copy(src: str) -> str:
    return replace_once(
        src,
        '            conn.backup(\n'
        '                dst_conn,\n'
        '                pages=-1,\n'
        '                progress=_on_backup_progress,\n'
        '                sleep=BACKUP_BUSY_SLEEP_S,\n'
        '            )',
        '            import shutil as _shutil; _shutil.copyfile(target.path, out_path)',
    )


# --- Audit hardening P1 mutants (schema v5 licence triggers, SQL digests, reconcile, canonical changes) ---

def mut_audit_head_ascending(src: str) -> str:
    return replace_once(
        src,
        '"    SELECT id, action, entity_type, entity_id, changes FROM audit_entries ORDER BY id DESC LIMIT 1",',
        '"    SELECT id, action, entity_type, entity_id, changes FROM audit_entries ORDER BY id ASC LIMIT 1",',
    )


def mut_licence_no_dense_id(src: str) -> str:
    return replace_once(
        src,
        '    return f"NEW.id IS NOT COALESCE((SELECT MAX(id) FROM {table}), 0) + 1"',
        '    return "0"',
    )


def mut_licence_no_unique_check(src: str) -> str:
    return replace_once(
        src,
        '    return f"EXISTS (SELECT 1 FROM {table} WHERE {column} = NEW.{column})"',
        '    return "0"',
    )


def mut_licence_no_ref_exists(src: str) -> str:
    return replace_once(
        src,
        '    return f"NOT EXISTS (SELECT 1 FROM {table} WHERE id = {expr})"',
        '    return "0"',
    )


def mut_licence_no_json_type(src: str) -> str:
    return replace_once(
        src,
        """    return f"json_type(h.changes, '{path}') IS typeof({expr}) AND json_extract(h.changes, '{path}') IS {expr}\"""",
        """    return f"json_extract(h.changes, '{path}') IS {expr}\"""",
    )


def mut_licence_no_key_count(src: str) -> str:
    return replace_once(
        src,
        '    return f"(SELECT COUNT(*) FROM {source}) = {count}"',
        '    return "1"',
    )


def mut_licence_no_from_match(src: str) -> str:
    return replace_once(
        src,
        '    """An update licence\'s `from` must equal the row\'s current value, so an old licence cannot be replayed."""\n'
        '    return _sql_field_eq(path, expr)',
        '    """An update licence\'s `from` must equal the row\'s current value, so an old licence cannot be replayed."""\n'
        '    return "1"',
    )


def mut_followups_no_delete_removed(src: str) -> str:
    return replace_once(
        src,
        '_sql_guard("followups_no_delete", "DELETE", "followups", [], "followups rows are never deleted")',
        '_sql_guard("followups_no_delete", "DELETE", "followups", ["0"], "followups rows are never deleted")',
    )


def mut_contacts_insert_unlicensed(src: str) -> str:
    return replace_once(
        src,
        '                _sql_no_licence("contact.add", "contact", "NEW.id", [(None, 6)], [',
        '                "0" if True else _sql_no_licence("contact.add", "contact", "NEW.id", [(None, 6)], [',
    )


def mut_notes_update_allowed(src: str) -> str:
    return replace_once(
        src,
        '_sql_guard("notes_no_update", "UPDATE", "notes", [], "notes are append-only")',
        '_sql_guard("notes_no_update", "UPDATE", "notes", ["0"], "notes are append-only")',
    )


def mut_contact_add_data_before_audit(src: str) -> str:
    return replace_once(
        src,
        '        audit_id = audited_write(\n'
        '            conn, actor,\n'
        '            AuditDraft("contact.add", "contact", contact_id, contact, created_at),\n'
        '            DataStatement(\n'
        '                "INSERT INTO contacts (id, kind, name, email, created_at) VALUES (?, ?, ?, ?, ?)",\n'
        '                (contact_id, args["kind"], args["name"], args["email"], created_at),\n'
        '            ),\n'
        '        )',
        '        conn.execute(\n'
        '            "INSERT INTO contacts (id, kind, name, email, created_at) VALUES (?, ?, ?, ?, ?)",\n'
        '            (contact_id, args["kind"], args["name"], args["email"], created_at),\n'
        '        )\n'
        '        audit_id = _append_audit(conn, actor, "contact.add", "contact", contact_id, contact, created_at)',
    )


def mut_audited_write_skips_rowcount(src: str) -> str:
    return replace_once(src, "    if cursor.rowcount != 1:", "    if False:")


def mut_classify_skips_trigger_sql(src: str) -> str:
    return replace_once(
        src,
        '    if not (_schema_sql_matches_shipped(conn, "trigger") and _schema_sql_matches_shipped(conn, "view")):',
        '    if not _schema_sql_matches_shipped(conn, "view"):',
    )


def mut_classify_skips_table_sql(src: str) -> str:
    return replace_once(
        src,
        '    if not _schema_sql_matches_shipped(conn, "table"):\n        return False',
        '    if False:\n        return False',
    )


def mut_reconcile_ignores_unaudited(src: str) -> str:
    return replace_once(
        src,
        '                problems.append(ReconcileProblem(table, row_id, "unaudited_row"))',
        '                pass',
    )


def mut_reconcile_ignores_fields_differ(src: str) -> str:
    return replace_once(
        src,
        '                    problems.append(ReconcileProblem(table, row_id, "fields_differ"))',
        '                    pass',
    )


def mut_reconcile_ignores_missing(src: str) -> str:
    return replace_once(
        src,
        '                problems.append(ReconcileProblem(table, row_id, "audited_but_missing"))',
        '                pass',
    )


def mut_reconcile_tombstone_matches(src: str) -> str:
    return replace_once(
        src,
        '            elif want[row_id] is None:\n                unverifiable += 1',
        '            elif want[row_id] is None:\n                checked += 1',
    )


def mut_reconcile_skipped_for_real(src: str) -> str:
    return replace_once(
        src,
        '        if info.mode == "real" and info.schema_version == SCHEMA_VERSION:\n            # Mandatory for current real DBs',
        '        if False:\n            # Mandatory for current real DBs',
    )


def mut_demo_reconcile_reported_ok(src: str) -> str:
    return replace_once(
        src,
        '        return {"status": "skipped", "checked": 0, "unverifiable": 0, "problems": []}',
        '        return {"status": "ok", "checked": 0, "unverifiable": 0, "problems": []}',
    )


def mut_canonical_check_skipped(src: str) -> str:
    return replace_once(
        src,
        "                elif not is_tombstone and not is_canonical_changes(changes):",
        "                elif False:",
    )


def mut_backup_refuses_older(src: str) -> str:
    return replace_once(
        src,
        '    with open_db(target, write=False) as (conn, info):\n'
        '        if info.mode == "real" and not outside_repo(out_path):',
        '    with open_db(target, write=False) as (conn, info):\n'
        '        if info.schema_version != SCHEMA_VERSION:\n'
        '            raise CrmError("db_error", f"Database schema v{info.schema_version} needs migration: {target.path}")\n'
        '        if info.mode == "real" and not outside_repo(out_path):',
    )


# --- Audit hardening P2 mutants (crm migrate) ---
# Dropping the ORDER BY alone is equivalent (SQLite scans an INTEGER PRIMARY KEY table in id order),
# so the out-of-order mutant copies newest first; the live append-only trigger must refuse it.

def mut_migrate_copy_out_of_order(src: str) -> str:
    return replace_once(
        src,
        'SELECT {cols} FROM {MIGRATE_OLD_AUDIT_TABLE} ORDER BY id")',
        'SELECT {cols} FROM {MIGRATE_OLD_AUDIT_TABLE} ORDER BY id DESC")',
    )


def mut_migrate_skips_head_check(src: str) -> str:
    return replace_once(
        src,
        '    if rows[:n] != pre.audit_rows:\n        failed.append("audit_copy")',
        '    if False:\n        failed.append("audit_copy")',
    )


def mut_migrate_skips_crm_meta_rebuild(src: str) -> str:
    return replace_once(
        src,
        "    _rebuild_audit_entries(conn)\n    _rebuild_crm_meta_triggers(conn)\n",
        "    _rebuild_audit_entries(conn)\n",
    )


def mut_migrate_skips_backup(src: str) -> str:
    return replace_once(
        src,
        "        backup_key = _backup_while_locked(target, info, out_path, pre, held_fd)",
        "        backup_key = None",
    )


def mut_migrate_keeps_schema_version(src: str) -> str:
    return replace_once(
        src,
        '    conn.execute("UPDATE crm_meta SET schema_version = ? WHERE id = 1", (SCHEMA_VERSION,))',
        '    conn.execute("UPDATE crm_meta SET schema_version = ? WHERE id = 1", (info.schema_version,))',
    )


def mut_migrate_skips_anchor_check(src: str) -> str:
    return replace_once(
        src,
        "    if anchor_file is not None:\n        try:\n            # Read-only use",
        "    if False:\n        try:\n            # Read-only use",
    )


def mut_migrate_skips_chain_check(src: str) -> str:
    return replace_once(
        src,
        '    if not chain.ok:\n        raise CrmError(\n            "audit_broken",\n            f"Refusing to migrate',
        '    if False:\n        raise CrmError(\n            "audit_broken",\n            f"Refusing to migrate',
    )


def mut_migrate_skips_reconcile_check(src: str) -> str:
    return replace_once(
        src,
        '    if info.mode == "real":\n        sources = V3_RECONCILE_SOURCES',
        '    if False:\n        sources = V3_RECONCILE_SOURCES',
    )


def mut_migrate_commits_despite_failed_postcheck(src: str) -> str:
    return replace_once(
        src,
        '    if failed:\n        raise CrmError(\n            "db_error",\n            f"Migration post-check failed',
        '    if False:\n        raise CrmError(\n            "db_error",\n            f"Migration post-check failed',
    )


def mut_migrate_appends_no_entry(src: str) -> str:
    return replace_once(
        src,
        '    return _append_audit(conn, actor, "migrate", "database", None, changes, now_utc())',
        "    return int(conn.execute(\"SELECT COALESCE(MAX(id), 0) FROM audit_entries\").fetchone()[0])",
    )


def mut_migrate_backup_out_optional(src: str) -> str:
    return replace_once(
        src,
        '"--backup-out": FlagSpec("backup_out", parse_text, required=True),',
        '"--backup-out": FlagSpec("backup_out", parse_text, required=False),',
    )


def mut_migrate_current_reports_migrated(src: str) -> str:
    return replace_once(
        src,
        '                "migrated": False, "backup": None,',
        '                "migrated": True, "backup": None,',
    )


# --- Audit hardening P3 mutants: verify-audit --anchor-readonly (crm) and scripts/anchor-publish.sh ---

def mut_anchor_readonly_still_appends(src: str) -> str:
    return replace_once(
        src,
        "    if line_to_append is not None and not anchor_readonly:",
        "    if line_to_append is not None:",
    )


def mut_anchor_readonly_creates_missing(src: str) -> str:
    return replace_once(
        src,
        '        elif anchor_readonly:\n            raise CrmError(\n                "invalid_args",\n'
        '                f"Anchor file does not exist (--anchor-readonly never creates it): {anchor_path}",\n            )',
        "        elif anchor_readonly:\n            anchor_new, anchor_readonly = True, False",
    )


def mut_publish_no_ancestry_check(src: str) -> str:
    return replace_once(
        src,
        'if [ -n "$prev" ] && ! g merge-base --is-ancestor "$prev" "$remote" 2>/dev/null; then',
        'if false; then',
    )


def mut_publish_no_append_only_check(src: str) -> str:
    return replace_once(
        src,
        'anchor_check_history "$ANCHOR_CLONE" "$range" "$log_rel" "$tmp" || hist_rc=$?',
        'hist_rc=0',
    )


def mut_publish_no_lineage_pin(src: str) -> str:
    return replace_once(
        src,
        'if [ "$db_id" != "$EXPECT_DB_ID" ]; then',
        'if [ -z "$db_id" ]; then',
    )


def mut_publish_push_failure_alarm(src: str) -> str:
    return replace_once(
        src,
        '    anchor_retry "push to the anchors remote failed',
        '    anchor_alarm 2 "push to the anchors remote failed',
    )


def mut_publish_despite_verify_failure(src: str) -> str:
    return replace_once(
        src,
        'if ! "$CRM" "${verify_args[@]}" > "$ANCHOR_STATE/last_verify.json" 2>"$tmp/verify.err"; then',
        'if ! { "$CRM" "${verify_args[@]}" > "$ANCHOR_STATE/last_verify.json" 2>"$tmp/verify.err" || true; }; then',
    )


def mut_publish_missing_log_not_alarm(src: str) -> str:
    return replace_once(
        src,
        '    if [ "$first" -ne 1 ]; then\n        anchor_alarm 5 "no published log: $log_rel is missing',
        '    if false; then\n        anchor_alarm 5 "no published log: $log_rel is missing',
    )


def mut_publish_unchanged_not_silent(src: str) -> str:
    return replace_once(
        src,
        'if [ -n "$(g status --porcelain -- "$log_rel")" ]; then',
        'if true; then',
    )


def mut_verify_no_history_check(src: str) -> str:
    return replace_once(
        src,
        'anchor_check_history "$clone" HEAD "$log_rel" "$tmp" || hist_rc=$?',
        'hist_rc=0',
    )


# Mutants that patch a file other than crm (path relative to the repo root). The patched file is written
# into the mutant's source dir next to unchanged copies of the other anchor scripts; verify-loop.sh then
# takes scripts/ from there instead of from this checkout.
ANCHOR_SCRIPT_FILES = ("anchor-common.sh", "anchor-publish.sh", "anchor-verify.sh")
MUTANT_TARGETS = {
    "publish_no_ancestry_check": "scripts/anchor-publish.sh",
    "publish_no_append_only_check": "scripts/anchor-publish.sh",
    "publish_no_lineage_pin": "scripts/anchor-publish.sh",
    "publish_push_failure_alarm": "scripts/anchor-publish.sh",
    "publish_despite_verify_failure": "scripts/anchor-publish.sh",
    "publish_missing_log_not_alarm": "scripts/anchor-publish.sh",
    "publish_unchanged_not_silent": "scripts/anchor-publish.sh",
    "verify_no_history_check": "scripts/anchor-verify.sh",
}


# (group, name, expected_failed_step, mutator)
# --- Cadence tier mutants ---

def mut_contact_tier_unaudited(src: str) -> str:
    return replace_once(
        src,
        '        audit_id = audited_write(\n'
        '            conn, actor,\n'
        '            AuditDraft("contact.tier", "contact", contact_id, changes, now_utc()),\n'
        '            DataStatement("UPDATE contacts SET tier_id = ? WHERE id = ?", (new_tier_id, contact_id)),\n'
        '        )',
        '        conn.execute("UPDATE contacts SET tier_id = ? WHERE id = ?", (new_tier_id, contact_id))\n'
        '        audit_id = conn.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM audit_entries").fetchone()[0]',
    )


def mut_tier_set_unaudited(src: str) -> str:
    return replace_once(
        src,
        '        audit_id = audited_write(\n'
        '            conn, actor,\n'
        '            AuditDraft("tier.set", "tier", tier["id"], changes, now_utc()),\n'
        '            DataStatement("UPDATE tiers SET cadence_days = ? WHERE id = ?", (new_days, current["id"])),\n'
        '        )',
        '        conn.execute("UPDATE tiers SET cadence_days = ? WHERE id = ?", (new_days, current["id"]))\n'
        '        audit_id = conn.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM audit_entries").fetchone()[0]',
    )


def mut_tier_add_unaudited(src: str) -> str:
    return replace_once(
        src,
        '        audit_id = audited_write(\n'
        '            conn, actor,\n'
        '            AuditDraft("tier.add", "tier", tier_id, tier, now_utc()),\n'
        '            DataStatement(\n'
        '                "INSERT INTO tiers (id, name, cadence_days) VALUES (?, ?, ?)",\n'
        '                (tier_id, args["name"], args["cadence_days"]),\n'
        '            ),\n'
        '        )',
        '        conn.execute("INSERT INTO tiers (id, name, cadence_days) VALUES (?, ?, ?)", (tier_id, args["name"], args["cadence_days"]))\n'
        '        audit_id = conn.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM audit_entries").fetchone()[0]',
    )


def mut_noop_writes_audit(src: str) -> str:
    return replace_once(
        src,
        '            return info.mode, {"tier": current, "changed": False, "audit_id": None}',
        '            append_audit(conn, actor, "tier.set", "tier", current["id"], {"cadence_days": {"from": old_days, "to": new_days}})\n'
        '            return info.mode, {"tier": current, "changed": False, "audit_id": None}',
    )


def mut_contact_tier_noop_writes_audit(src: str) -> str:
    return replace_once(
        src,
        '            return info.mode, {"contact_id": contact_id, "tier": new_name, "changed": False, "audit_id": None}',
        '            append_audit(conn, actor, "contact.tier", "contact", contact_id, {"tier": {"from": row["tier"], "to": new_name}})\n'
        '            return info.mode, {"contact_id": contact_id, "tier": new_name, "changed": False, "audit_id": None}',
    )


def mut_tier_set_creates_missing(src: str) -> str:
    return replace_once(
        src,
        '            raise CrmError("not_found", f"Tier \'{args[\'name\']}\' was not found; use \'crm tier add\' to create it.")',
        '            cur = conn.execute("INSERT INTO tiers (name, cadence_days) VALUES (?, ?)", (args["name"], args["cadence_days"]))\n'
        '            current = {"id": int(cur.lastrowid), "name": args["name"], "cadence_days": args["cadence_days"]}',
    )


def mut_tier_add_exists_db_error(src: str) -> str:
    return replace_once(
        src,
        '        if _fetch_tier(conn, args["name"]) is not None:',
        '        if False:',
    )


def mut_cadence_days_parser_unbounded(src: str) -> str:
    return replace_once(
        src,
        '    if not BASE10_INT_RE.fullmatch(raw) or not digits or len(digits) > 3 or int(digits) > TIER_CADENCE_MAX_DAYS:',
        '    if not BASE10_INT_RE.fullmatch(raw) or not digits:',
    )


def mut_tier_list_cadence_desc(src: str) -> str:
    return replace_once(
        src,
        '"FROM tiers t ORDER BY t.cadence_days ASC, t.name ASC"',
        '"FROM tiers t ORDER BY t.cadence_days DESC, t.name ASC"',
    )


def mut_tier_list_tiebreak_id(src: str) -> str:
    return replace_once(
        src,
        '"FROM tiers t ORDER BY t.cadence_days ASC, t.name ASC"',
        '"FROM tiers t ORDER BY t.cadence_days ASC, t.id ASC"',
    )


def mut_contact_outputs_drop_tier(src: str) -> str:
    return replace_once(
        src,
        '    "SELECT id, kind, name, email, created_at, tier FROM ("',
        '    "SELECT id, kind, name, email, created_at FROM ("',
    )


def mut_contact_tier_clear_noop(src: str) -> str:
    return replace_once(
        src,
        '        if row["tier_id"] == new_tier_id:',
        '        if args["clear"] or row["tier_id"] == new_tier_id:',
    )


def mut_contact_tier_unknown_db_error(src: str) -> str:
    return replace_once(
        src,
        '            if tier is None:\n'
        '                raise CrmError("not_found", f"Tier \'{args[\'tier\']}\' was not found.")\n',
        '',
    )


def mut_contact_tier_both_accepted(src: str) -> str:
    return replace_once(
        src,
        '        handle_contact_tier,\n        check_contact_tier_args,\n',
        '        handle_contact_tier,\n',
    )


# --- Cadence due and note list mutants (phase 2) ---

def mut_plain_note_resets_clock(src: str) -> str:
    return replace_once(src, 'INTERACTION_CHANNELS = ("call", "email", "meeting")', 'INTERACTION_CHANNELS = ("note", "call", "email", "meeting")')


def mut_cadence_ignores_tier(src: str) -> str:
    return replace_once(
        src,
        '"FROM contacts c LEFT JOIN tiers t ON t.id = c.tier_id WHERE t.id IS NOT NULL"',
        '"FROM contacts c LEFT JOIN tiers t ON t.id = COALESCE(c.tier_id, 1) WHERE t.id IS NOT NULL"',
    )


def mut_cadence_dangling_tier_listed(src: str) -> str:
    return replace_once(
        src,
        '"FROM contacts c LEFT JOIN tiers t ON t.id = c.tier_id WHERE t.id IS NOT NULL"',
        '"FROM contacts c LEFT JOIN tiers t ON t.id = c.tier_id WHERE c.tier_id IS NOT NULL"',
    )


def mut_cadence_uses_contact_created_only(src: str) -> str:
    return replace_once(src, '            best = last_notes.get(row["id"])\n', '            best = None\n')


def mut_cadence_boundary_exclusive(src: str) -> str:
    return replace_once(src, '            if due_dt > as_of_dt:\n                continue\n', '            if due_dt >= as_of_dt:\n                continue\n')


def mut_cadence_counts_future_notes(src: str) -> str:
    return replace_once(src, '            if note_dt > as_of_dt:\n                continue\n', '')


def mut_cadence_wrong_order(src: str) -> str:
    return replace_once(
        src,
        'due_items.sort(key=lambda entry: (-entry[0], entry[1], entry[2]))',
        'due_items.sort(key=lambda entry: (entry[0], entry[1], entry[2]))',
    )


def mut_cadence_order_cadence_desc(src: str) -> str:
    return replace_once(
        src,
        'due_items.sort(key=lambda entry: (-entry[0], entry[1], entry[2]))',
        'due_items.sort(key=lambda entry: (-entry[0], -entry[1], entry[2]))',
    )


def mut_cadence_order_id_desc(src: str) -> str:
    return replace_once(
        src,
        'due_items.sort(key=lambda entry: (-entry[0], entry[1], entry[2]))',
        'due_items.sort(key=lambda entry: (-entry[0], entry[1], -entry[2]))',
    )


def mut_cadence_truncated_false(src: str) -> str:
    return replace_once(src, '        truncated = len(due_items) > args["limit"]\n', '        truncated = False\n')


def mut_cadence_tier_filter_ignored(src: str) -> str:
    return replace_once(
        src,
        '        if tier_filter_id is not None:\n            sql += " AND t.id = ?"\n            params.append(tier_filter_id)\n',
        '',
    )


def mut_cadence_unknown_tier_empty(src: str) -> str:
    return replace_once(
        src,
        '            if tier is None:\n'
        '                raise CrmError("not_found", f"Tier \'{args[\'tier\']}\' was not found; run \'crm tier list\' for tier names.")\n'
        '            tier_filter_id = tier["id"]\n',
        '            if tier is None:\n'
        '                return info.mode, {"as_of": as_of, "due": [], "truncated": False}\n'
        '            tier_filter_id = tier["id"]\n',
    )


def mut_note_list_oldest_first(src: str) -> str:
    return replace_once(src, '" ORDER BY n.id DESC LIMIT ?"', '" ORDER BY n.id ASC LIMIT ?"')


def mut_note_list_sort_by_created_at(src: str) -> str:
    # Sort key no longer matches the --before-id cursor: paging repeats or skips notes.
    return replace_once(src, '" ORDER BY n.id DESC LIMIT ?"', '" ORDER BY n.created_at DESC, n.id DESC LIMIT ?"')


def mut_note_list_before_id_inclusive(src: str) -> str:
    return replace_once(src, 'clauses.append("n.id < ?")', 'clauses.append("n.id <= ?")')


def mut_note_list_since_exclusive(src: str) -> str:
    return replace_once(src, 'clauses.append("n.created_at >= ?")', 'clauses.append("n.created_at > ?")')


def mut_note_list_truncated_false(src: str) -> str:
    return replace_once(
        src,
        'return info.mode, {"notes": notes, "truncated": len(rows) > args["limit"]}',
        'return info.mode, {"notes": notes, "truncated": False}',
    )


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
    ("round1-missed", "empty_changes_on_contact_add", "contact.add", mut_empty_changes_contact_add),
    ("round1-missed", "notes_ordered_descending", "contact.show.before_close", mut_notes_ordered_desc),
    ("round1-missed", "blank_lines_on_stdout", "init", mut_blank_lines_stdout),
    ("round1-missed", "default_as_of_hardcoded", "followup.due.before_close", mut_default_as_of_hardcoded),
    # 5 round-1 originally-caught mutants
    ("round1-caught", "close_not_persisted", "followup.due.after_close", mut_close_not_persisted),
    ("round1-caught", "actor_override_ignored", "guard.blank_actor_override", mut_actor_override_ignored),
    ("round1-caught", "followup_due_ignores_status", "followup.due.before_close", mut_followup_due_ignores_status),
    ("round1-caught", "stdout_noise", "init", mut_stdout_noise),
    ("round1-caught", "wrong_audit_entity_id", "contact.add", mut_wrong_audit_entity_id),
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
    ("round2-new", "contact_list_default_limit_7", "default_limit.twenty", mut_contact_list_default_limit_7),
    ("round2-new", "audit_default_limit_500", "default_limit.twenty", mut_audit_default_limit_500),
    ("round2-new", "audit_default_limit_7", "audit.all", mut_audit_default_limit_7),
    # 22 round-3 mutants from review-verify-3.txt
    ("round3-new", "contact_show_followups_id_desc", "contact.show.before_close", mut_contact_show_followups_id_desc),
    ("round3-new", "contact_show_followups_tiebreak_id_desc", "contact.show.before_close", mut_contact_show_followups_tiebreak_id_desc),
    ("round3-new", "contact_show_followups_id_asc", "contact.show.before_close", mut_contact_show_followups_id_asc),
    ("round3-new", "followup_due_tiebreak_id_desc", "followup.due.before_close", mut_followup_due_tiebreak_id_desc),
    ("round3-new", "note_add_created_at_hardcoded", "note.add.email", mut_note_add_created_at_hardcoded),
    ("round3-new", "followup_add_created_at_hardcoded", "followup.add.full_timestamp", mut_followup_add_created_at_hardcoded),
    ("round3-new", "followup_close_closed_at_hardcoded", "followup.close", mut_followup_close_closed_at_hardcoded),
    ("round3-new", "followup_close_before_created_at", "followup.close", mut_followup_close_before_created_at),
    ("round3-new", "audit_created_at_hardcoded", "audit.all", mut_audit_created_at_hardcoded),
    ("round3-new", "reset_audit_created_at_hardcoded", "reset.audit_verify", mut_reset_audit_created_at_hardcoded),
    ("round3-new", "no_args_prints_help", "preinit.missing_subcommand", mut_no_args_prints_help),
    ("round3-new", "bare_group_prints_help", "preinit.missing_subcommand", mut_bare_group_prints_help),
    ("round3-new", "non_int_id_not_found", "guard.invalid_id", mut_non_int_id_not_found),
    ("round3-new", "zero_id_accepted", "guard.invalid_id", mut_zero_id_accepted),
    ("round3-new", "extra_positional_ignored", "guard.extra_positional", mut_extra_positional_ignored),
    ("round3-new", "actor_accepted_on_init", "guard.actor_on_read", mut_actor_accepted_on_init),
    ("round3-new", "actor_accepted_on_followup_due", "guard.actor_on_read", mut_actor_accepted_on_followup_due),
    ("round3-new", "actor_accepted_on_contact_show", "guard.actor_on_read", mut_actor_accepted_on_contact_show),
    ("round3-new", "actor_accepted_on_audit", "guard.actor_on_read", mut_actor_accepted_on_audit),
    ("round3-new", "name_filter_prefix_only", "contact.list.filter_midstring", mut_name_filter_prefix_only),
    ("round3-new", "blank_email_accepted", "guard.blank_email", mut_blank_email_accepted),
    ("round3-new", "relative_db_from_script_dir", "init.relative_db_cwd", mut_relative_db_from_script_dir),
    # 6 R1 mutants
    ("r1-new", "status_reports_wrong_mode", "status.demo", mut_status_reports_wrong_mode),
    ("r1-new", "legacy_check_skipped", "legacy.refused", mut_legacy_check_skipped),
    ("r1-new", "reset_ignores_mode", "reset.refuses_real", mut_reset_ignores_mode),
    ("r1-new", "second_row_trigger_missing", "meta.insert_or_replace_blocked", mut_second_row_trigger_missing),
    ("r1-new", "expect_mode_ignored", "expect_mode.mismatch", mut_expect_mode_ignored),
    ("r1-new", "manifest_like_wildcard", "status.lookalike_object", mut_manifest_like_wildcard),
    # 4 R2 mutants
    ("r2-new", "audit_triggers_not_created", "audit.append_only", mut_audit_triggers_not_created),
    ("r2-new", "audit_insert_trigger_missing", "audit.append_only", mut_audit_insert_trigger_missing),
    ("r2-new", "genesis_link_unchecked", "audit.append_only", mut_genesis_link_unchecked),
    ("r2-new", "append_audit_skips_prev_hash", "contact.add.duplicates", mut_append_audit_skips_prev_hash),
    # 12 R3 mutants
    ("r3-new", "verify_always_intact", "audit.verify_edit", mut_verify_always_intact),
    ("r3-new", "verify_skips_prev_link", "audit.verify_forged_row", mut_verify_skips_prev_link),
    ("r3-new", "verify_hashes_parsed_changes", "audit.verify_dupkey_rewrite", mut_verify_hashes_parsed_changes),
    ("r3-new", "verify_anchor_ignored", "audit.verify_anchor_mismatch", mut_verify_anchor_ignored),
    ("r3-new", "verify_anchor_exact_match", "audit.verify_anchor_prefix_ok", mut_verify_anchor_exact_match),
    ("r3-new", "verify_anchor_skips_beyond_tail", "audit.verify_anchor_truncated", mut_verify_anchor_skips_beyond_tail),
    ("r3-new", "verify_stops_at_first_break", "audit.verify_edit", mut_verify_stops_at_first_break),
    ("r3-new", "verify_anchor_ignores_b", "audit.verify_anchor_known_bad_prefix", mut_verify_anchor_ignores_b),
    ("r3-new", "verify_anchor_appends_new_break", "audit.verify_anchor_known_bad_new_break", mut_verify_anchor_appends_new_break),
    ("r3-new", "verify_anchor_ignores_r", "audit.verify_anchor_redacted", mut_verify_anchor_ignores_r),
    ("r3-new", "anchor_n_by_row_id", "audit.verify_anchor_gap_baseline", mut_anchor_n_by_row_id),
    ("r3-new", "anchor_empty_rebaselines", "audit.verify_anchor_missing_file", mut_anchor_empty_rebaselines),
    # 9 R4 mutants
    ("r4-new", "real_path_check_removed", "real.in_repo_path_refused", mut_real_path_check_removed),
    ("r4-new", "real_symlink_check_removed", "real.in_repo_symlink_refused", mut_real_symlink_check_removed),
    ("r4-new", "real_case_folding_removed", "real.case_variant_refused", mut_real_case_folding_removed),
    ("r4-new", "real_nlink_check_removed", "real.hardlink_refused", mut_real_nlink_check_removed),
    ("r4-new", "real_init_seeds_demo", "real.loop", mut_real_init_seeds_demo),
    ("r4-new", "real_file_mode_umask", "real.file_mode", mut_real_file_mode_umask),
    ("r4-new", "real_anchor_outside_repo_removed", "real.anchor_in_repo_refused", mut_real_anchor_outside_repo_removed),
    ("r4-new", "outside_repo_no_realpath", "real.in_repo_symlink_refused", mut_outside_repo_no_realpath),
    ("r4-new", "outside_repo_lexical_only", "real.volfs_path_refused", mut_outside_repo_lexical_only),
    # 6 R5 mutants
    ("r5-new", "backup_existing_check_removed", "backup.refuse_existing", mut_backup_existing_check_removed),
    ("r5-new", "backup_same_dir_check_removed", "backup.refuse_same_dir", mut_backup_same_dir_check_removed),
    ("r5-new", "backup_in_repo_check_removed", "backup.refuse_in_repo_real", mut_backup_in_repo_check_removed),
    ("r5-new", "backup_chmod_0400_skipped", "backup.readonly_mode", mut_backup_chmod_0400_skipped),
    ("r5-new", "backup_head_hash_from_source", "backup.demo", mut_backup_head_hash_from_source),
    ("r5-new", "backup_raw_file_copy", "backup.demo", mut_backup_raw_file_copy),
    # Cadence tier mutants
    ("cadence-new", "contact_outputs_drop_tier", "contact.add", mut_contact_outputs_drop_tier),
    ("cadence-new", "tier_list_cadence_desc", "cadence.demo_tiers_seeded", mut_tier_list_cadence_desc),
    ("cadence-new", "tier_add_unaudited", "cadence.tier_add", mut_tier_add_unaudited),
    ("cadence-new", "tier_add_exists_db_error", "cadence.tier_add_exists", mut_tier_add_exists_db_error),
    ("cadence-new", "tier_set_unaudited", "cadence.tier_set_update", mut_tier_set_unaudited),
    ("cadence-new", "tier_set_creates_missing", "cadence.tier_set_missing", mut_tier_set_creates_missing),
    ("cadence-new", "noop_writes_audit", "cadence.tier_set_noop", mut_noop_writes_audit),
    ("cadence-new", "cadence_days_parser_unbounded", "cadence.tier_invalid", mut_cadence_days_parser_unbounded),
    ("cadence-new", "tier_list_tiebreak_id", "cadence.tier_list_order", mut_tier_list_tiebreak_id),
    ("cadence-new", "contact_tier_unaudited", "cadence.contact_tier_set", mut_contact_tier_unaudited),
    ("cadence-new", "contact_tier_noop_writes_audit", "cadence.contact_tier_set", mut_contact_tier_noop_writes_audit),
    ("cadence-new", "contact_tier_clear_noop", "cadence.contact_tier_clear", mut_contact_tier_clear_noop),
    ("cadence-new", "contact_tier_unknown_db_error", "cadence.contact_tier_unknown", mut_contact_tier_unknown_db_error),
    ("cadence-new", "contact_tier_both_accepted", "cadence.contact_tier_both", mut_contact_tier_both_accepted),
    # Cadence due and note list mutants (phase 2)
    ("cadence-due", "cadence_ignores_tier", "cadence.due_demo", mut_cadence_ignores_tier),
    ("cadence-due", "cadence_uses_contact_created_only", "cadence.due_demo", mut_cadence_uses_contact_created_only),
    ("cadence-due", "cadence_boundary_exclusive", "cadence.due_boundary", mut_cadence_boundary_exclusive),
    ("cadence-due", "cadence_counts_future_notes", "cadence.due_after_interaction_note", mut_cadence_counts_future_notes),
    ("cadence-due", "plain_note_resets_clock", "cadence.due_plain_note_does_not_reset", mut_plain_note_resets_clock),
    ("cadence-due", "cadence_tier_filter_ignored", "cadence.due_tier_filter", mut_cadence_tier_filter_ignored),
    ("cadence-due", "cadence_unknown_tier_empty", "cadence.due_tier_filter", mut_cadence_unknown_tier_empty),
    ("cadence-due", "cadence_dangling_tier_listed", "cadence.due_untiered_skipped", mut_cadence_dangling_tier_listed),
    ("cadence-due", "note_list_oldest_first", "notes.list_all", mut_note_list_oldest_first),
    ("cadence-due", "note_list_before_id_inclusive", "notes.list_page", mut_note_list_before_id_inclusive),
    ("cadence-due", "note_list_sort_by_created_at", "notes.list_page_out_of_order", mut_note_list_sort_by_created_at),
    ("cadence-due", "note_list_truncated_false", "notes.list_page", mut_note_list_truncated_false),
    ("cadence-due", "note_list_since_exclusive", "notes.list_since", mut_note_list_since_exclusive),
    ("cadence-due", "cadence_wrong_order", "cadence.due_order", mut_cadence_wrong_order),
    ("cadence-due", "cadence_order_cadence_desc", "cadence.due_order", mut_cadence_order_cadence_desc),
    ("cadence-due", "cadence_order_id_desc", "cadence.due_order", mut_cadence_order_id_desc),
    ("cadence-due", "cadence_truncated_false", "cadence.due_order", mut_cadence_truncated_false),
    # Audit hardening P1 mutants
    ("audit-p1", "audit_head_ascending", "contact.add.duplicates", mut_audit_head_ascending),
    ("audit-p1", "licence_no_dense_id", "audit.dense_id_required", mut_licence_no_dense_id),
    ("audit-p1", "licence_no_unique_check", "audit.licence_replace_refused", mut_licence_no_unique_check),
    ("audit-p1", "licence_no_ref_exists", "audit.licence_mismatch_refused", mut_licence_no_ref_exists),
    ("audit-p1", "licence_no_json_type", "audit.licence_mismatch_refused", mut_licence_no_json_type),
    ("audit-p1", "licence_no_key_count", "audit.licence_mismatch_refused", mut_licence_no_key_count),
    ("audit-p1", "licence_no_from_match", "audit.licence_replay_refused", mut_licence_no_from_match),
    ("audit-p1", "followups_no_delete_removed", "audit.direct_delete_refused", mut_followups_no_delete_removed),
    ("audit-p1", "contacts_insert_unlicensed", "audit.direct_insert_refused", mut_contacts_insert_unlicensed),
    ("audit-p1", "notes_update_allowed", "audit.direct_update_refused", mut_notes_update_allowed),
    ("audit-p1", "contact_add_data_before_audit", "contact.add", mut_contact_add_data_before_audit),
    ("audit-p1", "audited_write_skips_rowcount", "audit.audited_write_one_row", mut_audited_write_skips_rowcount),
    ("audit-p1", "classify_skips_trigger_sql", "audit.trigger_sql_damaged", mut_classify_skips_trigger_sql),
    ("audit-p1", "classify_skips_table_sql", "audit.trigger_sql_damaged", mut_classify_skips_table_sql),
    ("audit-p1", "reconcile_ignores_unaudited", "audit.reconcile_unaudited", mut_reconcile_ignores_unaudited),
    ("audit-p1", "reconcile_ignores_fields_differ", "audit.reconcile_modified", mut_reconcile_ignores_fields_differ),
    ("audit-p1", "reconcile_ignores_missing", "audit.trigger_off_gap", mut_reconcile_ignores_missing),
    ("audit-p1", "reconcile_tombstone_matches", "audit.reconcile_clean", mut_reconcile_tombstone_matches),
    ("audit-p1", "reconcile_skipped_for_real", "audit.reconcile_clean", mut_reconcile_skipped_for_real),
    ("audit-p1", "demo_reconcile_reported_ok", "audit.reconcile_demo_skipped", mut_demo_reconcile_reported_ok),
    ("audit-p1", "canonical_check_skipped", "audit.noncanonical_changes", mut_canonical_check_skipped),
    ("audit-p1", "backup_refuses_older", "audit.older_db_readonly", mut_backup_refuses_older),
    ("audit-p2", "migrate_copy_out_of_order", "migrate.v3_to_v5", mut_migrate_copy_out_of_order),
    ("audit-p2", "migrate_skips_head_check", "migrate.rollback_on_failure", mut_migrate_skips_head_check),
    ("audit-p2", "migrate_skips_crm_meta_rebuild", "migrate.v4_to_v5", mut_migrate_skips_crm_meta_rebuild),
    ("audit-p2", "migrate_skips_backup", "migrate.requires_backup", mut_migrate_skips_backup),
    ("audit-p2", "migrate_keeps_schema_version", "migrate.v3_to_v5", mut_migrate_keeps_schema_version),
    ("audit-p2", "migrate_skips_anchor_check", "migrate.anchor_checked", mut_migrate_skips_anchor_check),
    ("audit-p2", "migrate_skips_chain_check", "migrate.refuses_broken_chain", mut_migrate_skips_chain_check),
    ("audit-p2", "migrate_skips_reconcile_check", "migrate.refuses_reconcile_mismatch", mut_migrate_skips_reconcile_check),
    ("audit-p2", "migrate_commits_despite_failed_postcheck", "migrate.rollback_on_failure", mut_migrate_commits_despite_failed_postcheck),
    ("audit-p2", "migrate_appends_no_entry", "migrate.v3_to_v5", mut_migrate_appends_no_entry),
    ("audit-p2", "migrate_backup_out_optional", "migrate.requires_backup", mut_migrate_backup_out_optional),
    ("audit-p2", "migrate_current_reports_migrated", "migrate.idempotent", mut_migrate_current_reports_migrated),
    ("audit-p3", "anchor_readonly_still_appends", "anchor.readonly_verify", mut_anchor_readonly_still_appends),
    ("audit-p3", "anchor_readonly_creates_missing", "anchor.readonly_verify", mut_anchor_readonly_creates_missing),
    ("audit-p3", "publish_no_ancestry_check", "anchor.remote_rewrite_detected", mut_publish_no_ancestry_check),
    ("audit-p3", "publish_no_append_only_check", "anchor.fast_forward_edit_detected", mut_publish_no_append_only_check),
    ("audit-p3", "publish_no_lineage_pin", "anchor.lineage_pinned", mut_publish_no_lineage_pin),
    ("audit-p3", "publish_push_failure_alarm", "anchor.push_failure_not_alarm", mut_publish_push_failure_alarm),
    ("audit-p3", "publish_despite_verify_failure", "anchor.rewrite_detected", mut_publish_despite_verify_failure),
    ("audit-p3", "publish_missing_log_not_alarm", "anchor.first_publish", mut_publish_missing_log_not_alarm),
    ("audit-p3", "publish_unchanged_not_silent", "anchor.unchanged_silent", mut_publish_unchanged_not_silent),
    ("audit-p3", "verify_no_history_check", "anchor.verify_fresh_clone", mut_verify_no_history_check),
]

_stale_targets = sorted(set(MUTANT_TARGETS) - {m[1] for m in MUTANTS})
if _stale_targets:
    raise RuntimeError(f"MUTANT_TARGETS names mutants not in MUTANTS: {_stale_targets}")


def parse_shard(raw: str) -> Optional[Tuple[int, int]]:
    """Parse MUTANT_SHARD=k/n (1-based, 1 <= k <= n). Empty/unset means no sharding."""
    if raw == "":
        return None
    parts = raw.split("/")
    if (
        len(parts) != 2
        or not all(p.isascii() and p.isdigit() for p in parts)
        or any(p.startswith("0") for p in parts)
    ):
        print(
            f"FAIL: invalid MUTANT_SHARD={raw!r}: expected k/n with integers 1 <= k <= n (e.g. 1/3)",
            file=sys.stderr,
        )
        sys.exit(2)
    k, n = int(parts[0]), int(parts[1])
    if not 1 <= k <= n:
        print(
            f"FAIL: invalid MUTANT_SHARD={raw!r}: expected k/n with integers 1 <= k <= n (e.g. 1/3)",
            file=sys.stderr,
        )
        sys.exit(2)
    return k, n


shard = parse_shard(os.environ.get("MUTANT_SHARD", ""))
list_only_raw = os.environ.get("MUTANT_LIST_ONLY", "")
if list_only_raw not in ("", "0", "1"):
    print(f"FAIL: invalid MUTANT_LIST_ONLY={list_only_raw!r}: expected 0 or 1", file=sys.stderr)
    sys.exit(2)
list_only = list_only_raw == "1"


def parse_verify_timeout(raw: str) -> int:
    """Parse MUTANT_VERIFY_TIMEOUT (seconds, positive integer). Empty/unset means 600."""
    if raw == "":
        return 600
    if not (raw.isascii() and raw.isdigit()) or raw.startswith("0"):
        print(
            f"FAIL: invalid MUTANT_VERIFY_TIMEOUT={raw!r}: expected a positive integer number of seconds (e.g. 600)",
            file=sys.stderr,
        )
        sys.exit(2)
    return int(raw)


verify_timeout = parse_verify_timeout(os.environ.get("MUTANT_VERIFY_TIMEOUT", ""))

# Select by index in the fixed MUTANTS order; skipped mutants never enter the run loop,
# so they cannot be counted as caught, missed, or wrong-step.
if shard is None:
    selected_mutants = list(MUTANTS)
else:
    selected_mutants = [m for i, m in enumerate(MUTANTS) if i % shard[1] == shard[0] - 1]
    print(
        f"shard {shard[0]}/{shard[1]}: {len(selected_mutants)} of {len(MUTANTS)} mutants",
        file=sys.stderr if list_only else sys.stdout,
        flush=True,
    )

if list_only:
    for _group, name, _expected_step, _mutator in selected_mutants:
        print(name)
    sys.exit(0)

orig_crm = (source_dir / "crm").read_text(encoding="utf-8")
orig_demo = (source_dir / "demo.json").read_text(encoding="utf-8")
# Anchor scripts for script mutants: from SOURCE_DIR/scripts when it has them, else from this checkout
# (the same fallback verify-loop.sh uses).
anchor_scripts_dir = source_dir / "scripts"
if not (anchor_scripts_dir / "anchor-publish.sh").is_file():
    anchor_scripts_dir = default_repo_dir / "scripts"


class VerifyTimeout(Exception):
    pass


def run_verify_against(repo_copy: Path, ev_dir: Path) -> Tuple[int, Optional[str], str]:
    """Run verify-loop.sh against repo_copy. Raises VerifyTimeout after verify_timeout seconds,
    having killed the whole process group so no verify-loop child keeps running."""
    env = os.environ.copy()
    env["VERIFY_EVIDENCE_DIR"] = str(ev_dir)
    proc = subprocess.Popen(
        [str(verify_script), str(repo_copy)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        proc.communicate(timeout=verify_timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.communicate()
        raise VerifyTimeout()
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
    try:
        ctrl_rc, ctrl_failed, ctrl_detail = run_verify_against(ctrl_repo, ctrl_ev)
    except VerifyTimeout:
        print(
            f"[FAIL] control (unmutated) timed out after {verify_timeout}s; "
            f"raise MUTANT_VERIFY_TIMEOUT (seconds, default 600) if the verify loop is just slow",
            file=sys.stderr,
        )
        sys.exit(1)
    if ctrl_rc != 0 or ctrl_failed is not None:
        print(f"[FAIL] control (unmutated) exited {ctrl_rc}: {ctrl_detail}", file=sys.stderr)
        sys.exit(1)
    print(f"[PASS] control (unmutated): exit 0 ({ctrl_detail})")

    caught = 0
    missed: List[str] = []
    timed_out: List[str] = []
    wrong_step: List[str] = []
    group_counts: dict[str, List[int]] = {}

    for group, name, expected_step, mutator in selected_mutants:
        counts = group_counts.setdefault(group, [0, 0])
        counts[1] += 1
        target = MUTANT_TARGETS.get(name, "crm")
        orig_target = orig_crm if target == "crm" else (anchor_scripts_dir / Path(target).name).read_text(encoding="utf-8")
        patched = mutator(orig_target)
        if patched == orig_target:
            raise RuntimeError(f"Mutator {name} produced no diff")
        m_repo = tmp_root / f"mutant-{name}"
        m_ev = tmp_root / f"ev-{name}"
        m_repo.mkdir()
        m_crm = m_repo / "crm"
        m_crm.write_text(patched if target == "crm" else orig_crm, encoding="utf-8")
        m_crm.chmod(m_crm.stat().st_mode | stat.S_IXUSR)
        (m_repo / "demo.json").write_text(orig_demo, encoding="utf-8")
        if target != "crm":
            (m_repo / "scripts").mkdir()
            for script_name in ANCHOR_SCRIPT_FILES:
                body = (anchor_scripts_dir / script_name).read_text(encoding="utf-8")
                m_script = m_repo / "scripts" / script_name
                m_script.write_text(patched if script_name == Path(target).name else body, encoding="utf-8")
                m_script.chmod(0o755)

        try:
            rc, failed_step, detail = run_verify_against(m_repo, m_ev)
        except VerifyTimeout:
            # A mutant that hangs the verify loop is never counted as caught.
            timed_out.append(name)
            print(f"[TIMEOUT] ({group}) {name}: verify loop killed after {verify_timeout}s (expected failed_step={expected_step}); not caught")
            continue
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
    print(f"Mutation check summary: {caught}/{len(selected_mutants)} caught on expected step ({breakdown})")
    if missed:
        print(f"Uncaught mutants: {', '.join(missed)}", file=sys.stderr)
    if timed_out:
        print(f"Timed out (not caught, MUTANT_VERIFY_TIMEOUT={verify_timeout}s): {', '.join(timed_out)}", file=sys.stderr)
    if wrong_step:
        print(f"Wrong failing step: {', '.join(wrong_step)}", file=sys.stderr)
    if missed or timed_out or wrong_step:
        sys.exit(1)
finally:
    shutil.rmtree(tmp_root, ignore_errors=True)
PY
