# Backup

Backup creates a consistent, read-only (`0400`) SQLite snapshot of an initialized `agent-crm` database via `backup --out <path>` using SQLite's online backup API, refuses existing paths, dangling symlinks, existing destination SQLite sidecar names (`<out>-journal`, `<out>-wal`, `<out>-shm`), and `--out` in the same directory as the source database, enforces the outside-repo path guard for `real` databases, removes partial files on failure, and reports `mode`, `db_id`, table counts, `head_hash`, and `chain_ok` read from the destination file.

## Sub-features

- `backup-demo` backs up a `demo` database, returns `path`, `mode`, `db_id`, `contacts`, `notes`, `followups`, `audit_entries`, `head_hash`, and `chain_ok` read from the destination (matching the destination snapshot even under concurrent writes to the source), and still backs up and reports databases with broken audit chains (`chain_ok: false`).
- `backup-real-outside` backs up a `real` database to an outside-repo path in another directory, preserves `mode: "real"` and `db_id`, and reports `head_hash` and `chain_ok` from the destination.
- `backup-refuse-existing-and-symlinks` claims `--out` with `O_CREAT|O_EXCL` so existing files, directories, symlinks to existing files, and dangling symlinks return `refused` (exit `1`) without overwriting existing targets or creating symlink targets.
- `backup-refuse-same-dir` refuses `--out` whose parent directory is the same directory as either the source database path or its symlink-resolved target (`os.path.samefile` on parent dirs, no filesystem writes) with `refused` (exit `1`), keeping source and destination SQLite `-journal`/`-wal`/`-shm` sidecars separated including case/Unicode variants and sidecar-named source databases; pre-existing destination sidecar names (`<out>-journal`, `<out>-wal`, `<out>-shm`) are also refused before claiming `--out` (covered in `tests/test_crm.py`).
- `backup-refuse-in-repo-real` refuses `backup --out <path>` on a `real` database when `--out` resolves inside the checkout running `crm` (including case-variant paths on case-insensitive volumes, in-repo symlinks, outside symlinks pointing into the repo, and macOS `/.vol` paths into the repo), leaving files unchanged and creating nothing.
- `backup-readonly-mode` sets the completed backup file permissions to `0400` regardless of umask, blocking direct writes against the backup file.
- `backup-restore-recipe` restores a backup by copying it to a new path (outside the repository for `real` databases, in a different directory than where later backups go), running `chmod 600`, pointing `AGENT_CRM_DB` at the copy, verifying `verify-audit` (matching the `head_hash` reported by `backup`) and `status` (matching source `mode` and `db_id`), starting a new anchor file with `--anchor-new`, and performing a normal write (`contact add`) read back via `contact show`.

## How to get to it (user POV)

- Run `./crm backup --out /tmp/crm-backup.db` in a terminal.
- Run `AGENT_CRM_DB=/tmp/outside/real.db ./crm backup --out /tmp/outside/backups/real-backup.db` in a terminal.
- Restore by running `cp /tmp/outside/backups/real-backup.db /tmp/outside/restored.db && chmod 600 /tmp/outside/restored.db` and pointing `AGENT_CRM_DB` at `/tmp/outside/restored.db` (storing later backups in `/tmp/outside/backups/`).

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json` with an initialized `demo` database at `$WORK_DIR/data/crm.db`.
- `$REAL_DIR` is a fresh temporary directory outside `$WORK_DIR` (for example under `/tmp`) holding an initialized `real` database `$REAL_DIR/loop.db` and a backup subdirectory `$REAL_DIR/backups`.
- `AGENT_CRM_DB`, `AGENT_CRM_ACTOR`, and `AGENT_CRM_EXPECT_MODE` are unset unless passed explicitly on a command.

- **Back up a `demo` database (clean, broken chain, and concurrent writes).** Run `./crm backup --out "$WORK_DIR/demo_backups/demo-bak.db"`. Exit code is `0`, top-level `mode` is `"demo"`, `data.mode` is `"demo"`, `data.db_id` and counts match `status`, `data.head_hash` matches `verify-audit`, and `data.chain_ok` is `true`. Against a tampered copy with triggers recreated, `backup` into `$WORK_DIR/demo_backups/` still exits `0` with `data.chain_ok` equal to `false`. Under concurrent writes to a WAL-mode demo copy with `wal_autocheckpoint=0`, `backup` into `$WORK_DIR/demo_backups/` includes all writes committed before the backup starts in `data.audit_entries` and `data.head_hash` matches `verify-audit` on a restored copy of the destination file.
- **Back up a `real` database outside the repo.** Run `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm backup --out "$REAL_DIR/backups/real-bak.db"`. Exit code is `0`, top-level `mode` is `"real"`, `data.mode` is `"real"`, `data.db_id` and counts match `status`, `data.head_hash` matches `verify-audit`, and `data.chain_ok` is `true`.
- **Refuse an existing file.** Create a file at `$REAL_DIR/backups/existing.db` with sentinel bytes and run `./crm backup --out "$REAL_DIR/backups/existing.db"` (and again with `AGENT_CRM_DB="$REAL_DIR/loop.db"`). Exit code is `1`, `error.code` is `"refused"`, and the file bytes are unchanged.
- **Refuse a dangling symlink.** Create a symlink `ln -s "$REAL_DIR/backups/missing-target.db" "$REAL_DIR/backups/dangling.db"` and run `./crm backup --out "$REAL_DIR/backups/dangling.db"` (and again with `AGENT_CRM_DB="$REAL_DIR/loop.db"`). Exit code is `1`, `error.code` is `"refused"`, the symlink remains dangling, and `missing-target.db` is not created.
- **Refuse same-directory `--out`.** Run `./crm backup --out "$WORK_DIR/data/same-dir.db"` (demo), `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm backup --out "$REAL_DIR/same-dir.db"` (real), `AGENT_CRM_DB="$WORK_DIR/bak_mirror/bak.db-journal" ./crm backup --out "$WORK_DIR/bak_mirror/bak.db"` (sidecar-named source mirror), and backup a symlinked source `dirA/link.db -> dirB/target.db` into both `dirA/` and `dirB/`. Every call exits `1` with `error.code` equal to `"refused"`, leaves the source database intact and readable, and creates no files.
- **Refuse an in-repo `--out` for a `real` database.** Run `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm backup --out "$WORK_DIR/in-repo-real-bak.db"` (plus case-variant on case-insensitive volumes, in-repo symlink pointing outside, outside symlink pointing into the repo, and macOS `/.vol` path into the repo when available). Every call exits `1` with `error.code` equal to `"refused"` and creates no file.
- **Verify `0400` read-only backup mode.** Under a permissive umask (`0022`), run `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm backup --out "$REAL_DIR/backups/ro-bak.db"`. Exit code is `0`, `ro-bak.db` has mode `0400`, and running `AGENT_CRM_DB="$REAL_DIR/backups/ro-bak.db" ./crm contact add --kind person --name "Blocked" --actor ops` exits `1` with `error.code` equal to `"db_error"` leaving `ro-bak.db` bytes unchanged.
- **Follow the restore recipe and write.** Copy `$REAL_DIR/backups/real-bak.db` to `$REAL_DIR/restored.db`, run `chmod 600 "$REAL_DIR/restored.db"`, then run `AGENT_CRM_DB="$REAL_DIR/restored.db" ./crm verify-audit --anchor-file "$REAL_DIR/restored.anchor" --anchor-new` (exits `0`, `data.head_hash` equals the `head_hash` printed by `backup`), `AGENT_CRM_DB="$REAL_DIR/restored.db" ./crm status` (shows `mode: "real"`, source `db_id`, `path_ok: true`), and `AGENT_CRM_DB="$REAL_DIR/restored.db" ./crm contact add --kind person --name "Restored Contact" --actor ops` (exits `0`, confirmed via `contact show`).
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records all command outputs, file modes, and byte-equality checks.

## Gotchas

- There is no `restore` command. Restoring always copies the `0400` backup to a new path, sets `chmod 600`, points `AGENT_CRM_DB` at the copy, and starts a new anchor file (`--anchor-new`) while keeping the old anchor file.
- `db_id` is preserved across backups and restores because `db_id` names a database lineage rather than a single file.
- `backup` is a read command: it rejects `--actor` with `invalid_args` (exit `2`) and ignores `AGENT_CRM_ACTOR`.
- `backup` does not create missing parent directories for `--out`; a missing, non-directory, or unwritable parent directory fails with `db_error` (`"Backup directory does not exist: <dir>"`, `"Backup directory is not a directory: <dir>"`, or `"Permission denied creating backup: <path>"`, exit `1`) without creating anything.
- `backup` waits about 5 seconds to open plus about 5 seconds for the online copy and unlinks any partial file on timeout or error (covered in `tests/test_crm.py`).
- `backup.demo` verifies SQLite online backup API visibility against uncheckpointed WAL writes (`backup_raw_file_copy` mutant), while the 200x concurrent-write consistency stress test lives in `tests/test_crm.py` (also deterministic via WAL + `wal_autocheckpoint=0`).
