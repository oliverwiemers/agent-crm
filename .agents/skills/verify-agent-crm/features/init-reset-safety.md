# Init and reset safety

Init and reset safety ensures `./crm init` creates a schema v3 `demo` database only when absent or empty (or an empty schema v3 `real` database with `--mode real` at an explicit outside-repo path), `./crm reset` requires explicit confirmation, an actor, and a resettable mode (`demo`, `legacy_v1`, older `demo`, or absent), `AGENT_CRM_EXPECT_MODE` blocks mode mismatches, `crm_meta` and `audit_entries` triggers guard metadata and append-only history, and neither command corrupts non-`agent-crm`, damaged, newer, or `real` files.

## Sub-features

- `init-create-and-idempotent` seeds `demo.json` on an absent or zero-byte DB path, creates an empty `real` DB with `--mode real` at a valid outside-repo path (refusing zero-byte files with a hint to remove them and refusing mode switches on existing DBs), and leaves an existing `agent-crm` DB untouched on repeat calls while preserving its existing mode.
- `init-parent-dirs` creates missing parent directories for `AGENT_CRM_DB` or default `data/crm.db`.
- `reset-guards` requires both `--yes` (exact flag) and an actor before wiping data and audit history.
- `reset-wipe-and-audit` rebuilds schema v3 in one `BEGIN IMMEDIATE` transaction, drops tables children first, starts a new audit chain with a new `db_id`, reloads `demo.json`, and writes one `reset` audit entry with `entity_type: "database"` and `entity_id: null`.
- `legacy-v1-and-real-guard` refuses legacy v1 databases on reads/`init` with a reset hint, rebuilds them to v3 via `reset --yes`, and refuses `reset --yes` on `real`-mode databases with `refused` leaving bytes unchanged.
- `meta-triggers` blocks second inserts (including `INSERT OR REPLACE`), updates to `mode`/`db_id`/`id`/`created_at`/`genesis_hash`, and deletes on `crm_meta`.
- `expect-mode-guard` enforces `AGENT_CRM_EXPECT_MODE` on reads, writes, and file creation (`init`/`reset`), returning `refused` on mismatches or invalid values without creating or modifying files.
- `non-crm-file-protection` refuses to modify non-SQLite files, SQLite files missing required `agent-crm` tables, or damaged/newer/unknown-mode databases.

## How to get to it (user POV)

- Run `./crm init [--mode <demo|real>]` in a terminal.
- Run `./crm reset --yes [--actor <name>]` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json` with no `data/crm.db` yet.
- `AGENT_CRM_DB` is unset or points inside `$WORK_DIR`.
- `AGENT_CRM_ACTOR` and `AGENT_CRM_EXPECT_MODE` are unset in the shell session (or cleared with `env -u AGENT_CRM_ACTOR -u AGENT_CRM_EXPECT_MODE` when testing guards).

- **Fail read before init.** Run `./crm contact list` before creating a database. Exit code is `1`, `error.code` is `"db_error"`, and no `data/crm.db` file is created.
- **Seed a zero-byte file.** Create an empty file (`mkdir -p "$WORK_DIR/data" && : > "$WORK_DIR/data/crm.db"`) and run `./crm init`. Exit code is `0`, `data.created` is `true`, counts match `demo.json` (`4`, `3`, `4`), and `audit_entries` is `0`.
- **Create missing parent directories.** Run `AGENT_CRM_DB="$WORK_DIR/nested/deep/crm.db" ./crm init`. Exit code is `0`, `data.created` is `true`, and `$WORK_DIR/nested/deep/crm.db` exists.
- **Confirm init idempotency.** Run `./crm contact add --kind person --name "Temp Contact" --actor "outreach-agent"`, then run `./crm init` again. Exit code is `0`, `data.created` is `false`, `data.contacts` is `5`, and `data.audit_entries` is `1`.
- **Verify reset safety guards.** Run `./crm reset --actor "triage-agent"` (missing `--yes`), `./crm reset --y --actor "triage-agent"` (abbreviated flag), and `env -u AGENT_CRM_ACTOR ./crm reset --yes` (missing actor). The first two exit `2` with `invalid_args`, and the third exits `2` with `missing_actor`. The added contact remains intact.
- **Execute reset.** Run `./crm reset --yes --actor "triage-agent"`. Exit code is `0`, `command` is `"reset"`, `data.contacts` returns to `4`, `data.audit_entries` is `1`, and `data.audit_id` is `1`. Run `./crm audit` to confirm only the `reset` entry exists with `entity_type: "database"`, `entity_id: null`, and `changes: {"contacts": 4, "notes": 3, "followups": 4}`.
- **Verify non-CRM file protection (`init` on both files is driven by `verify-loop.sh`; `reset` on `BAD_DB` and `init`/`reset`/`status` on `zero_tables.db` are covered by `tests/test_crm.py`).** Write `"not a sqlite file\n"` to `BAD_DB="$WORK_DIR/other.db"`, and create a non-empty zero-table SQLite file with `python3 -c 'import sqlite3, sys; c=sqlite3.connect(sys.argv[1]); c.execute("CREATE TABLE t(x)"); c.execute("DROP TABLE t"); c.commit(); c.close()' "$WORK_DIR/zero_tables.db"`. Run `AGENT_CRM_DB="$BAD_DB" ./crm init`, `AGENT_CRM_DB="$BAD_DB" ./crm reset --yes --actor ops`, and `AGENT_CRM_DB="$WORK_DIR/zero_tables.db" ./crm init`. All three exit `1` with `error.code` equal to `"db_error"`, and neither file's bytes change.
- **Verify legacy v1 refusal and rebuild.** Create a v1 database with only the four v1 tables (no `crm_meta`). Run `./crm contact list` and `./crm init` against it: both exit `1` with `error.code` equal to `"db_error"` and a reset hint, leaving bytes unchanged. Then run `./crm reset --yes --actor "triage-agent"`: exit code is `0`, `mode` is `"demo"`, counts match `demo.json`, and `./crm status` reports `kind: "current"` and `schema_version: 3`.
- **Verify `real` mode reset refusal and `crm_meta` triggers.** Against a schema v3 database with `mode: "real"` at an explicit outside-repo path (outside `$WORK_DIR`), run `./crm reset --yes --actor "triage-agent"`. Exit code is `1`, `error.code` is `"refused"`, and the file bytes are unchanged; plain `./crm init` preserves `mode: "real"` with `created: false`. Against an initialized demo database, confirm `sqlite3` `INSERT OR REPLACE INTO crm_meta ...` fails with `IntegrityError`. See [`modes-and-paths.md`](./modes-and-paths.md) for the full `init --mode real` and path-guard recipes.
- **Verify `AGENT_CRM_EXPECT_MODE` mismatch and on-create guard.** Run `AGENT_CRM_EXPECT_MODE=real ./crm contact list` and `AGENT_CRM_EXPECT_MODE=invalid ./crm contact list` on a demo database (both exit `1` with `"refused"`). On an absent path, run `AGENT_CRM_EXPECT_MODE=real ./crm init` and `AGENT_CRM_EXPECT_MODE=real ./crm reset --yes --actor ops` (both exit `1` with `"refused"` and create no file).
- **Verify missing or invalid `demo.json` handling (covered by `python3 -m unittest discover -s tests`; not driven by `verify-loop.sh`).** Create `$WORK_DIR/bad-seed/`, copy only `crm` into it (no `demo.json`), and run `(cd "$WORK_DIR/bad-seed" && ./crm init)`. Exit code is `1`, `error.code` is `"db_error"`, and `$WORK_DIR/bad-seed/data/crm.db` is not created.
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records command outputs and byte-equality checks on `$BAD_DB` and `$WORK_DIR/zero_tables.db`.

## Gotchas

- Never run `./crm reset --yes` with `AGENT_CRM_DB` unset inside the real working tree. Always run inside a temp copy or with a temp `AGENT_CRM_DB`.
- A non-empty SQLite file with zero tables still counts as non-`agent-crm` and returns `db_error` without modification.
- If `demo.json` is missing, unreadable, or fails schema constraints, `init` leaves no partial database file behind and `reset` preserves the existing database.
- `init` rejects `--actor` with exit code `2` and `invalid_args`.
