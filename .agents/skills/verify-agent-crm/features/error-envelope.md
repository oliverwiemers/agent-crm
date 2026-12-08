# Error envelope

I rely on every failing `./crm` call returning one JSON object on `stdout` with `ok: false`, `command`, and `error.code`, deterministic error precedence, exit code `1` or `2`, and plain-text `--help`.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `errors.unknown_command` | handle an unknown or missing subcommand | `./crm contact delete <id>` | exit 2; `ok: false`, `command: null`, `error.code: "invalid_args"` | `preinit.unknown_command`, `preinit.missing_subcommand` |
| `errors.precedence` | rely on error order (`invalid_args` > `missing_actor` > `db_error` > `not_found`) | `./crm contact add --kind person --name "   "` | exit 2 `invalid_args`, exit 2 `missing_actor`, or exit 1 `db_error` in precedence order | `preinit.invalid_over_missing_actor`, `preinit.missing_actor_over_db_error`, `preinit.db_error_over_not_found` |
| `errors.missing_actor` | catch a missing or whitespace-only actor without env fallback on blank `--actor` | `./crm contact add --kind person --name <name>` | exit 2; `ok: false`, `command: "contact.add"`, `error.code: "missing_actor"` | `guard.missing_actor`, `guard.blank_actor_override`, `guard.whitespace_env_actor` |
| `errors.strict_flags` | reject abbreviated flags, `--flag=value`, duplicates, extra positionals, and `--actor` on reads/`init` | `./crm contact list --lim <n>` | exit 2; `ok: false`, `error.code: "invalid_args"` | `guard.abbreviated_flag`, `guard.equals_flag`, `guard.duplicate_flag`, `guard.extra_positional`, `guard.actor_on_read` |
| `errors.bad_id_and_limit` | reject non-positive/non-integer IDs and out-of-range `--limit` | `./crm contact show <invalid-id>` | exit 2; `ok: false`, `error.code: "invalid_args"` | `guard.invalid_id`, `guard.limit_bounds` |
| `errors.help_exception` | print plain-text usage with `--help` or `-h` | `./crm --help` | exit 0; plain-text `Usage:` on `stdout` (not JSON) | `preinit.help_long`, `preinit.help_short`, `preinit.help_subcommand` |

## Gotchas
- Never branch on `error.message` wording; branch on exit code (`1` or `2`) and `error.code`, and parse `stdout` only (`stderr` is not part of the contract).
- Passing `--actor` before the subcommand fails with `command: null` and `invalid_args`.
- Oversized positive integer IDs pass syntax validation and return `not_found` (exit `1`) on an initialized database rather than `invalid_args`.
