# Design: real-data guard and tamper-evident audit

Status: implemented (decided 2026-12-07).

Phases referenced in verification scripts and tests: R1 schema v2 (`crm_meta`, `classify`, `status`, transactional `reset`), R2 audit chain (schema v3), R3 `verify-audit`, R4 real mode, R5 `backup`, R6 README checklist.

## Goal

Turn "demo data only" from a README sentence into an enforced guard, and make the audit trail tamper-evident, so real contacts can enter later without a redesign. Real contacts wait until after the Grok for Builders application; this stage builds the guard and loads no real data.

Fixed inputs (agreed 2026-12-07):

- Standard-library Python + SQLite, CLI only.
- Real data only at an explicit DB path outside the repo, and `reset` refuses there.
- Backup before bulk entry. No import command and no `restore` command.
- The actor stays self-declared.
- Order: append-only audit first, then hash chain + `verify-audit`.
- Authenticated identity belongs only to shared DBs that span trust domains and is out of scope here.

## Shape A (chosen): the database file owns its mode

Each concern has a single owner, and everything stays in one SQLite file driven by the single `crm` script:

- **Mode (`crm_meta.mode`):** stored inside the database file itself (`demo` or `real`), guarded by SQLite triggers that block inserting a second row (including `INSERT OR REPLACE`), modifying immutable metadata (`mode`, `db_id`, `created_at`, `genesis_hash`), or deleting the row. A missing `crm_meta` never implies `demo` unless the file matches the exact legacy v1 table set; every command classifies the file against an explicit object manifest and fails closed on damaged, unknown-mode, older, newer, or foreign files.
- **Lineage (`crm_meta.db_id`):** a 32-lowercase-hex identifier naming a database lineage rather than a single file, preserved across backups and restores. Rejecting non-32-hex values as `damaged` ensures `db_id:N:H:B:R` anchor lines split unambiguously on `:`.
- **Tamper-evident audit (`audit_entries` + external anchor file):** SQLite triggers enforce append-only, contiguous IDs, and `prev_hash` linkage (starting from immutable `crm_meta.genesis_hash`, which binds `db_id` and `mode`). Hashing raw stored `changes` text via `changes_hash` rather than parsed JSON catches duplicate-key rewrites and lets a redacted payload (`{"redacted":true}`) preserve chain continuity without rewriting hashes. `verify-audit` continues past breaks using each row's stored `hash`, and `new_break` fires on any bad entry after position `N` of the last anchor line (not `bad_count > known_bad`) so repairing an old bad row can never absorb a new break.
- **Transactional reset:** `reset` runs only on absent, `demo`, `legacy_v1`, or older `demo` files in one `BEGIN IMMEDIATE` transaction (drop children first, recreate schema, seed, log `reset`), rather than `os.replace`, because `os.replace` lost concurrent commits in testing.
- **Online backup:** `backup --out` uses SQLite's online backup API (guarded by a concurrent-write unit test and a WAL-visibility loop check), claims `--out` with `O_CREAT|O_EXCL`, sets `0400`, refuses the source directory (both lexical and resolved parent) and existing destination sidecar names so `-journal`/`-wal`/`-shm` files cannot collide, and reads `head_hash` and `chain_ok` from the destination.
- **Inspectable failure (`status`):** `status` is exempt from `AGENT_CRM_EXPECT_MODE` and real-mode path refusal and answers for every file kind it can open so callers can inspect `kind`, `path_ok`, and `expect_mode_ok` instead of hitting an opaque refusal.

Every PR that changes DDL bumps the schema version.

## Shape B (rejected): mode comes from where the file is

Shape B would decide mode from `AGENT_CRM_MODE=real` or "outside the repo = real", enforce append-only in Python only, reset demo by `os.replace`ing a new file, keep the chain head in a sidecar file, and back up as a JSON export.

It was rejected because:

- Mode would have two owners (environment and path), so the same file would behave differently depending on how it is addressed (and temp verification DBs under `/tmp` would count as real).
- A sidecar chain head drifts from the DB when one file is copied or backed up without the other.
- Any `sqlite3` client can bypass a Python-only append-only rule.
- An `os.replace` reset loses concurrent writes.
- A JSON export requires an import command to restore, which we explicitly avoid.

Honest cost of Shape A: callers learn `status`, `verify-audit`, `backup`, `--mode`, two error codes (`refused`, `audit_broken`), the anchor file, and passing the same explicit absolute `AGENT_CRM_DB` path on every real-mode call.

## Real-mode guard rule

- `init --mode real` requires an explicit absolute `AGENT_CRM_DB` outside the checkout running `crm` (`outside_repo`, checking lexical, physical-parent, and resolved ancestors via `samefile`), `st_nlink <= 1`, and no existing file (an existing zero-byte file is `refused` rather than adopted because `O_EXCL` cannot claim a file of unknown owner or mode). Missing or relative `AGENT_CRM_DB` returns `refused` (environment fault), not `invalid_args`.
- Every command except `status` targeting a `real` database enforces the same path and `st_nlink <= 1` guard before and after opening (leaving bytes unchanged on refusal); `reset` is always `refused` on `real` databases.
- For a `real` database, `verify-audit --anchor-file` and `backup --out` must also satisfy `outside_repo`.
- `AGENT_CRM_EXPECT_MODE` catches the reverse mistake (accidentally writing real data into the default `demo` DB when `AGENT_CRM_DB` was omitted), refusing mismatches on reads, writes, and file-creating `init`/`reset`.

## Does not guarantee (this stage)

- Detecting a full chain rewrite or a truncated tail without an anchor recorded outside the DB.
- Integrity of `contacts`, `notes`, `followups`, or `crm_meta` rows. The hash chain covers audit entries only. (Superseded in part by schema v5: data triggers refuse un-audited writes by the CLI and cooperative clients, and `verify-audit` reconciles `contacts`, `notes`, `followups`, and `tiers` against the audit entries on `real` databases. This still holds for `demo` databases and for `crm_meta`; see the README Limits.)
- Identity. `actor` stays self-declared.
- Prevention of tampering by a writer with filesystem access. Anyone who can write the file can drop triggers; dropping a trigger without recreating it marks the file `damaged` so every command except `status` (including `verify-audit`) returns `db_error` (recovery for a real DB is restoring from backup).
- Isolation between clones. "Inside the repo" means inside the checkout that runs `crm`, so another clone or worktree counts as outside.
- Showing every attested entry via `audit`: `verify-audit` checks all entries, while `audit` shows at most 500 with no pagination.
- Anchor-file integrity: the same user who can rewrite the DB can rewrite or truncate the anchor file. Publishing anchors to a separate git repository ([anchor-publishing.md](anchor-publishing.md), audit hardening P3) moves the anchor off the Mac's disk but, with a private repository the Mac's `gh` token can rewrite and no OS isolation, detects only accidents and non-adversarial tampering, not a deliberate attacker holding a push credential; anything after the last successful publish stays in the window.
- Detecting a tombstone added after the last anchor before the next anchor (shows only as a higher `redacted` count until anchored), or distinguishing a legitimate redaction from a tamper tombstone: anchors cannot tell them apart, so a legitimate redaction fails earlier lines' `R` check by design and requires starting a new anchor file (`--anchor-new`) while keeping the old one.
- Advancing an existing anchor file after a `new_break`: a `new_break` freezes that anchor file by design so new breaks are never absorbed into `B`; after investigating, start a new anchor file (`--anchor-new`) and keep the old one (which is also how a known bad row gets `B > 0`).
- `B`-set identity: `B` is a count of bad entries within the first `N` entries, not the set; tampering a known-bad row, or moving a break while keeping the count, is not detected by the prefix check.
- Case-variant path checks on case-sensitive volumes (recorded as skipped), and macOS `/.vol` volfs path checks where `/.vol` is unavailable (recorded as skipped).
- Defending the real-mode path check or `backup --out` against a concurrent same-user process racing the check-to-open window (TOCTOU) or SQLite's by-name open: post-open re-checks and `fchmod`/`lstat` inode checks narrow the window (and `backup` reports `db_error`, never false success), but a concurrent same-user process can still win; the guards target mistakes, not an adversary with write access.
- Migrating schema v2 databases. `crm migrate` (audit hardening P2) upgrades schema v3/v4 files to v5 in place after a verified backup, refusing broken chains, failed anchor lines, and (for `real` files) reconcile mismatches; until migrated, v3/v4 files stay read-only (read commands, `verify-audit` with reconcile skipped as `schema_older`, and `backup` work; writes return `db_error` naming `crm migrate`), and `real` files are never reset. v2 files predate the hash chain and cannot be migrated.
- Encryption at rest.
