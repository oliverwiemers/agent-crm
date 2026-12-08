# Status

Status inspects a database path and never creates a database file; opening a WAL database may create SQLite `-wal`/`-shm` sidecars, and the `mode=rw` retry rolls back a hot journal. It reports the file `kind`, `mode`, `schema_version`, `db_id`, `head_hash` (for `current` only, `null` otherwise), table counts, `expect_mode_ok`, and `path_ok` (`true` for `demo`, whether the real-mode path rule holds for `real`, or `null` otherwise), and answers for every file kind it can open without refusing on path-rule or `AGENT_CRM_EXPECT_MODE` failures; a path that is not a readable regular file is `db_error`.

## Sub-features

- `status-demo` reports `kind: "current"`, `mode: "demo"`, `schema_version: 3`, a 32-lowercase-hex `db_id`, a 64-lowercase-hex `head_hash` (genesis hash when empty, latest audit row hash after writes), current table counts, `expect_mode_ok: true`, and `path_ok: true` on an initialized demo database.
- `status-absent-and-foreign` reports `kind: "absent"` (without creating a file) and `kind: "foreign"` (without modifying bytes) with `null` metadata, `head_hash`, counts, `expect_mode_ok`, and `path_ok`.
- `status-legacy-and-damaged` reports `kind: "legacy_v1"` (null metadata, `head_hash`, `expect_mode_ok`, and `path_ok`, integer counts) on a v1 database and `kind: "damaged"` (all metadata, `head_hash`, counts, `expect_mode_ok`, and `path_ok` null) on a damaged database — including a demo DB with a lookalike `sqlitex_shadow` table — without modifying bytes.
- `status-expect-mode-exempt` always succeeds even when `AGENT_CRM_EXPECT_MODE` mismatches or is invalid, or when a `real` database fails the path guard, reporting `expect_mode_ok: false` / `path_ok: false` (or `null` when `mode` is `null`) instead of returning `refused`.

## How to get to it (user POV)

- Run `./crm status` in a terminal.
- Run `AGENT_CRM_DB=/path/to/file.db ./crm status` in a terminal.
- Run `AGENT_CRM_EXPECT_MODE=real ./crm status` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json`.
- `AGENT_CRM_DB`, `AGENT_CRM_ACTOR`, and `AGENT_CRM_EXPECT_MODE` are unset unless explicitly passed to a command.

- **Inspect an absent path.** Run `AGENT_CRM_DB="$WORK_DIR/missing.db" ./crm status`. Exit code is `0`, top-level `mode` is `null`, `data.kind` is `"absent"`, metadata, counts, and `data.expect_mode_ok` are `null`, and `$WORK_DIR/missing.db` still does not exist.
- **Inspect an initialized demo database.** Run `./crm init`, then `./crm status`. Exit code is `0`, `command` is `"status"`, top-level `mode` and `data.mode` are `"demo"`, `data.kind` is `"current"`, `data.schema_version` is `3`, `data.db_id` is a 32-character lowercase hex string, `data.head_hash` is a 64-character lowercase hex string (the genesis hash while `audit_entries` is `0`), counts match `demo.json` with `audit_entries: 0`, `data.expect_mode_ok` is `true`, and `data.path_ok` is `true`.
- **Confirm `AGENT_CRM_EXPECT_MODE` exemption.** Run `AGENT_CRM_EXPECT_MODE=real ./crm status` and `AGENT_CRM_EXPECT_MODE=invalid ./crm status` against the demo database. Both exit `0` with `data.kind` equal to `"current"` and `data.expect_mode_ok` equal to `false`.
- **Inspect a legacy v1 or damaged file.** Point `AGENT_CRM_DB` at a v1 database (the four v1 tables without `crm_meta`) or a damaged database (for example, zero-row `crm_meta`, a dropped meta trigger, or an extra `sqlitex_shadow` table) and run `./crm status`. Exit code is `0`, `data.kind` is `"legacy_v1"` (counts populated, metadata and `expect_mode_ok` `null`) or `"damaged"` (metadata, counts, and `expect_mode_ok` `null`), and the file bytes are unchanged.
- **Inspect a foreign file.** Write `"not a sqlite file\n"` to `$WORK_DIR/other.db` and run `AGENT_CRM_DB="$WORK_DIR/other.db" ./crm status`. Exit code is `0`, `data.kind` is `"foreign"`, metadata, counts, and `expect_mode_ok` are `null`, and the file bytes are unchanged.
- **Reject `--actor`.** Run `./crm status --actor a`. Exit code is `2` with `error.code` equal to `"invalid_args"`.
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records command outputs and before/after file byte checks.

## Gotchas

- `status` opens existing files via a percent-encoded `file://...?mode=ro` URI, retrying once with `mode=rw` on a regular file if needed for hot-journal or WAL recovery. It never creates a database file; opening a WAL database may create SQLite `-wal`/`-shm` sidecars, and the `mode=rw` retry rolls back a hot journal. A path that is not a readable regular file (such as a directory, an unreadable file, or a path under a regular file) returns `db_error`.
- `status` ignores `AGENT_CRM_ACTOR` and rejects `--actor` with exit `2` and `invalid_args`.
- Because `status` is exempt from `AGENT_CRM_EXPECT_MODE` and real-mode path refusal, callers that want to fail closed on mode or path mismatch should inspect `data.expect_mode_ok` and `data.path_ok` or rely on the other read/write commands.
