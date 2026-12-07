# agent-crm

`agent-crm` is a local command-line CRM built for AI agents that have shell access. It has no web UI, no MCP server, and no HTTP API on purpose. The CLI runs on Python 3 with the standard library only, stores all data in one local SQLite file, and makes no network calls. Only demo data ships in this repository. Every write records an audit entry that stores which actor changed what and when.

## Install

You need Python 3 with the standard `sqlite3` module, which is available on macOS and Linux developer machines with no package downloads.

Clone the repository and create the local database from the shipped demo data:

```sh
git clone <repo-url> agent-crm
cd agent-crm
./crm reset
```

## Run the CRM loop

Every write command requires an actor name from `--actor <name>` or the `AGENT_CRM_ACTOR` environment variable. When both are set, `--actor` takes precedence. Read commands and `./crm reset` do not require an actor.

Run these commands top to bottom on a fresh clone against the demo data:

```sh
export AGENT_CRM_ACTOR="outreach-agent"

# 1. Add a contact. Use --kind person or --kind organization.
CONTACT_ID=$(./crm contact add --kind person --name "Ada Lovelace" --email "ada@example.com" \
	| python3 -c "import json, sys; print(json.load(sys.stdin)['data']['contact']['id'])")

# 2. Log a note or interaction. Channel defaults to note, and accepts call, email, or meeting.
./crm note add --contact "$CONTACT_ID" --channel email --body "Sent v1 project scope."

# 3. Set a follow-up. Due accepts YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ in UTC.
FOLLOWUP_ID=$(./crm followup add --contact "$CONTACT_ID" --summary "Review scope reply" --due "$(date -u +%Y-%m-%d)" \
	| python3 -c "import json, sys; print(json.load(sys.stdin)['data']['followup']['id'])")

# 4. List follow-ups due now. Output includes due demo items and the follow-up above.
./crm followup due

# 5. Close the follow-up. Pass --actor to override AGENT_CRM_ACTOR on one command.
./crm followup close "$FOLLOWUP_ID" --actor "triage-agent"
```

A date-only `--due` value such as `2026-12-07` is stored as `2026-12-07T00:00:00Z`. Pass `--before <timestamp>` to `./crm followup due` to list open follow-ups due at or before another UTC date or timestamp.

## Output contract

### Data shape

The database stores four record types. All timestamps use UTC ISO 8601 format, such as `2026-12-07T15:00:00Z`.

| Record | Fields |
| --- | --- |
| `contact` | `id` integer, `kind` `"person"` or `"organization"`, `name` string, `email` string or `null`, `created_at` string |
| `note` | `id` integer, `contact_id` integer, `channel` `"note"`, `"call"`, `"email"`, or `"meeting"`, `body` string, `created_at` string |
| `followup` | `id` integer, `contact_id` integer, `summary` string, `due_at` string, `status` `"open"` or `"closed"`, `created_at` string, `closed_at` string or `null` |
| `audit_entry` | `id` integer, `actor` string, `action` string, `entity_type` `"contact"`, `"note"`, or `"followup"`, `entity_id` integer, `changes` object, `created_at` string |

### JSON envelope and exit codes

Every command prints one JSON object to `stdout` and prints nothing else to `stdout`. Top-level keys are stable across all commands. Each write commits the record change and its `audit_entry` in one SQLite transaction.

On success, the process exits with code `0`, sets `ok` to `true`, and puts the result in `data`:

```json
{"ok": true, "command": "contact.add", "data": {"contact": {"id": 3, "kind": "person", "name": "Ada Lovelace", "email": "ada@example.com", "created_at": "2026-12-07T15:00:00Z"}, "audit_id": 7}}
```

Each command returns fixed keys inside `data`:

- `reset` returns `db_path`, `contacts`, `notes`, `followups`, and `audit_entries`.
- `contact.add` returns `contact` and `audit_id`.
- `note.add` returns `note` and `audit_id`.
- `followup.add` returns `followup` and `audit_id`.
- `followup.due` returns `as_of` and `followups`.
- `followup.close` returns `followup` and `audit_id`.
- `audit` returns `entries`.

On error, the process exits with a non-zero code, sets `ok` to `false`, and returns `error` with `code` and `message`:

```json
{"ok": false, "command": "contact.add", "error": {"code": "missing_actor", "message": "Provide --actor or set AGENT_CRM_ACTOR."}}
```

Exit code `2` returns `invalid_args` or `missing_actor`. Exit code `1` returns `not_found`, `already_closed`, or `db_error`.

## Audit trail

Every write command appends one `audit_entry` whose `action` is `contact.add`, `note.add`, `followup.add`, or `followup.close`. Entries return newest first, from highest `id` to lowest `id`.

Read the 20 most recent entries or filter by actor and limit:

```sh
./crm audit
./crm audit --actor outreach-agent --limit 10
```

## Storage and reset

All data lives in one local SQLite file at `data/crm.db`, which Git ignores. Set `AGENT_CRM_DB` to another file path when you want to store personal data outside this repository.

Only synthetic demo records ship in `demo.json`. Run `./crm reset` at any time to replace the SQLite file with a fresh copy of `demo.json`:

```sh
./crm reset
```
