# Error envelope

Error envelope guarantees that every failed `./crm` invocation prints one JSON object with `ok: false`, `command`, and `error.code` on `stdout` and exits with `1` or `2`.

## Sub-features

- `error-unknown-command` sets `command` to `null`, `error.code` to `"invalid_args"`, and exits `2`.
- `error-flag-strictness` rejects abbreviated flags, `--flag=value`, duplicate flags, `--` separators, and `--actor` on read commands or `init`.
- `error-exit-mapping` maps `invalid_args` and `missing_actor` to exit `2`, and maps `not_found`, `already_closed`, `refused`, `audit_broken` (with `error.details`), and `db_error` to exit `1`.
- `error-precedence` evaluates checks in order: `invalid_args`, then `missing_actor`, then `db_error`, then `refused`, then `not_found`, `already_closed`, or `audit_broken`.
- `help-exception` prints plain-text usage and exits `0` for `--help` and `-h`.

## How to get to it (user POV)

- Run any invalid `./crm` command in a terminal and inspect both `$?` and `stdout`.
- Run `./crm --help`, `./crm -h`, or `./crm <subcommand> --help` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json`.
- For precedence checks against an absent database, `data/crm.db` does not exist yet in `$WORK_DIR`.

- **Unknown or missing subcommand.** Run `./crm` and `./crm contact delete 1`. Both exit `2`, print one JSON line with `"ok": false`, `"command": null`, and `"error": {"code": "invalid_args", ...}`.
- **Precedence 1 over 2 (`invalid_args` over `missing_actor`).** With no actor set, run `./crm contact add --kind person --name "   "`. Exit code is `2`, `command` is `"contact.add"`, and `error.code` is `"invalid_args"`.
- **Precedence 2 over 3 (`missing_actor` over `db_error`).** Before `./crm init` and with no actor set, run `./crm contact add --kind person --name "Ada"`. Exit code is `2`, `command` is `"contact.add"`, and `error.code` is `"missing_actor"`.
- **Explicit empty `--actor` does not fall back.** Run `AGENT_CRM_ACTOR="fallback" ./crm contact add --kind person --name "Ada" --actor "   "`. Exit code is `2` and `error.code` is `"missing_actor"`.
- **Precedence 3 over 4 (`db_error` over `not_found`).** Before `./crm init`, run `./crm contact show 999`. Exit code is `1`, `command` is `"contact.show"`, and `error.code` is `"db_error"`.
- **Strict flag parsing on an initialized DB.** Run `./crm init`, then test `./crm contact list --lim 5`, `./crm contact add --kind=person --name=Ada --actor=a`, and `./crm contact list --actor a`. Every call exits `2` with `error.code` equal to `"invalid_args"`.
- **Help exception.** Run `./crm --help` and `./crm contact add --help`. Both exit `0` and print plain-text lines starting with `Usage:` (not JSON).
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records exit codes and raw `stdout` for every case and confirms every non-help error response parses as a single JSON object (e.g. with `python3 -m json.tool`).

## Gotchas

- Never assert exact wording in `error.message`. Callers should branch on exit code and `error.code`.
- `stderr` is not part of the output contract. Always parse `stdout` for the error envelope.
- Putting `--actor` before the subcommand (`./crm --actor a contact add ...`) fails with `command: null` and `invalid_args`.
- Oversized positive integer IDs such as `99999999999999999999999` pass syntax validation and return `not_found` (exit `1`) on an initialized database rather than `invalid_args`.
