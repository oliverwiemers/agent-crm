# agent-crm

`agent-crm` is a local command-line CRM for AI agents that have shell access. It has no web UI, no MCP server, and no HTTP API. The CLI runs on Python 3 with the standard library only, stores all data in one local SQLite file, and makes no network calls. The default in-repo database is for synthetic demo data only. See [Using real data](#using-real-data) before storing real contacts. Every write command records an audit entry that stores which actor changed what and when.

## Install

You need Python 3.9 or newer with the standard `sqlite3` module. On macOS, `/usr/bin/python3` may prompt to install Xcode Command Line Tools if Python 3 is not installed yet. The `./crm` script uses `#!/usr/bin/env python3` with the executable bit set, and `python3 crm` works as a fallback.

Clone the repository and initialize the local database from `demo.json`:

```sh
git clone https://github.com/oliverwiemers/agent-crm.git
cd agent-crm
./crm init
```

`./crm init` creates the database from `demo.json` only when the database file is absent or zero bytes. If an `agent-crm` database already exists, `./crm init` leaves it untouched and returns `created: false`.

## Install for agents

For an AI agent with a shell that was given only the repository link. For the Python version you need, see [Install](#install).

1. Clone into a fresh directory under `/tmp`.
2. Initialize with `AGENT_CRM_DB` pointing to a database file in that directory. `./crm init` loads demo data only.
3. Set `AGENT_CRM_ACTOR`.
4. Run the self-check: write one demo contact, read it back by the id that `contact add` returned, and verify the audit chain.

```sh
git clone https://github.com/oliverwiemers/agent-crm.git /tmp/agent-crm-install-check/agent-crm
cd /tmp/agent-crm-install-check/agent-crm
export AGENT_CRM_DB=/tmp/agent-crm-install-check/selfcheck.db
./crm init
export AGENT_CRM_ACTOR="install-check"
ADD_OUT=$(./crm contact add --kind person --name "Demo Check" --email "check@example.com")
printf '%s\n' "$ADD_OUT"
CONTACT_ID=$(printf '%s\n' "$ADD_OUT" | python3 -c "import json, sys; print(json.load(sys.stdin)['data']['contact']['id'])")
./crm contact show "$CONTACT_ID"
./crm verify-audit
```

If `/tmp/agent-crm-install-check` already exists from an earlier run, use a new directory name in every command, including `AGENT_CRM_DB`.

Expected output, one line per `./crm` command in order (`git clone` prints only `Cloning into '/tmp/agent-crm-install-check/agent-crm'...` on stderr):

```json
{"ok": true, "command": "init", "mode": "demo", "data": {"db_path": "/tmp/agent-crm-install-check/selfcheck.db", "created": true, "contacts": 4, "notes": 3, "followups": 4, "tiers": 3, "audit_entries": 0}}
{"ok": true, "command": "contact.add", "mode": "demo", "data": {"contact": {"id": 5, "kind": "person", "name": "Demo Check", "email": "check@example.com", "created_at": "2026-12-09T12:49:07Z", "tier": null}, "audit_id": 1}}
{"ok": true, "command": "contact.show", "mode": "demo", "data": {"contact": {"id": 5, "kind": "person", "name": "Demo Check", "email": "check@example.com", "created_at": "2026-12-09T12:49:07Z", "tier": null}, "notes": [], "followups": []}}
{"ok": true, "command": "verify-audit", "mode": "demo", "data": {"entries": 1, "head_hash": "b2b4aaccaf543117a0aa54f32619a0351b60b154460f0a652942965b99d8baf8", "redacted": 0, "bad_count": 0, "bad_ids": [], "first_bad_id": null, "reconcile": {"status": "skipped", "checked": 0, "unverifiable": 0, "problems": []}}}
```

These values differ between runs: `created_at` (the time of the run), `head_hash` (depends on the database's random `db_id`), and `db_path` if you use another directory.

The install works if every command exits 0, every envelope has `"ok": true`, `contact show` returns the same contact `id` that `contact add` returned, `contact add` reports `"audit_id": 1`, and `verify-audit` reports `"bad_count": 0` and `"entries": 1`.

## Run the CRM loop

Every write command (`contact add`, `contact tier`, `note add`, `followup add`, `followup close`, `tier add`, `tier set`, and `reset`) requires an actor name from `--actor <name>` after the subcommand or from the `AGENT_CRM_ACTOR` environment variable. When `--actor` is passed, it overrides `AGENT_CRM_ACTOR`, and an explicitly empty or whitespace-only `--actor` returns `missing_actor` without falling back to `AGENT_CRM_ACTOR`. Read commands (`contact list`, `contact show`, `note list`, `followup due`, `tier list`, `cadence due`, `audit`, `verify-audit`, `status`, and `backup`) and `init` ignore `AGENT_CRM_ACTOR` and do not accept `--actor`.

Run these commands top to bottom after `./crm init`:

```sh
set -eu
export AGENT_CRM_ACTOR="outreach-agent"

# 1. Add a contact.
CONTACT_ID=$(./crm contact add --kind person --name "Ada Lovelace" --email "ada@example.com" \
	| python3 -c "import json, sys; print(json.load(sys.stdin)['data']['contact']['id'])")

# 2. Log a note or interaction.
./crm note add --contact "$CONTACT_ID" --channel email --body "Sent v1 project scope."

# 3. Set a follow-up due today in UTC.
FOLLOWUP_ID=$(./crm followup add --contact "$CONTACT_ID" --summary "Review scope reply" --due "$(date -u +%Y-%m-%d)" \
	| python3 -c "import json, sys; print(json.load(sys.stdin)['data']['followup']['id'])")

# 4. List open follow-ups due now and inspect the contact with its notes and follow-ups.
./crm followup due
./crm contact show "$CONTACT_ID"

# 5. Close the follow-up. Pass --actor to override AGENT_CRM_ACTOR on one command.
./crm followup close "$FOLLOWUP_ID" --actor "triage-agent"
```

## Command reference

Pass `--actor` after the subcommand on write commands; passing `--actor` before the subcommand returns `invalid_args` with `command: null`. Flags must match their full names exactly; abbreviated flag prefixes such as `--y` or `--lim`, duplicate flags, `--flag=value`, and a bare `--` in flag position return `invalid_args`.

| Command | Arguments and defaults | Notes |
| --- | --- | --- |
| `init` | `--mode <demo\|real>` (optional) | Without `--mode`, creates a schema v5 `demo` database from `demo.json` if absent or zero bytes, or leaves an existing database untouched keeping its mode. With `--mode real`, creates an empty schema v5 `real` database (no seed rows, file mode `0600`, new parent directories `0700`) only at an explicit absolute `AGENT_CRM_DB` path outside the repository with `st_nlink <= 1` and no existing file (an existing zero-byte file is `refused` with a hint to remove it). Asking an existing database for the other mode returns `refused`. |
| `status` | None | Inspects a database path and never creates a database file (`mode=ro`, retrying `mode=rw` on a regular file for hot-journal or WAL recovery; opening a WAL database may create SQLite `-wal`/`-shm` sidecars, and the `mode=rw` retry rolls back a hot journal). Answers for every file kind it can open; a path that is not a readable regular file is `db_error`. Reports `kind`, `mode`, `schema_version`, `db_id`, `head_hash` (for `current` only; `null` if the head hash is undecodable or for other file kinds), table counts, `expect_mode_ok`, and `path_ok` (`true` for `demo`, whether the path satisfies the real-mode path rule for `real`, or `null` otherwise). Exempt from `AGENT_CRM_EXPECT_MODE` and real-mode path refusal (`status` exits `0` even when `path_ok` or `expect_mode_ok` is `false`, so callers must read those fields). |
| `reset` | `--yes` (required), `--actor <name>` | Allowed only for absent, `demo`, legacy v1, or older `demo` databases (`refused` for `real` databases). Rebuilds schema v5 in one transaction with a new `db_id` and new audit chain, reloads `demo.json`, and writes one `reset` audit entry. |
| `contact add` | `--kind` (`person` or `organization`, required), `--name` (required), `--email` (optional, default `null`), `--actor` | Duplicates are allowed. `id` is the only identity. |
| `contact list` | `--name <substring>` (optional, case-insensitive substring match; `%` and `_` match literally, not as SQL wildcards), `--limit <n>` (optional, `1` to `500`, default `20`) | Returns contacts ordered by `id` ascending. No pagination in v1. |
| `contact show <id>` | Positional `<id>` (required) | Returns contact, notes (`id` ascending), and follow-ups (`due_at` then `id` ascending). |
| `contact tier <id>` | Positional `<id>` (required), exactly one of `--tier <name>` or `--clear`, `--actor` | Puts the contact in a tier or takes it out. Passing both or neither flag returns `invalid_args`; an unknown contact or tier returns `not_found`. Returns `changed: false` and `audit_id: null` with no audit entry when the contact already has that tier (or none). |
| `note add` | `--contact <id>` (required), `--body` (required), `--channel` (`note`, `call`, `email`, or `meeting`, default `note`), `--actor` | Fails with `not_found` if contact is absent. Only `call`, `email`, and `meeting` notes reset a contact's cadence clock. |
| `note list` | `--since <ts>` (optional, inclusive), `--before-id <id>` (optional), `--limit <n>` (optional, `1` to `500`, default `20`) | Returns notes across all contacts with `contact_name`, ordered by `id` descending (newest first). `id` is insertion order, the order notes were added; it is also the paging cursor, so paging never repeats or skips a note even if `created_at` values are out of order (for example after the clock moved back or imported data). `--since` filters on `created_at`. `--before-id` keeps notes with a lower `id`; pass the last returned `id` to read the next page while `truncated` is `true`. |
| `followup add` | `--contact <id>` (required), `--summary` (required), `--due <ts>` (required), `--actor` | Fails with `not_found` if contact is absent. |
| `followup due` | `--as-of <ts>` (optional, default current UTC time) | Returns open follow-ups with `due_at <= as_of`, ordered by `due_at` then `id` ascending. |
| `followup close <id>` | Positional `<id>` (required), `--actor` | Fails with `not_found` if absent or `already_closed` if closed. |
| `tier list` | None | Returns tiers with `contacts` (number of contacts in the tier), ordered by `cadence_days` then `name` ascending. |
| `tier add` | `--name <name>` (required), `--cadence-days <n>` (required, `1` to `366`), `--actor` | Creates a tier. An existing name returns `invalid_args` with `error.details.reason` set to `"tier_exists"`. |
| `tier set` | `--name <name>` (required), `--cadence-days <n>` (required, `1` to `366`), `--actor` | Changes an existing tier's cadence. A missing name returns `not_found` and creates nothing. Returns `changed: false` and `audit_id: null` with no audit entry when the cadence is unchanged. |
| `cadence due` | `--as-of <ts>` (optional, default current UTC time), `--tier <name>` (optional), `--limit <n>` (optional, `1` to `500`, default `20`) | Returns contacts in a tier whose cadence has run out (`due_at <= as_of`), most overdue first, then shorter cadence, then contact `id`. An unknown `--tier` returns `not_found`. See [Daily outreach loop](#daily-outreach-loop-relationship-cadence). |
| `audit` | `--by <actor>` (optional exact match), `--limit <n>` (optional, `1` to `500`, default `20`) | Returns entries newest first (`id` descending). No pagination in v1. |
| `verify-audit` | `--anchor-file <path>` (optional), `--anchor-new` (optional, requires `--anchor-file`), `--anchor-readonly` (optional, requires `--anchor-file`, not with `--anchor-new`) | Verifies the full audit hash chain from genesis and continues past breaks. On a `real` database it also reconciles the tables with the audit entries (see [Data triggers and reconcile](#data-triggers-and-reconcile-schema-v5)); `demo` databases report reconcile as `skipped`, and older schema v3/v4 files report it as `skipped` with `reason: "schema_older"` (see [Older schema files](#older-schema-files)). Reads the DB and writes only the anchor file; with `--anchor-readonly` it checks every anchor line (and reconciles a `real` database) but never appends to or creates the anchor file. For a `real` database, `--anchor-file` must also be outside the repository (`refused` otherwise). Fails with `audit_broken` (with `error.details`) on chain, anchor, or reconcile errors, or `refused` on a foreign anchor `db_id` or in-repo real anchor path. |
| `backup` | `--out <path>` (required) | Refuses writing into the same directory as the source database or its symlink target or when an existing SQLite sidecar (`<out>-journal`, `<out>-wal`, `<out>-shm`) is present (`refused`), claims `--out` with `O_CREAT\|O_EXCL` (refusing any existing file, directory, or symlink including dangling symlinks), fails with `db_error` if the parent directory is missing, not a directory, or unwritable (never creating parent directories), copies with SQLite's online backup API (waiting about 5 seconds to open plus about 5 seconds for the copy), sets the backup file read-only (`0400`), and removes any partial file on failure. For a `real` database, `--out` must be outside the repository (`refused` otherwise). Reads `mode`, `db_id`, counts, `head_hash`, and `chain_ok` from the destination; a broken chain is still backed up and reported with `chain_ok: false`. Works the same on older schema v3/v4 files, whose backup stays the same older schema. |
| `migrate` | `--yes` (required), `--backup-out <path>` (required), `--anchor-file <path>` (optional), `--actor <name>` | Upgrades a schema v3 or v4 file (`status` kind `older`) to schema v5 in place, in one `BEGIN IMMEDIATE` transaction. `--backup-out` follows the `backup --out` rules and gets a verified `0400` copy of the unchanged file. Refuses with `audit_broken` (nothing changed, no backup left) when the hash chain has a break, when any `--anchor-file` line fails (the file is only read, never appended to), or, on a `real` file, when the tables do not reconcile with the audit entries; any other failure rolls back with `db_error`. Appends one `migrate` audit entry. On a file that is already v5 it writes nothing, takes no backup, and returns `migrated: false`. Schema v2 files cannot be migrated. See [Upgrading to schema v5](#upgrading-to-schema-v5). |

Shared validation rules apply across all commands:

- Passed text arguments (`--name` on `contact add` and `contact list`, `--body`, `--summary`, `--email`, `--actor`, `AGENT_CRM_ACTOR`, `--by`, `--anchor-file`, `--out`, and `--backup-out`) are trimmed of surrounding whitespace. An empty value returns `invalid_args`, except an empty or absent actor, which returns `missing_actor`.
- All IDs (`<id>`, `--contact`, and `--before-id`) must be positive base-10 integers. Empty, zero, negative, or non-integer values return `invalid_args`. Oversized positive integers pass syntax validation and return `not_found` (exit `1`) on an initialized database rather than `invalid_args`. Exception: `--before-id` is a filter, not a lookup, so an oversized value matches every note.
- Tier names (`--name` on `tier add` and `tier set`, `--tier` on `contact tier` and `cadence due`) must be 1 to 40 characters from `a-z`, `0-9`, and `-`, are not trimmed, and otherwise return `invalid_args`. `--cadence-days` accepts a base-10 integer from `1` to `366`; other values return `invalid_args`.
- `--limit` accepts a base-10 integer from `1` to `500`, with a default of `20`. Non-integer or out-of-range values return `invalid_args`. `contact list` and `audit` cap at 500 with no pagination in v1; `note list` pages with `--before-id`, and `note list` and `cadence due` report `truncated: true` when more rows match than `--limit`.
- Timestamps (`--due`, `--as-of`, and `--since`) accept only `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SSZ` with uppercase `T` and `Z` and a valid calendar date. Offsets, lowercase `z`, fractional seconds, and invalid dates return `invalid_args`.
- A date-only `--due` such as `2026-12-07` stores `2026-12-07T00:00:00Z`. A date-only `--as-of` such as `2026-12-07` evaluates as `2026-12-07T23:59:59Z`. A date-only `--since` such as `2026-12-07` evaluates as `2026-12-07T00:00:00Z`.

## Output contract

### Data shape

The database stores five record types. All timestamps use UTC ISO 8601 format (`YYYY-MM-DDTHH:MM:SSZ`).

| Record | Fields |
| --- | --- |
| `contact` | `id` integer, `kind` `"person"` or `"organization"`, `name` string, `email` string or `null`, `created_at` string, `tier` tier name string or `null` |
| `note` | `id` integer, `contact_id` integer, `channel` `"note"`, `"call"`, `"email"`, or `"meeting"`, `body` string, `created_at` string |
| `followup` | `id` integer, `contact_id` integer, `summary` string, `due_at` string, `status` `"open"` or `"closed"`, `created_at` string, `closed_at` string or `null` |
| `tier` | `id` integer, `name` string, `cadence_days` integer from `1` to `366` |
| `audit_entry` | `id` integer (or `null` if undecodable), `actor` string (or `null`), `action` string (or `null`), `entity_type` `"contact"`, `"note"`, `"followup"`, `"tier"`, or `"database"` (or `null`), `entity_id` integer or `null`, `changes` object or `null`, `created_at` string (or `null`), `undecodable` boolean |

Each item in `followup.due` includes all `followup` fields plus an embedded `contact` object with `id`, `kind`, and `name`.

Each item in `note.list` includes all `note` fields plus `contact_name`. Each item in `cadence.due` has `contact` (`id`, `kind`, `name`), `tier` (`id`, `name`, `cadence_days`), `last_interaction_at`, `last_note` (`id`, `channel`, `body` of the newest `call`, `email`, or `meeting` note at or before `as_of`, or `null`), `due_at` (`last_interaction_at` plus `cadence_days`), `overdue_days` (whole days from `due_at` to `as_of`, `0` or more), and `open_followups` (`id`, `summary`, `due_at` of the contact's open follow-ups, ordered by `due_at` then `id`).

The `audit_entry.changes` object has a fixed shape per action:

- `contact.add`, `note.add`, `followup.add`, and `tier.add` store the created record object (`contact.add` includes `"tier": null`).
- `tier.set` stores `{"cadence_days": {"from": <int>, "to": <int>}}`.
- `contact.tier` stores `{"tier": {"from": <name or null>, "to": <name or null>}}`, with `entity_type` set to `"contact"`.
- `followup.close` stores `{"status": {"from": "open", "to": "closed"}, "closed_at": {"from": null, "to": "<timestamp>"}}`.
- `reset` stores integer counts loaded from `demo.json` as `{"contacts": <int>, "notes": <int>, "followups": <int>, "tiers": <int>}`, with `entity_type` set to `"database"` and `entity_id` set to `null`.

### JSON envelope and exit codes

Every invocation prints one JSON object to `stdout` and nothing else to `stdout`, except `--help` or `-h`, which prints plain-text usage to `stdout` and exits `0`. Callers parse `stdout` only. `stderr` is not part of the contract. Each write command commits its record change and `audit_entry` in one SQLite transaction. `init` and `reset` are each atomic, so an interrupted run never leaves partial tables or seed rows.

On success, the process exits `0`, sets `ok` to `true`, includes a top-level `mode` (`"demo"`, `"real"`, or `null` on `status` when unavailable), and puts the result in `data`. Example IDs and timestamps are illustrative:

```json
{"ok": true, "command": "contact.add", "mode": "demo", "data": {"contact": {"id": 3, "kind": "person", "name": "Ada Lovelace", "email": "ada@example.com", "created_at": "2026-12-07T15:00:00Z"}, "audit_id": 1}}
```

Each command returns fixed keys inside `data`:

- `init` returns `db_path` (string), `created` (boolean), and integer row counts `contacts`, `notes`, `followups`, `tiers`, and `audit_entries`.
- `status` returns `db_path` (string), `kind` (`"absent"`, `"legacy_v1"`, `"current"`, `"older"`, `"newer"`, `"damaged"`, or `"foreign"`), `mode` (string or `null`), `schema_version` (integer or `null`), `db_id` (string or `null`), `head_hash` (64-char hex string for `current` — genesis hash when the chain is empty — or `null` if the head hash is undecodable or for other file kinds), table counts `contacts`, `notes`, `followups`, `tiers`, and `audit_entries` (integers or `null`; `tiers` is `null` for `legacy_v1`), `expect_mode_ok` (boolean or `null` when `mode` is `null`), and `path_ok` (boolean — `true` for `demo`, whether the real-mode path rule holds for `real` — or `null` when `mode` is `null` or unknown).
- `reset` returns `db_path` (string), integer row counts `contacts`, `notes`, `followups`, `tiers`, and `audit_entries`, and `audit_id` (integer).
- `contact.add` returns `contact` and `audit_id`.
- `contact.list` returns `contacts`.
- `contact.show` returns `contact`, `notes`, and `followups`.
- `contact.tier` returns `contact_id` (integer), `tier` (name or `null`), `changed` (boolean), and `audit_id` (integer, or `null` when `changed` is `false`).
- `note.add` returns `note` and `audit_id`.
- `note.list` returns `notes` and `truncated` (boolean).
- `followup.add` returns `followup` and `audit_id`.
- `followup.due` returns `as_of` and `followups`.
- `followup.close` returns `followup` and `audit_id`.
- `tier.list` returns `tiers`, each with `id`, `name`, `cadence_days`, and `contacts`.
- `tier.add` returns `tier` and `audit_id`.
- `tier.set` returns `tier`, `changed` (boolean), and `audit_id` (integer, or `null` when `changed` is `false`).
- `cadence.due` returns `as_of`, `due`, and `truncated` (boolean).
- `audit` returns `entries`.
- `verify-audit` returns `entries`, `head_hash` (genesis hash when the chain is empty), `redacted`, `bad_count` (total, uncapped), `bad_ids` (at most 100), and `first_bad_id` (integer or `null`). With `--anchor-file`, it also returns `known_bad` (`B` of the last anchor line, or the recorded baseline `B` on a fresh `--anchor-new` file) and `new_bad_ids` (bad IDs of entries after position `N` of the last anchor line, capped at 100). It always returns `reconcile`: `{"status": "ok"|"skipped", "checked": <int>, "unverifiable": <int>, "problems": []}` (`skipped` with zero counts on `demo` databases; on older schema v3/v4 files `skipped` with zero counts and an extra `"reason": "schema_older"`).
- `backup` returns `path` (string), `mode` (`"demo"` or `"real"`), `db_id` (string), integer row counts `contacts`, `notes`, `followups`, `tiers`, and `audit_entries`, `head_hash` (64-char hex string — genesis hash when the chain is empty — or `null` if the head hash is undecodable), and `chain_ok` (boolean), all read from the destination file.

On error, the process exits non-zero, sets `ok` to `false`, and returns `error` with `code` and `message` (plus optional `details`, which appears only on `audit_broken` and on the `invalid_args` from `tier add` for an existing name). `error.message` wording is not part of the contract; branch on exit code and `error.code`:

```json
{"ok": false, "command": "contact.add", "error": {"code": "missing_actor", "message": "Provide --actor or set AGENT_CRM_ACTOR."}}
```

If the subcommand is missing, unknown, or unparseable, `command` is `null`.

Error codes map to two non-zero exit codes:

- Exit code `2` returns `invalid_args` for bad or abbreviated flags, unknown subcommands, missing `--yes` on `reset`, both or neither of `--tier` and `--clear` on `contact tier`, an invalid tier name or `--cadence-days`, an existing tier name on `tier add`, `--anchor-new` or `--anchor-readonly` without `--anchor-file`, both `--anchor-new` and `--anchor-readonly`, a missing or empty `--anchor-file` without `--anchor-new` (always with `--anchor-readonly`), invalid IDs, invalid timestamps, invalid or out-of-range `--limit`, or empty text. It also returns `missing_actor` when a write command has no non-empty actor, including an explicitly empty `--actor`.
- Exit code `1` returns `not_found` for a missing contact or follow-up ID or tier name, `already_closed` when closing a closed follow-up, `refused` when a mode rule, real-mode path rule, `AGENT_CRM_EXPECT_MODE` check, backup target rule, or anchor `db_id` / real anchor-path check fails (such as `reset` on a `real` database, `init --mode real` without an explicit absolute outside-repo `AGENT_CRM_DB` or on an existing zero-byte or `demo` file, any command other than `status` on a `real` database failing the path rule, `verify-audit --anchor-file` or `backup --out` inside the repo for a `real` database, `backup --out` targeting an existing file, directory, symlink including a dangling symlink, an existing SQLite sidecar path (`<out>-journal`, `<out>-wal`, `<out>-shm`), or the same directory as the source database (or its symlink target), an `AGENT_CRM_EXPECT_MODE` mismatch or invalid value, or an anchor line belonging to another database), `audit_broken` (from `verify-audit` only, with `error.details`) when chain, anchor, or reconcile verification fails, or `db_error` for a missing database before `init`, a Python whose SQLite lacks the JSON1 functions, a non-`agent-crm`, legacy v1, older, newer, unknown-mode, or damaged target file, missing or invalid `demo.json`, a missing, non-directory, or unwritable parent directory on `backup --out`, a SQLite busy timeout (5 seconds on open or query; `backup` waits about 5 seconds to open plus about 5 seconds for the copy), or another filesystem or SQLite I/O failure.

When multiple errors apply, checks run in this order:

1. Argument parsing and validation return `invalid_args`.
2. Actor resolution returns `missing_actor`.
3. Database, anchor-file I/O, and `demo.json` checks return `db_error`.
4. Mode, real-mode path, `AGENT_CRM_EXPECT_MODE`, backup target/path, and anchor `db_id` / real anchor-path rules return `refused`.
5. Record lookup, state, and chain/anchor verification checks return `not_found`, `already_closed`, `audit_broken`, or `invalid_args` for an existing tier name on `tier add`.

## Audit trail

Write commands append one `audit_entry` whose `action` is `contact.add`, `contact.tier`, `note.add`, `followup.add`, `followup.close`, `tier.add`, `tier.set`, or `reset`; `crm migrate` appends one `migrate` entry (`entity_type` `database`, `entity_id` null, `changes` `{"from_version": 3 or 4, "to_version": 5}`), which licenses no data write and which reconcile skips. `tier set` and `contact tier` append nothing when they change nothing. `./crm init` seeds `demo.json` with zero audit entries; `./crm reset --yes` starts a new chain with a new `db_id` and records `reset` as entry `1`.

Since schema v3, `audit_entries` is protected by SQLite triggers and a SHA-256 hash chain:

- SQLite triggers block `UPDATE` and `DELETE` on `audit_entries` (`audit_entries is append-only`) and block `INSERT` (including `INSERT OR REPLACE` and omitted IDs) unless `id = max(id) + 1` and `prev_hash` matches `crm_meta.genesis_hash` on an empty chain or the current tail row's `hash` otherwise.
- Each row stores `changes_hash` (`sha256` of the exact stored `changes` text, never parsed, so duplicate-key JSON rewrites break the digest), `prev_hash` (the genesis hash `sha256("agent-crm-audit/1|" + db_id + "|" + mode)` for row `1`, or the previous row's `hash`), and `hash` (`sha256` of `json.dumps(["agent-crm-audit/1", id, actor, action, entity_type, entity_id, changes_hash, created_at, prev_hash])` with default ASCII escaping). All three hash columns are `NOT NULL` with no default and `CHECK (typeof(col) = 'text')`. The insert trigger cannot check `hash` itself, so another SQLite client can append a linked row with a garbage hash (one bad ID; an undecodable hash yields two bad IDs if followed by a row whose `prev_hash` copies those bytes). If the current head hash is undecodable (for example invalid UTF-8 inserted by a plain SQLite client), write commands other than `reset` fail with `db_error` instead of appending until another client appends a row with a decodable hash.
- `./crm status` reports `head_hash` for `current` databases (the genesis hash when `audit_entries` is empty, or `null` if the head hash is undecodable) and `null` otherwise, without verifying the chain.
- The actor stays self-declared, and anyone who can write the SQLite file can drop triggers or switch them off for one connection. If a trigger, the `audit_head` view, or a table is dropped and not recreated, or recreated with different SQL (compared after collapsing whitespace and identifier quotes), `crm` classifies the database as `damaged` and every command except `status` (including `verify-audit`) returns `db_error`.

### Data triggers and reconcile (schema v5)

Schema v5 adds a view `audit_head` (the newest audit entry) and `BEFORE` triggers on `contacts`, `notes`, `followups`, and `tiers`. Every write command appends its audit entry first and then runs exactly one data statement with an explicit id; the triggers allow an `INSERT` or `UPDATE` only when the newest audit entry licenses exactly that write:

- Licences: `INSERT contacts` needs `contact.add`; `UPDATE contacts` (only `tier_id`) needs `contact.tier`; `INSERT notes` needs `note.add`; `INSERT followups` (status `open`) needs `followup.add`; `UPDATE followups` (only `open` to `closed`) needs `followup.close`; `INSERT tiers` needs `tier.add`; `UPDATE tiers` (only `cadence_days`) needs `tier.set`. `UPDATE` on `notes` and every `DELETE` are refused.
- An insert must use `id = MAX(id) + 1`, so an insert that omits `id` and one licence used for many inserts are refused. An insert whose `tiers.name` already exists is refused, so `INSERT OR REPLACE` cannot delete a row without a delete trigger. A referenced contact or tier must exist even with foreign keys off (the SQLite default per connection).
- Every compared field is type-strict (text `"3"` never licenses integer `3`), key counts are pinned at the top level and in nested objects (so duplicate JSON keys never match), an update entry's `from` must equal the current value, and `entity_id` must be an integer.
- `init` and `reset` load the demo seed rows before the data triggers are created, in the same transaction; the seed rows have no audit entries.

What the triggers stop and what they do not: they stop CLI bugs and any cooperative direct SQLite client that keeps triggers on. They are not protection against a direct client: triggers are per connection, and a client can switch them off without changing the schema (`sqlite3 <db> ".dbconfig enable_trigger off"`, or Python 3.12+ `Connection.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_TRIGGER, False)`), or drop and recreate them identically. Preventing that needs OS isolation (only the CLI can reach the file), which is not built. A direct client can also append a correctly hashed audit entry with any actor and then make the matching write; that write is allowed and attributed to the actor string it chose.

Reconcile detects writes that went around the triggers. On a `real` database, `verify-audit` always replays the audit entries into the rows `contacts`, `notes`, `followups`, and `tiers` should hold and compares them, type-strict, with the tables: a row without an audit entry is `unaudited_row`, an audited row that is gone is `audited_but_missing`, a row whose values differ is `fields_differ`, and an entry that cannot be replayed (for example a `reset` entry, which never occurs in a `real` database because `reset` refuses them) is `invalid_entry`. Rows whose entries were tombstoned count as `unverifiable` (they must still exist). Any problem fails `verify-audit` with `audit_broken` and `reason: "reconcile_mismatch"`, and no anchor line is appended. `demo` databases are never reconciled, because their seed rows have no audit entries; `verify-audit` reports `reconcile.status: "skipped"` there.

Verify the full chain from genesis with `./crm verify-audit`, optionally checking and advancing an external anchor file:

```sh
./crm verify-audit
./crm verify-audit --anchor-file /tmp/crm.anchor --anchor-new
./crm verify-audit --anchor-file /tmp/crm.anchor
```

`verify-audit` recomputes the entire chain from the genesis hash, continues past breaks using each row's stored `hash` as the next `prev_hash`, and treats a row whose `changes` equals the tombstone literal `{"redacted":true}` as redacted without requiring `sha256(changes) == changes_hash`. A BLOB, invalid UTF-8, or wrong-typed field in `audit_entries` is reported as a `type_error` break at that row rather than crashing or returning `db_error`. Without an anchor file, any broken row fails with `audit_broken` (exit `1`) and `error.details`:

- Chain or new-break failure: `{"reason": "hash_mismatch"|"link_mismatch"|"id_gap"|"type_error"|"noncanonical_changes"|"new_break", "first_bad_id": <int|null>, "bad_count": <int>, "bad_ids": [<int|null>, ...]}` (plus `"known_bad"` and `"new_bad_ids"` when `--anchor-file` is passed). `noncanonical_changes` means a correctly hashed row whose `changes` text is not exactly `json.dumps` of its duplicate-key-free parse, which `crm` never writes (tombstones are exempt).
- Anchor failure: `{"reason": "anchor_mismatch"|"anchor_beyond_tail"|"anchor_malformed", "anchor_entries": <int|null>, "line": <int>}`.
- Reconcile failure (`real` databases, checked after the chain and anchor lines hold, and before an anchor line is appended): `{"reason": "reconcile_mismatch", "problem_count": <int>, "problems": [{"table": <str|null>, "id": <int|null>, "kind": "unaudited_row"|"audited_but_missing"|"fields_differ"|"invalid_entry"}, ...], "checked": <int>, "unverifiable": <int>}` (at most 100 problems listed; `invalid_entry` also carries `audit_id`).

Anchor files store one `db_id:N:H:B:R` line per checkpoint (`db_id:0:<genesis>:0:0` for an empty chain), where `N` is the number of entries, `H` is the hash of the `N`-th entry in id order, `B` is the bad-entry count over the first `N` entries, and `R` is the redacted count over the first `N` entries:

- A missing or empty (zero-byte or whitespace-only) anchor file returns `invalid_args` (exit `2`) unless `--anchor-new` is passed.
- `--anchor-readonly` runs every check below (and reconcile on a `real` database) against an existing anchor file and never appends a line or creates the file: a missing or empty file returns `invalid_args`, and it cannot be combined with `--anchor-new`. `scripts/anchor-verify.sh` uses it to re-check published anchors (see [Publishing anchors](#publishing-anchors)).
- For a `real` database, `--anchor-file` must resolve outside the repository (checking lexical, physical-parent, and resolved ancestors); an anchor path inside the repository (including case-variants, symlinks, and macOS `/.vol` paths) returns `refused` (exit `1`) without creating or modifying the file.
- Per-line checks run first on every existing line in order: a malformed line (including integer fields exceeding 18 digits) returns `audit_broken` (`anchor_malformed`, with its 1-based `line` number); a line with another `db_id` returns `refused` (exit `1`); `N > entries` returns `audit_broken` (`anchor_beyond_tail`); and a mismatched hash at the `N`-th entry in id order, more than `B` bad entries in the first `N` entries, or more than `R` redacted entries in the first `N` entries returns `audit_broken` (`anchor_mismatch`).
- Only when every existing anchor line holds is `new_bad_ids` (bad IDs of entries after position `N` of the last anchor line, capped at 100) checked. Any non-empty `new_bad_ids` returns `audit_broken` with `reason: "new_break"` and appends nothing, so a new break is never absorbed into `B`.
- The current anchor line is appended only when every existing line holds and there is no new break (and skipped if identical to the last line). On a fresh file with `--anchor-new`, the initial baseline line records the current `B` (which is how a known bad row, such as a garbage-hash row inserted by another client, gets `B > 0`). If the current head hash is empty or contains a delimiter (`:` or newline) and cannot be anchored, appending another audit row (any write) unblocks anchoring.
- After a legitimate redaction (tombstone) or after investigating a `new_break`, start a new anchor file with `--anchor-new` and keep the old one: earlier anchor lines fail their `R` check on redaction by design, and a `new_break` freezes the existing anchor file until a new one is started.
- Limits: B is a count of bad entries within the first N entries, not the set; tampering a known-bad row, or moving a break while keeping the count, is not detected by the prefix check.

`audit` decodes each row strictly as UTF-8 and JSON and reports any undecodable field (such as invalid UTF-8 bytes, a BLOB column, or corrupted/non-finite/oversized-integer JSON in `changes`) as `null` with `"undecodable": true` instead of failing the listing. `audit` has no pagination, so entries older than the latest 500 are not reachable from the CLI. Read the 20 most recent entries, or filter with `--by` and `--limit` up to 500:

```sh
./crm audit
./crm audit --by outreach-agent --limit 10
```

An `audit` call returns entries in this shape:

```json
{"ok": true, "command": "audit", "mode": "demo", "data": {"entries": [{"id": 1, "actor": "outreach-agent", "action": "contact.add", "entity_type": "contact", "entity_id": 3, "changes": {"id": 3, "kind": "person", "name": "Ada Lovelace", "email": "ada@example.com", "created_at": "2026-12-07T15:00:00Z"}, "created_at": "2026-12-07T15:00:00Z", "undecodable": false}]}}
```

## Relationship tiers

Schema v4 adds relationship tiers for a cadence-based outreach loop (the 5/25/150 idea: a few key people contacted several times a week, then weekly, then monthly). A tier has a unique `name` and a `cadence_days` from `1` to `366`; each contact is in at most one tier or none. The demo seed has `key` (3 days), `weekly` (7 days), and `monthly` (30 days). Tiers cannot be renamed or deleted. `tier add` creates and `tier set` only updates, so a typo in `tier set` returns `not_found` instead of creating a tier.

```sh
./crm tier list
./crm tier add --name quarterly --cadence-days 90 --actor outreach-agent
./crm contact tier 1 --tier quarterly --actor outreach-agent
```

`tier set` and `contact tier` return `changed: false`, `audit_id: null`, and write no audit entry when nothing changes. `followup close` differs on purpose: it returns `already_closed`, because closing is a state change an agent should notice. `cadence due` lists who is overdue; see [Daily outreach loop](#daily-outreach-loop-relationship-cadence) and [Design: relationship cadence](docs/design-relationship-cadence.md).

## Daily outreach loop (relationship cadence)

Each tier's `cadence_days` says how often Oliver wants to be in touch with its contacts. `cadence due` lists the tiered contacts whose cadence has run out: the clock starts at the newest `call`, `email`, or `meeting` note at or before `as_of` (or at the contact's `created_at` if there is none), and the contact is due once that time plus `cadence_days` has passed. A plain `note`-channel note never resets the clock, so private remarks don't hide anyone. Contacts without a tier are never listed. Finding ways to help or introduce people is the agent's job: it reads every note with `note list` and does the matching itself. The CLI only lists; it contacts no one.

Run on a fresh demo database:

```sh
export AGENT_CRM_DB=/tmp/agent-crm-daily-loop/crm.db
./crm init
./crm cadence due --as-of 2025-03-04
./crm note list --limit 500
./crm followup due --as-of 2025-03-04
./crm note add --contact 2 --channel note --body "Private remark: prefers mornings." --actor outreach-agent
./crm cadence due --tier key
```

Output of an actual run, one line per `./crm` command in order:

```json
{"ok": true, "command": "init", "mode": "demo", "data": {"db_path": "/tmp/agent-crm-daily-loop/crm.db", "created": true, "contacts": 4, "notes": 3, "followups": 4, "tiers": 3, "audit_entries": 0}}
{"ok": true, "command": "cadence.due", "mode": "demo", "data": {"as_of": "2025-03-04T23:59:59Z", "due": [{"contact": {"id": 2, "kind": "person", "name": "Mina Patel"}, "tier": {"id": 1, "name": "key", "cadence_days": 3}, "last_interaction_at": "2025-02-10T15:45:00Z", "last_note": {"id": 2, "channel": "call", "body": "Reviewed timeline for quarterly pilot review."}, "due_at": "2025-02-13T15:45:00Z", "overdue_days": 19, "open_followups": [{"id": 1, "summary": "Send revised pilot checklist", "due_at": "2025-03-15T14:00:00Z"}]}], "truncated": false}}
{"ok": true, "command": "note.list", "mode": "demo", "data": {"notes": [{"id": 3, "contact_id": 4, "contact_name": "Jonas Lindholm", "channel": "meeting", "body": "Walked through warehouse reporting requirements.", "created_at": "2025-03-01T13:00:00Z"}, {"id": 2, "contact_id": 2, "contact_name": "Mina Patel", "channel": "call", "body": "Reviewed timeline for quarterly pilot review.", "created_at": "2025-02-10T15:45:00Z"}, {"id": 1, "contact_id": 1, "contact_name": "Northwind Foundry", "channel": "email", "body": "Shared synthetic v1 integration checklist with Northwind Foundry.", "created_at": "2025-01-15T10:30:00Z"}], "truncated": false}}
{"ok": true, "command": "followup.due", "mode": "demo", "data": {"as_of": "2025-03-04T23:59:59Z", "followups": []}}
{"ok": true, "command": "note.add", "mode": "demo", "data": {"note": {"id": 4, "contact_id": 2, "channel": "note", "body": "Private remark: prefers mornings.", "created_at": "2026-12-09T16:04:08Z"}, "audit_id": 1}}
{"ok": true, "command": "cadence.due", "mode": "demo", "data": {"as_of": "2026-12-09T16:04:08Z", "due": [{"contact": {"id": 2, "kind": "person", "name": "Mina Patel"}, "tier": {"id": 1, "name": "key", "cadence_days": 3}, "last_interaction_at": "2025-02-10T15:45:00Z", "last_note": {"id": 2, "channel": "call", "body": "Reviewed timeline for quarterly pilot review."}, "due_at": "2025-02-13T15:45:00Z", "overdue_days": 664, "open_followups": [{"id": 1, "summary": "Send revised pilot checklist", "due_at": "2025-03-15T14:00:00Z"}]}], "truncated": false}}
```

Only these values differ between runs: the `created_at` of the added note and the last `cadence due`'s `as_of` (both the time of the run), that call's `overdue_days` (it grows with the run date), and `db_path` if you use another directory. Everything else is fixed by `demo.json` and the `--as-of` date.

Only Mina Patel is due on 2025-03-04: her `key` tier allows 3 days, and her last interaction was the call on 2025-02-10, so she has been due since 2025-02-13, 19 whole days. Jonas Lindholm (`weekly`, meeting on 2025-03-01) is due on 2025-03-08, Bramble Logistics (`monthly`, no notes, created 2025-02-03) on 2025-03-05, and Northwind Foundry has no tier. The last step proves a plain note does not reset the clock. `./crm cadence due --tier key` runs without `--as-of`, so `as_of` is the current time and the plain note `4` (logged just before) is within range. Mina is still due, with `last_note` id `2` (the call), `last_interaction_at` `2025-02-10T15:45:00Z`, and `due_at` `2025-02-13T15:45:00Z`; the plain note did not move her clock.

The agent's daily loop:

1. `./crm cadence due`: who is due, how overdue, the last conversation (`last_note`), and open follow-ups.
2. `./crm note list --limit 500`, then `--before-id <last id>` while `truncated` is `true`: scan every note for ways to help or introduce people. The agent does the matching.
3. `./crm followup due`: promised tasks, kept separate from the cadence.
4. Write Oliver one daily list: person, tier, days overdue, last note, open follow-ups, and a suggested intro or way to help. The agent contacts no one.
5. After Oliver reports a real conversation, log it with `./crm note add --contact <id> --channel call|email|meeting --body <text>`. That resets the contact's clock from the time it is logged; there is no backdating. Use `--channel note` for remarks that should not reset it.

## Storage and reset

By default, the database lives at `data/crm.db` and demo seed data lives at `demo.json`, both resolved relative to the directory containing the `crm` script. Git ignores `data/` and `*.db`. Set `AGENT_CRM_DB` to use an alternate SQLite file path for tests or isolated runs. A relative `AGENT_CRM_DB` path resolves from the current working directory. `init` and `reset` create missing parent directories for the database path. Do not store real personal data in the default in-repo database. Follow [Using real data](#using-real-data) before storing real contacts.

A zero-byte database file counts as absent for `demo` `init`, `reset`, and `status` (a non-empty SQLite file with zero tables returns `db_error` untouched on every command except `status`, which reports kind `foreign`). Schema v5 stores `schema_version` (`5`), `mode` (`demo` or `real`), `db_id` (32 lowercase hex characters), `created_at`, and `genesis_hash` in `crm_meta`, protected by SQLite triggers that block inserting a second row (including `INSERT OR REPLACE`), changing `mode`/`db_id`/`id`/`created_at`/`genesis_hash`, or deleting the row, plus append-only hash-chain triggers on `audit_entries` and the data triggers described in [Data triggers and reconcile](#data-triggers-and-reconcile-schema-v5).

Real-mode databases are created with `init --mode real` and enforce a strict path guard on creation and on every subsequent command except `status`:

- `AGENT_CRM_DB` must be explicitly set to an absolute path outside the checkout running `crm` (another clone or worktree counts as outside; checking lexical, physical-parent, and resolved ancestors via `samefile`, so direct in-repo paths, case-variant paths on case-insensitive volumes, in-repo symlinks, outside symlinks pointing into the repo, and macOS `/.vol` paths into the repo are all refused) and the file must not be hardlinked (`st_nlink <= 1`). After opening a `real` database (and before any write commits), `crm` re-checks that `os.stat(path)` matches the dev/ino of an `O_RDONLY` descriptor opened right before `connect`, that `st_nlink <= 1`, and that `outside_repo(path)` still holds; otherwise it returns `refused` with nothing written.
- `init --mode real` creates an empty schema with zero seed rows, creates new parent directories with mode `0700`, and pre-creates the database file with `O_CREAT|O_EXCL` and mode `0600`. Inside the initialization transaction, it confirms the file is still zero bytes with no SQLite objects before creating the schema (otherwise returning `refused`), and failure cleanup unlinks the path only if it is still zero bytes and matches the created dev/ino. An existing zero-byte file at the target path is `refused` with a hint to remove it (demo `init` on a zero-byte file stays unchanged). Asking an existing database for the other mode (`init --mode real` on a `demo` DB or `init --mode demo` on a `real` DB) returns `refused` with file bytes unchanged; plain `init` without `--mode` keeps an existing database's mode.
- Any command other than `status` targeting a `real` database that fails the path rule (for example, a real DB copied into `data/`, accessed through a relative `AGENT_CRM_DB`, via an in-repo symlink or an outside symlink pointing into the repo, via a case-variant or macOS `/.vol` in-repo path, or with `st_nlink > 1`) returns `refused` (exit `1`) with file bytes unchanged.
- For a `real` database, `verify-audit --anchor-file` and `backup --out` also require their target paths to satisfy the outside-repo check (`refused` otherwise, leaving files unchanged).
- Does not guarantee: a concurrent same-user process swapping path components during the check-to-open window (TOCTOU) can still win; the guard targets mistakes, not an adversary with write access (who can edit the file anyway).

Set `AGENT_CRM_EXPECT_MODE` to `demo` or `real` to require that the target database matches that mode. An empty `AGENT_CRM_EXPECT_MODE` counts as unset. On commands that create a database (`init` or `reset` on an absent file, or `reset` on a legacy v1 file), the check compares against the mode about to be created (`demo`, or `real` for `init --mode real`). A mismatch or any non-empty value other than `demo` or `real` returns `refused` (exit `1`) without modifying or creating the file. `status` is exempt from `AGENT_CRM_EXPECT_MODE` refusal and reports `expect_mode_ok` instead (`null` when `mode` is `null`).

Write commands (`init` on an existing file, `contact add`, `contact tier`, `note add`, `followup add`, `followup close`, `tier add`, `tier set`) require a current schema v5 `agent-crm` database; read commands also accept older schema v3/v4 files read-only (see [Older schema files](#older-schema-files)). Both fail closed with `db_error` when the file is absent, foreign, legacy v1, older (schema v2 for every command; v3 and v4 for writes), newer, unknown-mode, or damaged (for example, missing or extra schema objects, missing audit, meta, or data triggers, a trigger, view, or table whose SQL differs from the shipped SQL, zero-row or wrong-typed `crm_meta`, invalid `db_id`, tampered `genesis_hash`, or `schema_version` disagreeing with the objects present). Legacy v1 files return `db_error` with a hint to run `./crm reset --yes`; write commands on older v3/v4 files return `db_error` naming `crm migrate` (see [Upgrading to schema v5](#upgrading-to-schema-v5); older `demo` files can also be rebuilt with `./crm reset --yes`; `real` files are never resettable), and on v2 files say they cannot be migrated; newer and unknown-mode files tell you to upgrade `crm`; damaged and foreign files fail closed without modification.

### Older schema files

Schema v3 and v4 files (`status` kind `older`), `real` or `demo`, stay readable so a `real` database can be backed up and anchored before it is upgraded with `crm migrate` (see [Upgrading to schema v5](#upgrading-to-schema-v5)). The read commands `contact list`, `contact show`, `tier list`, `note list`, `followup due`, `cadence due`, `audit`, `verify-audit`, and `backup` open them on a connection with `PRAGMA query_only` set, so nothing is written to the file; the `real` path rule and `AGENT_CRM_EXPECT_MODE` apply as for current files. A v3 file predates tiers and reads as having no tiers (every contact untiered). `backup` works exactly as for current files and writes a copy with the same older schema. `verify-audit` checks the hash chain and anchor lines and appends anchor lines as usual, and reports `reconcile` as `{"status": "skipped", "reason": "schema_older", ...}` because v3/v4 files never had the licence triggers. Every write command refuses older files with `db_error` naming `crm migrate`. Schema v2 files (no hash chain) and damaged, foreign, newer, or unknown-mode files are refused by every command except `status` as before.

`./crm status` opens an existing file read-only (`file://...?mode=ro`), retrying once with `mode=rw` on a regular file if needed to recover a hot journal or open a WAL file. It never creates a database file; opening a WAL database may create SQLite `-wal`/`-shm` sidecars, and the `mode=rw` retry rolls back a hot journal. It answers for every file kind it can open (`absent`, `legacy_v1`, `current`, `older`, `newer`, `damaged`, `foreign`); a path that is not a readable regular file is `db_error`. For kinds other than `current`, `older`, and `newer`, `mode`, `schema_version`, and `db_id` are `null`; `head_hash` is reported for `current` only (genesis hash when empty, or `null` if the head hash is undecodable) and `null` otherwise; counts are reported for `current` and `legacy_v1` and `null` otherwise; `expect_mode_ok` is `null` when `mode` is `null`; `path_ok` is `true` for `demo`, reports whether the real-mode path rule holds for `real` (answering with `path_ok: false` instead of refusing), and is `null` when `mode` is `null` or unknown.

`./crm reset` is allowed only on an absent, `demo`, legacy v1, or older `demo` database. On a `real` database it returns `refused` (exit `1`) before any DDL with the file bytes unchanged; on foreign, damaged, newer, or unknown-mode files it returns `db_error` unchanged. When allowed, `reset` runs inside one `BEGIN IMMEDIATE` transaction, refuses unknown objects, drops the `audit_head` view and the tables children first, recreates schema v5 in `demo` mode with a new `db_id` and new audit chain, loads `demo.json`, and records one `reset` audit entry for the actor who ran it. It requires `--yes` and an actor:

```sh
./crm reset --yes --actor "triage-agent"
```

## Upgrading to schema v5

`crm migrate` upgrades a schema v3 or v4 file (`status` kind `older`) to schema v5 in place. Anchor the current head first, keep the anchor file outside the database's directory, and pass it to `migrate` so every line is checked before anything is written:

```sh
export AGENT_CRM_DB=/abs/path/outside/repo/crm.db   # the v3/v4 file
./crm status                                         # kind "older", schema_version 3 or 4
./crm verify-audit --anchor-file /abs/anchors/crm.anchor --anchor-new   # or without --anchor-new to extend an existing anchor file
./crm migrate --yes --backup-out /abs/backups/crm-pre-v5.db --anchor-file /abs/anchors/crm.anchor --actor "ops-agent"
./crm verify-audit --anchor-file /abs/anchors/crm.anchor             # old anchor lines still hold; one line is appended
```

What `migrate` does, all inside one `BEGIN IMMEDIATE` transaction:

1. Applies the same guards as every write: the `real` path rule and post-open recheck, `AGENT_CRM_EXPECT_MODE`, `--yes`, and an actor. `--backup-out` follows the `backup --out` rules (absolute or relative path that must not exist, a different directory from the database, outside the repository for `real`, no existing SQLite sidecars).
2. Refuses with `audit_broken` before writing anything if the hash chain has a break, if any `--anchor-file` line fails (`anchor_mismatch`, `anchor_beyond_tail`, ...; the anchor file is only read), or, on a `real` file, if reconcile finds tables that differ from the audit entries (`reconcile_mismatch` with the problem list). `demo` files skip reconcile.
3. Copies the backup while holding the write lock, through a second read-only connection (SQLite's backup API cannot read from a connection that holds a write transaction), sets it `0400`, and verifies it (`PRAGMA integrity_check`, every audit row and data row equal to what the migration starts from, same head hash). A failed or unverified backup aborts with nothing changed.
4. Upgrades: v3 gets the `tiers` table and `contacts.tier_id`; `audit_entries` is rebuilt with the v5 action list (every row copied in id order under the live append-only trigger), the `audit_entries` and `crm_meta` triggers are recreated from the shipped SQL, the `audit_head` view and the data triggers are added, `schema_version` becomes 5, and one `migrate` entry is appended.
5. Checks before `COMMIT`: `classify` says `current` (including every SQL digest), the chain verifies, there is exactly one new entry, every old entry (the old head included) is byte for byte unchanged so existing anchors stay valid, the data rows are unchanged, and a `real` file still reconciles. Any failure rolls back with `db_error` (`details.reason: "post_check_failed"`, `details.failed_checks`), the file is unchanged, and the backup file is removed so the same command can be retried.

On a file that is already v5, `migrate` writes nothing, takes no backup (`--backup-out` is still required but not touched), and returns `migrated: false`. Schema v2 files cannot be migrated.

Real output from `verify-loop.sh` step `migrate.anchor_still_valid` (Python 3.9.6, SQLite 3.54.0), on a throwaway copy of the v4 `real` fixture `tests/fixtures/v4-real.db` in the loop's temp directory:

```text
$ AGENT_CRM_DB=/private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/v4-real-37/crm.db ./crm verify-audit --anchor-file /private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/out/still-v4-real.anchor --anchor-new
{"ok": true, "command": "verify-audit", "mode": "real", "data": {"entries": 12, "head_hash": "0fd8b0b856ced4a5e4fdeb9190e427fc053f3361558e666942eaadb7cf2be188", "redacted": 0, "bad_count": 0, "bad_ids": [], "first_bad_id": null, "known_bad": 0, "new_bad_ids": [], "reconcile": {"status": "skipped", "reason": "schema_older", "checked": 0, "unverifiable": 0, "problems": []}}}
$ AGENT_CRM_DB=/private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/v4-real-37/crm.db ./crm migrate --yes --backup-out /private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/out/still-38.db --actor mig-agent
{"ok": true, "command": "migrate", "mode": "real", "data": {"db_path": "/private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/v4-real-37/crm.db", "from_version": 4, "to_version": 5, "migrated": true, "backup": "/private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/out/still-38.db", "entries_before": 12, "entries_after": 13, "head_hash_before": "0fd8b0b856ced4a5e4fdeb9190e427fc053f3361558e666942eaadb7cf2be188", "head_hash_after": "cbdd10beacf2988d92505472bba6a2835dbe3e7adfdd1b952739354c3f637499", "migrate_audit_id": 13}}
$ AGENT_CRM_DB=/private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/v4-real-37/crm.db ./crm verify-audit --anchor-file /private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/out/still-v4-real.anchor
{"ok": true, "command": "verify-audit", "mode": "real", "data": {"entries": 13, "head_hash": "cbdd10beacf2988d92505472bba6a2835dbe3e7adfdd1b952739354c3f637499", "redacted": 0, "bad_count": 0, "bad_ids": [], "first_bad_id": null, "known_bad": 0, "new_bad_ids": [], "reconcile": {"status": "ok", "checked": 7, "unverifiable": 0, "problems": []}}}
```

A second `migrate` on the same file (from step `migrate.idempotent`, same fixture):

```text
{"ok": true, "command": "migrate", "mode": "real", "data": {"db_path": "/private/var/folders/c1/2zvfqhks33x2pffs7qz7d8yh0000gn/T/verify-agent-crm-real.wv4d0sl7/migrate/v4-real-32/crm.db", "from_version": 5, "to_version": 5, "migrated": false, "backup": null, "entries_before": 13, "entries_after": 13, "head_hash_before": "cbdd10beacf2988d92505472bba6a2835dbe3e7adfdd1b952739354c3f637499", "head_hash_after": "cbdd10beacf2988d92505472bba6a2835dbe3e7adfdd1b952739354c3f637499", "migrate_audit_id": null}}
```

What varies: every path; `head_hash_after` (the `migrate` entry hashes the actor and the UTC time of the run); and, for your own file, `entries_*`, `head_hash_before`, `migrate_audit_id`, and the reconcile `checked` count. `head_hash_before` and the entry counts above are fixed only because the fixture is built with a pinned `db_id` and clock.

## Backup and restore

Create a consistent snapshot with `./crm backup --out <path>`:

```sh
./crm backup --out /tmp/crm-backup.db
```

`backup` refuses writing into the same directory as the source database or its symlink target (write backups to a different directory, such as a `backups/` subdirectory), refuses if an existing SQLite sidecar path (`<out>-journal`, `<out>-wal`, `<out>-shm`) is present, claims `--out` with `O_CREAT|O_EXCL` (refusing any existing file, directory, or symlink including dangling symlinks), does not create missing parent directories (failing with `db_error` if the parent directory is missing, not a directory, or unwritable), copies the database with SQLite's online backup API (`sqlite3.Connection.backup`), waiting about 5 seconds to open plus about 5 seconds for the copy, sets the backup file read-only (`0400`), and removes any partial file if the backup fails. For a `real` database, `--out` must satisfy the outside-repo path check (`refused` otherwise). `mode`, `db_id`, table counts, `head_hash`, and `chain_ok` are read from the destination file; a database with a broken audit chain is still backed up and reported with `chain_ok: false`.

- Does not guarantee: a concurrent same-user process racing the by-name SQLite open on `--out` (for example via a hardlink and symlink swap) can overwrite another file; `backup` then reports `db_error`, never false success.

There is no `restore` command. To restore from a backup, copy it to a new path in a different directory than where later backups will go (outside the repository for a `real` database), make the copy writable (`chmod 600`), point `AGENT_CRM_DB` at it, verify the audit chain, and start a new anchor file while keeping the old one:

```sh
mkdir -p /tmp/crm-restored/backups
cp /tmp/crm-backup.db /tmp/crm-restored/crm.db
chmod 600 /tmp/crm-restored/crm.db
export AGENT_CRM_DB=/tmp/crm-restored/crm.db
./crm status
./crm verify-audit --anchor-file /tmp/crm-restored/crm.anchor --anchor-new
# Write later backups to a different directory, such as a backups/ subdirectory:
./crm backup --out /tmp/crm-restored/backups/crm-backup-2.db
```

The restored copy keeps the source `db_id`, because `db_id` names a lineage rather than a single file. Starting a new anchor file (while keeping the old one) is required when restoring to an earlier state so earlier checkpoints from the diverged branch do not conflict with new writes.

## Using real data

Follow this checklist in order to store real contacts. Replace `/path/outside/repo` with an absolute directory outside this repository.

1. Wait until after the Grok for Builders application. Do not load real contacts before then.
2. Export `AGENT_CRM_DB` to an absolute path outside the repository and set `AGENT_CRM_EXPECT_MODE=real`. Set both variables in every shell or agent environment before running any `./crm` command. Without them, `crm` uses the in-repo demo database. With `AGENT_CRM_EXPECT_MODE=real`, every command except `status` refuses a `demo` database (`status` reports `expect_mode_ok` instead). Check `"mode": "real"` in each success response:

   ```sh
   export AGENT_CRM_DB="/path/outside/repo/crm.db"
   export AGENT_CRM_EXPECT_MODE=real
   ```

3. Initialize an empty `real` database with `./crm init --mode real`. It creates new parent directories with mode `0700`, creates the database file with mode `0600`, and loads zero seed rows:

   ```sh
   ./crm init --mode real
   ```

4. Back up the database before any bulk entry. Create a separate backup directory outside the repository and pick a fresh filename each time. `backup --out` refuses the database directory, refuses existing files, and does not create missing parent directories:

   ```sh
   mkdir -p /path/outside/repo/backups
   ./crm backup --out "/path/outside/repo/backups/crm-$(date -u +%Y%m%dT%H%M%SZ).db"
   ```

5. Run `verify-audit` with an anchor file outside the repository after each session. Keep the anchor file in a different place from the database (such as a separate directory or a copy kept elsewhere). `verify-audit` creates the anchor file with default umask permissions (typically `0644`, not `0600`). Pass `--anchor-new` on the first run to create the anchor file, then omit it on every later session. Omitting `--anchor-new` when the anchor file is missing or empty returns `invalid_args`. After the first session, a missing or empty anchor file means the anchor was lost or tampered with; investigate before passing `--anchor-new`, and keep any old anchor file:

   ```sh
   mkdir -p /path/outside/repo/anchors
   # First session only, to create the anchor file:
   ./crm verify-audit --anchor-file /path/outside/repo/anchors/crm.anchor --anchor-new

   # After each later session:
   ./crm verify-audit --anchor-file /path/outside/repo/anchors/crm.anchor
   ```

6. Enter contacts through the existing write commands (`contact add`, `contact tier`, `note add`, `followup add`, `followup close`, `tier add`, and `tier set`). There is no import command and no delete command, and the audit trail is append-only, so do not paste example rows into the real database. Replace `<contact-name>` with a real contact name in quotes. Replace `<actor>` with an actor name, or omit `--actor` and export `AGENT_CRM_ACTOR`. Replace `<contact-id>` with `data.contact.id` from `contact add`, and replace `<followup-id>` with `data.followup.id` from `followup add`:

   ```sh
   ./crm contact add --kind person --name <contact-name> --actor <actor>
   ./crm note add --contact <contact-id> --channel email --body "Sent intro note." --actor <actor>
   ./crm followup add --contact <contact-id> --summary "Check reply" --due "$(date -u +%Y-%m-%d)" --actor <actor>
   ./crm followup close <followup-id> --actor <actor>
   ```

To restore from a backup, follow the restore recipe in [Backup and restore](#backup-and-restore). For path-guard and anchor-file rules, see [Storage and reset](#storage-and-reset) and [Audit trail](#audit-trail).

### Limits

This list is not complete. This stage does not guarantee the following:

- Authenticated identity. The actor name is self-declared through `--actor` or `AGENT_CRM_ACTOR`.
- Encryption at rest. The SQLite database, backups, and anchor files are stored unencrypted on disk.
- Prevention against a direct SQLite client. Schema v5 triggers prevent un-audited writes by the CLI and by cooperative clients that leave triggers on. A client that switches triggers off for its connection (`.dbconfig enable_trigger off`, Python `setconfig`) or drops and recreates them can still change rows with no schema change. Prevention would need OS isolation (only the CLI can reach the file), which is not built.
- Detection of such writes in `demo` databases. On a `real` database, `verify-audit` reconciles the tables with the audit entries and fails on unaudited, missing, or changed rows. `demo` seed rows have no audit entries, so `demo` databases are not reconciled and the integrity of their `contacts`, `notes`, `followups`, and `tiers` rows is not covered.
- Truthful audit entries. A direct client can append a correctly hashed entry with any actor and then make the matching write; reconcile accepts it because the tables match the audit trail.
- Detecting a truncated audit tail or a full database rewrite without an anchor file kept outside the database.
- Anchor-file integrity. An anchor file only helps if the same user who can rewrite the database cannot also rewrite or truncate the anchor file. A local anchor file does not meet that bar; [publishing anchors](#publishing-anchors) to a separate git repository moves the anchor off the database's disk, but only against accidents and non-adversarial tampering (next point).
- Detecting a deliberate attacker. The published anchors live in a private repository under `oliverwiemers`, and the Mac's `gh` token (and any credential on the Mac that can push to that repository) can force-push, rewrite, or delete it. Anyone holding such a credential can rewrite both the database and the published anchors. There is no OS isolation either: the publisher runs as the normal user, and its scripts, clone, saved state, and scheduler entry are writable by every agent, which can stop it, edit it, or delete its saved sha.
- Detecting anything inside the window. A rewrite of audit entries that were never published is accepted and then published. The window is the time since the last successful publish (intended cadence every 15 minutes); a sleeping Mac, a network or GitHub outage, a failed push, or a stopped job makes it longer, and nothing alarms on staleness.
- Trustworthy times. Commit times and the `claimed-time` line in the anchors history are written by the publisher on the Mac and are claims only; GitHub's push time is not fetched.
- Migrating schema v2 files. `crm migrate` upgrades schema v3 and v4 only; v2 files predate the hash chain.
- A migrated file's history before the migration. `crm migrate` checks the chain, any anchor file you give it, and (for `real` files) reconcile before upgrading, but tables written around the old CLI in ways that still reconcile are not detectable.

See [What it does not detect](docs/anchor-publishing.md#what-it-does-not-detect) for the published anchors, [Does not guarantee](docs/design-real-data-and-audit.md#does-not-guarantee-this-stage), and the verification limits in [`.agents/skills/verify-agent-crm/SKILL.md`](.agents/skills/verify-agent-crm/SKILL.md#limits) for the full list.

## Publishing anchors

`crm` itself never touches the network. Two scripts copy the anchor of a `real` database to a separate git repository and check it there, using only `git`, `./crm`, and POSIX tools:

- [`scripts/anchor-publish.sh`](scripts/anchor-publish.sh) (`--first` on the first run) checks that the database is the pinned lineage (`EXPECT_DB_ID`), fetches the anchors repository, checks that the history it saw last is still there and that every new commit only appended to `anchors/<db_id>.log`, runs `./crm verify-audit --anchor-file` (chain, every published line, and reconcile), and pushes the new line without `--force`. Exit `0` means published or unchanged; `2`, `3`, `4`, `5`, and `7` print one `ALARM:` line (rewrite, rollback, lineage change, missing or edited published log); `6` prints one `RETRY:` line (fetch or push failure, not an alarm); `64` is a usage or configuration error.
- [`scripts/anchor-verify.sh`](scripts/anchor-verify.sh) `<anchors-remote>` re-checks everything from a fresh clone, read-only: it walks the whole history from the root and runs `./crm verify-audit --anchor-readonly`.

The intended setup is a private repository under `oliverwiemers`, published every 15 minutes, alarming only on detected rewrites or rollbacks. That detects accidents (a bad upgrade, a restored old backup, a slip in a direct `sqlite3` session) and non-adversarial tampering. It does **not** stop or reliably detect a deliberate attacker who holds the Mac's `gh` token or any other credential that can push to the anchors repository, and without OS isolation every agent can stop or edit the publisher. Nothing in this repository creates the anchors repository or installs a scheduled job. Setup steps, the exit codes, what to do on each alarm, and the limits are in [`docs/anchor-publishing.md`](docs/anchor-publishing.md).

## Verify

Run `.agents/skills/verify-agent-crm/scripts/verify-loop.sh` to drive `./crm` on an isolated `/tmp` copy and write `transcript.log`, `summary.json`, `evidence.md`, and `evidence.json` under `/tmp` (or `VERIFY_EVIDENCE_DIR`).
The agent-facing feature map in [`.agents/skills/verify-agent-crm/features/README.md`](.agents/skills/verify-agent-crm/features/README.md) ties every CLI task to its `verify-loop.sh` proof step.
CI runs unit tests and `verify-loop.sh` on Python 3.9 and 3.15 and posts the evidence table as a sticky comment on every PR.
See [`.agents/skills/verify-agent-crm/SKILL.md`](.agents/skills/verify-agent-crm/SKILL.md) for usage, environment variables, and verification limits.
