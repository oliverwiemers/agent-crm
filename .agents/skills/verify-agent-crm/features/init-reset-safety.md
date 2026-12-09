# Init and reset safety

I initialize a disposable demo database idempotently, rebuild or reset demo data only with explicit `--yes` and an actor, and rely on mode and metadata guards to protect non-CRM, legacy, and `real` files.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `init_reset.init_demo` | create and seed a demo database on an absent or zero-byte path | `./crm init` | exit 0; `ok: true`, `command: "init"`, `mode: "demo"`, `data{db_path,created:true,contacts,notes,followups,tiers,audit_entries}` | `init`, `init.zero_byte` |
| `init_reset.init_paths` | initialize a nested or relative `AGENT_CRM_DB` path from the current working directory | `./crm init` | exit 0; `ok: true`, `command: "init"`, `mode: "demo"`, `data{db_path,created:true,contacts,notes,followups,tiers,audit_entries}` | `init.parent_dirs`, `init.relative_db_cwd` |
| `init_reset.init_idempotent` | run `init` again on an existing database without losing writes | `./crm init` | exit 0; `ok: true`, `command: "init"`, `mode`, `data{db_path,created:false,contacts,notes,followups,tiers,audit_entries}` | `init.idempotent` |
| `init_reset.read_before_init` | fail closed when reading before any database exists | `./crm contact list` | exit 1; `ok: false`, `command: "contact.list"`, `error.code: "db_error"` | `preinit.read_before_init` |
| `init_reset.non_crm_refused` | protect non-SQLite and zero-table SQLite files from `init` | `./crm init` | exit 1; `ok: false`, `command: "init"`, `error.code: "db_error"` | `init.non_crm_file` |
| `init_reset.reset_guards` | block `reset` when `--yes` is missing/abbreviated or actor is absent | `./crm reset` | exit 2; `ok: false`, `command: "reset"`, `error.code: "invalid_args"\|"missing_actor"` | `reset.guard_missing_yes`, `reset.guard_abbreviated_yes`, `reset.guard_missing_actor`, `reset.guard_db_intact` |
| `init_reset.reset_demo` | wipe a demo database, reload `demo.json`, and record one `reset` audit entry | `./crm reset --yes --actor <agent>` | exit 0; `ok: true`, `command: "reset"`, `mode: "demo"`, `data{db_path,contacts,notes,followups,tiers,audit_entries,audit_id}` | `reset.execute`, `reset.full_readback`, `reset.audit_verify` |
| `init_reset.legacy_v1` | fail closed on legacy v1 reads/`init` and rebuild via `reset --yes` | `./crm reset --yes --actor <agent>` | exit 0; `ok: true`, `command: "reset"`, `mode: "demo"`, `data{db_path,contacts,notes,followups,tiers,audit_entries,audit_id}` | `legacy.refused`, `legacy.reset_rebuilds` |
| `init_reset.reset_real_refused` | refuse `reset --yes` on a `real` database leaving bytes unchanged | `./crm reset --yes --actor <agent>` | exit 1; `ok: false`, `command: "reset"`, `error.code: "refused"` | `reset.refuses_real`, `real.reset_refused` |
| `init_reset.expect_mode` | fail closed when `AGENT_CRM_EXPECT_MODE` mismatches or is invalid | `./crm init` | exit 1; `ok: false`, `error.code: "refused"` | `expect_mode.mismatch`, `expect_mode.on_create` |
| `init_reset.meta_triggers` | rely on `crm_meta` triggers blocking overwrite or deletion | `./crm init` | SQLite triggers reject `INSERT OR REPLACE`, `UPDATE` on protected columns, and `DELETE` | `meta.insert_or_replace_blocked` |
| `init_reset.working_tree_isolated` | keep the source checkout's `data/crm.db` untouched during verification | stat-only check on source working tree (no CLI command) | source working tree `data/crm.db` stat unchanged before and after run | `isolation.working_tree` |

## Gotchas
- Never run `./crm reset --yes` with `AGENT_CRM_DB` unset inside the real working tree; run inside a temp copy or with a temp `AGENT_CRM_DB`.
- Working-tree isolation is checked by the loop's `isolation.working_tree` stat step (no CLI output).
- Relative `AGENT_CRM_DB` resolves from the current working directory, while default `data/crm.db` resolves relative to the `crm` script.
- A non-empty SQLite file with zero tables is treated as non-`agent-crm` and returns `db_error` untouched.
- Missing or invalid `demo.json` handling and `reset` on non-SQLite/zero-table files are not proven by the loop (covered by unit tests).
