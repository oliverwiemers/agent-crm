# Backup

I take consistent read-only (`0400`) SQLite snapshots into a separate directory, verify that destination `head_hash` and `chain_ok` are read from the backup file, and follow the copy-and-reanchor restore flow when needed.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `backup.demo` | back up a `demo` DB (clean, broken chain, or uncheckpointed WAL) | `./crm backup --out <path>` | exit 0; `ok: true`, `command: "backup"`, `mode: "demo"`, `data{path,mode,db_id,contacts,notes,followups,tiers,audit_entries,head_hash,chain_ok}` | `backup.demo` |
| `backup.real_outside` | back up a `real` database to a separate directory outside the repo | `./crm backup --out <path>` | exit 0; `ok: true`, `command: "backup"`, `mode: "real"`, `data{path,mode:"real",db_id,contacts,notes,followups,tiers,audit_entries,head_hash,chain_ok}` | `backup.real_outside` |
| `backup.readonly_mode` | rely on `0400` permissions blocking direct writes against a backup file | `./crm backup --out <path>` | exit 0; backup file is `0400`, and writing to it exits 1 `db_error` | `backup.readonly_mode` |
| `backup.refuse_existing` | refuse overwriting an existing file or following a dangling symlink | `./crm backup --out <path>` | exit 1; `ok: false`, `command: "backup"`, `error.code: "refused"` | `backup.refuse_existing`, `backup.refuse_dangling_symlink` |
| `backup.refuse_same_dir` | refuse writing a backup into the source database's directory | `./crm backup --out <path>` | exit 1; `ok: false`, `command: "backup"`, `error.code: "refused"` | `backup.refuse_same_dir` |
| `backup.refuse_in_repo_real` | refuse backing up a `real` database into any in-repo path | `./crm backup --out <path>` | exit 1; `ok: false`, `command: "backup"`, `error.code: "refused"` | `backup.refuse_in_repo_real` |
| `backup.restore_and_write` | restore from a backup, verify `head_hash`, re-anchor, and continue writing | copy the backup to a new path, `chmod 600`, then `./crm verify-audit`, `./crm status`, `./crm contact add` | exit 0; `ok: true` across restore `verify-audit` (matching `head_hash`), `status` (same `db_id`), `contact add`, `contact show`, and anchor advance | `backup.restore_write` |

## Gotchas
- There is no `restore` command: copy the `0400` backup to a new path in a different directory than future backups, `chmod 600`, point `AGENT_CRM_DB` at it, and start a new anchor file with `--anchor-new` while keeping the old one.
- Restore preserves `db_id` because `db_id` names a database lineage rather than a single file.
- `backup` does not create missing parent directories; a missing, non-directory, or unwritable parent returns `db_error` (not proven by the loop; covered by unit tests).
- Refusal of pre-existing destination sidecar names (`<out>-journal`, `<out>-wal`, `<out>-shm`) and partial-file cleanup on busy timeout are not proven by the loop (covered by unit tests).
