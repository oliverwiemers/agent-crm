# Status

I inspect any database path without creating a file to learn its file `kind`, `mode`, `schema_version`, `db_id`, `head_hash`, counts, and whether `AGENT_CRM_EXPECT_MODE` and real-mode path guards hold.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `status.demo` | inspect an initialized demo DB, an absent path, or `AGENT_CRM_EXPECT_MODE` mismatch | `./crm status` | exit 0; `ok: true`, `command: "status"`, `mode`, `data{db_path,kind,mode,schema_version,db_id,head_hash,contacts,notes,followups,tiers,audit_entries,expect_mode_ok,path_ok}` | `status.demo` |
| `status.damaged_and_foreign` | classify a damaged or non-SQLite foreign file without modifying bytes | `./crm status` | exit 0; `ok: true`, `command: "status"`, `mode: null`, `data{db_path,kind:"damaged"\|"foreign",mode:null,schema_version:null,db_id:null,head_hash:null,expect_mode_ok:null,path_ok:null}` | `status.damaged_kind`, `status.lookalike_object` |
| `status.legacy_v1` | classify a legacy v1 database and see its row counts | `./crm status` | exit 0; `ok: true`, `command: "status"`, `mode: null`, `data{db_path,kind:"legacy_v1",mode:null,schema_version:null,db_id:null,head_hash:null,contacts,notes,followups,tiers:null,audit_entries,expect_mode_ok:null,path_ok:null}` | `legacy.refused` |
| `status.real_path_bad` | inspect a `real` database that violates the path guard | `./crm status` | exit 0; `ok: true`, `command: "status"`, `mode: "real"`, `data{db_path,kind:"current",mode:"real",path_ok:false}` | `real.copied_into_data_refused` |

## Gotchas
- A directory or unreadable path returns `db_error` (not proven by the loop; covered by unit tests).
- `status` exits `0` even when `data.expect_mode_ok` or `data.path_ok` is `false`; callers must inspect those fields rather than branching only on exit code.
- `status` never creates a database file, but opening a WAL database can create `-wal`/`-shm` sidecars and its `mode=rw` retry can roll back a hot journal.
- `status` on a non-empty zero-table SQLite file (`kind: "foreign"`) and `mode=ro`-first open behavior are not proven by the loop.
