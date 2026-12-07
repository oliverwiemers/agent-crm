# Init and reset safety

Init and reset safety ensures `./crm init` creates a database only when absent or empty, `./crm reset` requires explicit confirmation and an actor, and neither command corrupts non-`agent-crm` files.

## Sub-features

- `init-create-and-idempotent` seeds `demo.json` on an absent or zero-byte DB path and leaves an existing `agent-crm` DB untouched on repeat calls.
- `init-parent-dirs` creates missing parent directories for `AGENT_CRM_DB` or default `data/crm.db`.
- `reset-guards` requires both `--yes` (exact flag) and an actor before wiping data and audit history.
- `reset-wipe-and-audit` wipes all tables, reloads `demo.json`, and writes one `reset` audit entry with `entity_type: "database"` and `entity_id: null`.
- `non-crm-file-protection` refuses to modify non-SQLite files or SQLite files missing required `agent-crm` tables.

## How to get to it (user POV)

- Run `./crm init` in a terminal.
- Run `./crm reset --yes [--actor <name>]` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` holds a fresh copy of `crm` and `demo.json` with no `data/crm.db` yet.
- `AGENT_CRM_DB` is unset or points inside `$WORK_DIR`.

- **Fail read before init.** Run `./crm contact list` before creating a database. Exit code is `1`, `error.code` is `"db_error"`, and no `data/crm.db` file is created.
- **Seed a zero-byte file.** Create an empty file (`: > "$WORK_DIR/data/crm.db"` after `mkdir -p "$WORK_DIR/data"`) and run `./crm init`. Exit code is `0`, `data.created` is `true`, counts match `demo.json` (`4`, `3`, `4`), and `audit_entries` is `0`.
- **Confirm init idempotency.** Add a contact, then run `./crm init` again. Exit code is `0`, `data.created` is `false`, `data.contacts` is `5`, and `data.audit_entries` is `1`.
- **Verify reset safety guards.** Run `./crm reset` (missing `--yes`), `./crm reset --y --actor ops` (abbreviated flag), and `./crm reset --yes` (missing actor). The first two exit `2` with `invalid_args`, and the third exits `2` with `missing_actor`. The added contact remains intact.
- **Execute reset.** Run `./crm reset --yes --actor "triage-agent"`. Exit code is `0`, `command` is `"reset"`, `data.contacts` returns to `4`, `data.audit_entries` is `1`, and `data.audit_id` is `1`. Run `./crm audit` to confirm only the `reset` entry exists with `entity_type: "database"`, `entity_id: null`, and `changes: {"contacts": 4, "notes": 3, "followups": 4}`.
- **Verify non-CRM file protection.** Write `"not a sqlite file\n"` to a temp path `BAD_DB="$WORK_DIR/other.db"`, then run `AGENT_CRM_DB="$BAD_DB" ./crm init` and `AGENT_CRM_DB="$BAD_DB" ./crm reset --yes --actor ops`. Both exit `1` with `error.code` equal to `"db_error"`, and `$BAD_DB` bytes remain unchanged.
- **Proof.** Record command outputs and byte-equality checks on `$BAD_DB` in `$EVIDENCE_DIR/transcript.log`.

## Gotchas

- Never run `./crm reset --yes` with `AGENT_CRM_DB` unset inside the real working tree. Always run inside a temp copy or with a temp `AGENT_CRM_DB`.
- A non-empty SQLite file with zero tables still counts as non-`agent-crm` and returns `db_error` without modification.
- If `demo.json` is missing, unreadable, or fails schema constraints, `init` leaves no partial database file behind and `reset` preserves the existing database.
- `init` rejects `--actor` with exit code `2` and `invalid_args`.
