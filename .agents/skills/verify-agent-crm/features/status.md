# Status

Status inspects a database path read-only without creating or modifying it, reporting the file `kind`, `mode`, `schema_version`, `db_id`, table counts, and `expect_mode_ok`.

## Sub-features

- `status-demo` reports `kind: "current"`, `mode: "demo"`, `schema_version: 2`, non-empty `db_id`, current table counts, and `expect_mode_ok: true` on an initialized demo database.
- `status-absent-and-foreign` reports `kind: "absent"` (without creating a file) and `kind: "foreign"` (without modifying bytes) with `null` metadata and counts.
- `status-legacy-and-damaged` reports `kind: "legacy_v1"` on a v1 database and `kind: "damaged"` on a damaged database without modifying bytes.
- `status-expect-mode-exempt` always succeeds even when `AGENT_CRM_EXPECT_MODE` mismatches or is invalid, reporting `expect_mode_ok: false` instead of returning `refused`.

## How to get to it (user POV)

- Run `./crm status` in a terminal.
- Run `AGENT_CRM_DB=/path/to/file.db ./crm status` in a terminal.
- Run `AGENT_CRM_EXPECT_MODE=real ./crm status` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` holds a fresh copy of `crm` and `demo.json`.
- `AGENT_CRM_DB`, `AGENT_CRM_ACTOR`, and `AGENT_CRM_EXPECT_MODE` are unset unless explicitly passed to a command.

- **Inspect an absent path.** Run `AGENT_CRM_DB="$WORK_DIR/missing.db" ./crm status`. Exit code is `0`, top-level `mode` is `null`, `data.kind` is `"absent"`, metadata and counts are `null`, `data.expect_mode_ok` is `true`, and `$WORK_DIR/missing.db` still does not exist.
- **Inspect an initialized demo database.** Run `./crm init`, then `./crm status`. Exit code is `0`, `command` is `"status"`, top-level `mode` and `data.mode` are `"demo"`, `data.kind` is `"current"`, `data.schema_version` is `2`, `data.db_id` is a non-empty string, counts match `demo.json` with `audit_entries: 0`, and `data.expect_mode_ok` is `true`.
- **Confirm `AGENT_CRM_EXPECT_MODE` exemption.** Run `AGENT_CRM_EXPECT_MODE=real ./crm status` and `AGENT_CRM_EXPECT_MODE=invalid ./crm status` against the demo database. Both exit `0` with `data.kind` equal to `"current"` and `data.expect_mode_ok` equal to `false`.
- **Inspect a legacy v1 or damaged file.** Point `AGENT_CRM_DB` at a v1 database (the four v1 tables without `crm_meta`) or a damaged database (for example, zero-row `crm_meta` or a dropped meta trigger) and run `./crm status`. Exit code is `0`, `data.kind` is `"legacy_v1"` or `"damaged"`, and the file bytes are unchanged.
- **Inspect a foreign file.** Write `"not a sqlite file\n"` to `$WORK_DIR/other.db` and run `AGENT_CRM_DB="$WORK_DIR/other.db" ./crm status`. Exit code is `0`, `data.kind` is `"foreign"`, metadata and counts are `null`, and the file bytes are unchanged.
- **Reject `--actor`.** Run `./crm status --actor a`. Exit code is `2` with `error.code` equal to `"invalid_args"`.
- **Proof.** Record command outputs and before/after file byte checks in `$EVIDENCE_DIR/transcript.log`.

## Gotchas

- `status` opens existing files via a percent-encoded `file:...?mode=ro` URI, so it never creates or modifies a database file.
- `status` ignores `AGENT_CRM_ACTOR` and rejects `--actor` with exit `2` and `invalid_args`.
- Because `status` is exempt from `AGENT_CRM_EXPECT_MODE`, callers that want to fail closed on mode mismatch should inspect `data.expect_mode_ok` or rely on the other read/write commands.
