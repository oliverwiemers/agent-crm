# Plan: real-data guard and tamper-evident audit

Design: [design-real-data-and-audit.md](design-real-data-and-audit.md). Nothing here is implemented. Each PR is one change with its own evidence. Neon (agy) writes the code, Claude Code reviews it, every finding is fixed or answered in a PR comment, and then the PR is merged. Execution starts only on an explicit go.

## Landing order

```
R1 schema v2 ──> R2 append-only + chain ──> R3 verify-audit ──> R4 real mode ──> R5 backup ──> R6 real-data docs
```

The PRs land strictly in order. R1–R5 all edit `crm`, `README.md`, `tests/test_crm.py` and the verify skill, so parallel branches would only conflict. R4 must not move ahead of R2: a real DB at v2 has no protection against v1 code (see the design's schema versions).

The bar for every PR:

- [ ] `python3 -m unittest discover -s tests` passes on 3.9.6 and 3.15.2.
- [ ] `verify-loop.sh` exits 0 on clean `crm`.
- [ ] `mutation-check.sh` catches every mutant on its expected step. The mutant count only grows, and no mutant is deleted.
- [ ] Evidence goes in a PR comment: the transcript path and `summary.json`, the mutation output, and the test summaries.
- [ ] `README.md` changes in the same PR as the behavior. In SKILL.md, each new promise is added under `### Guarantees` (with its loop step and mutant) or under `### Does not guarantee`.

## R1 `feat(crm): schema v2, crm_meta, classify, status, one-transaction reset`

- [ ] Depends on: main.
- [ ] Files: `crm`, `README.md`, `tests/test_crm.py`, `tests/test_verify_skill.py` if needed, verify skill (`SKILL.md`, `features/init-reset-safety.md`, new `features/status.md`, `scripts/verify-loop.sh`, `scripts/mutation-check.sh`).
- [ ] Change: `crm_meta` with the final `mode IN ('demo','real')` CHECK, 32-lowercase-hex `db_id` (`uuid4().hex`), and meta triggers including the `BEFORE INSERT` that blocks a second row. `classify` with the exact object manifest (filtering SQLite internal objects with `substr(name,1,7) <> 'sqlite_'` and treating non-32-hex `db_id` as `damaged`). `Target`, `DbInfo`, `open_db`. `create_schema` shared by `init` and `reset`.
  - Reset allowed only for mode `demo` or a `legacy_v1` file. It runs as one `BEGIN IMMEDIATE`, drops tables children first, and refuses unknown objects.
  - Older, newer, damaged and unknown-mode files fail closed.
  - New read command `status`, opened with `file://...?mode=ro` (retrying once with `mode=rw` on a regular file for hot-journal or WAL recovery). Answers for every file kind it can open; a path that is not a readable regular file is `db_error`.
  - `mode` in every success response, and `AGENT_CRM_EXPECT_MODE`: empty counts as unset; checked against the mode about to be created when a file is created; invalid non-empty values refused; `status` exempt (`expect_mode_ok` is null when `mode` is null). `verify-loop.sh` and `tests/test_crm.py` clear the variable.
  - `status` sets `mode`, `schema_version`, and `db_id` to null outside `current`/`older`/`newer`, and gives counts only for `current` and `legacy_v1` (null otherwise). URIs are percent-encoded with `file://` so `//`-prefixed paths work. `classify` runs on the transaction's own connection.
  - Plain `init` keeps the existing mode.
  - Port all 65 existing mutants to the new function names.
- [ ] Result: `./crm status` prints mode `demo`, `schema_version: 2` and a 32-hex `db_id`. A v1 file is refused with the reset hint, and `reset --yes` rebuilds it to v2 with demo counts. A hand-built file with mode `real` gets `refused` from reset, with its bytes unchanged.
- [ ] Verification, unit:
  - A legacy fixture is refused, then rebuilt.
  - Damaged (including `sqlitex_shadow` lookalike table and invalid `db_id`), newer and unknown-mode fixtures are refused, and reset refuses them too.
  - `status` on `//`-prefixed path, WAL-mode DB, absent DB with `AGENT_CRM_EXPECT_MODE=demo` (`expect_mode_ok: null`), empty `AGENT_CRM_EXPECT_MODE=`, directory, path under a regular file, and unreadable file.
  - Crash mid-reset: import `crm` in the test and patch it to raise after the drops. Expect the pre-reset file, with its triggers. No env-var fault hook.
  - Zero-row and wrong-typed `crm_meta`, and a `schema_version` that disagrees with the objects present, are all `damaged`.
- [ ] Verification, live: loop steps `status.demo`, `legacy.refused`, `legacy.reset_rebuilds`, `reset.refuses_real`, `meta.insert_or_replace_blocked`, `expect_mode.mismatch`, `expect_mode.on_create`, `status.damaged_kind`, `status.lookalike_object`. Mutants: `status` reports the wrong mode, the legacy check is skipped, reset ignores the mode, the second-row trigger is missing, `EXPECT_MODE` is ignored, `manifest_like_wildcard` (reverts to `LIKE 'sqlite_%'`).
- [ ] Verification, perf: none, since no hot path changes.

## R2 `feat(crm): append-only audit with hash chain (schema v3)`

- [ ] Depends on: R1.
- [ ] Files: `crm`, `README.md` (Audit trail), `tests/test_crm.py`, `features/audit-trail.md`, `verify-loop.sh`, `mutation-check.sh`.
- [ ] Change: add `changes_hash`/`prev_hash`/`hash` as `NOT NULL` with no default and `CHECK(typeof(col)='text')`; audit `UPDATE`/`DELETE` triggers; an `INSERT` trigger requiring `id = max+1` and `prev_hash = head`; `append_audit` reads the head inside the transaction and inserts with an explicit id. Add `head_hash` to `status` (for `current` only, null otherwise) and the `undecodable` flag in the `audit` listing. The pure `audit_hash` and `verify_chain` land here, because R2's tests need them. `verify_chain` decodes bytes per row, continues past breaks and handles the tombstone. The genesis hash is derived from `db_id` and mode. Reset starts a new chain. `schema_version` becomes 3, and v2 files follow the "older" rule.
- [ ] Result: `sqlite3 "$DB" "DELETE FROM audit_entries"` fails with `audit_entries is append-only`. `INSERT OR REPLACE` over id 1 fails. The count is unchanged.
- [ ] Verification, unit:
  - A fixed vector (non-ASCII, an astral character, null `entity_id`, nested `changes`, plus one tombstoned row) gives the same hash on 3.9 and 3.15.
  - Invalid UTF-8 stored as TEXT gives `type_error` at that id, not `db_error`.
  - A linked row with a garbage hash, followed by a later edit: both ids appear in `bad_ids`.
  - The v1 `crm` from main (`git show 9edd6cb:crm`) running `reset --yes` against a v3 fixture fails, and the bytes are unchanged.
  - The chain links across every loop write.
  - A stored `\ud800` escape and a `NaN` hash as text, with no crash.
  - A BLOB actor gives a `type_error` break at that id, not an exception (P7).
- [ ] Verification, live: loop step `audit.append_only`, run after `init` and again after `reset`. Mutants: the triggers aren't created, the insert trigger is missing (unchained row accepted), `append_audit` skips `prev_hash`. The "hash covers parsed `changes`" mutant moves to R3, because only a verifier can tell it apart.
- [ ] Verification, perf: an in-process median of 500 chained appends, each with its own commit, with trunk recorded for reference. Fail at 1 ms or more per append.

## R3 `feat(crm): verify-audit with --anchor-file`

- [ ] Depends on: R2.
- [ ] Files: `crm`, `README.md`, `tests/test_crm.py`, `features/audit-trail.md`, `verify-loop.sh`, `mutation-check.sh`.
- [ ] Change: add the `verify-audit [--anchor-file PATH [--anchor-new]]` command, the `audit_broken` code and `error.details`, with the anchor semantics exactly as in the design: `db_id:N:H:B:R` lines, `bad_count` (total, uncapped) plus `known_bad` and `new_bad_ids` (bad ids of entries after position N of the last anchor line, capped 100) when anchored, per-line anchor checks running first (`anchor_malformed`, foreign `db_id` `refused`, `anchor_beyond_tail`, `anchor_mismatch`), `new_break` (non-empty `new_bad_ids`) only when every existing anchor line holds with no line appended, lines appended only when every anchor holds and there is no new break, prefix check, `db_id:0:<genesis>:0:0` for an empty chain, a missing file is `invalid_args` without `--anchor-new`, a foreign `db_id` is `refused`, and a malformed line is `anchor_malformed`. Document in README that after a legitimate redaction (tombstone) or after investigating a `new_break`, start a new anchor file (`--anchor-new`) and keep the old one (earlier lines fail their R check on redaction, and a `new_break` freezes the existing anchor file; `--anchor-new` is also how a known bad row gets `B > 0`), and note in SKILL.md Does not guarantee that anchors cannot tell a legitimate redaction from a tamper tombstone and that a `new_break` freezes the existing anchor file until a new one is started. (The anchor-path `outside_repo` rule for real DBs lands in R4 with `outside_repo`.)
- [ ] Result: on a clean DB, `verify-audit` returns `entries` and `head_hash`. With an anchor file recorded earlier and new writes since, it still passes. After tampering it returns `audit_broken` with `details.first_bad_id`.
- [ ] Verification, unit: the P3 tamper matrix. Edit, delete-middle, forged insert and id swap are caught without an anchor. A truncated tail and a full rewrite are caught only with the anchor file.
- [ ] Verification, live: loop steps:
  - `audit.verify_clean`;
  - `audit.verify_edit`: in a temp copy, edit row 1. Every tamper step drops only the triggers it needs and recreates them afterwards, so the file stays `current` and gives `audit_broken`, not `db_error`;
  - `audit.verify_delete_middle`;
  - `audit.verify_forged_row`: rewrite row k with a self-consistent hash, expect `first_bad_id = k+1`;
  - `audit.verify_dupkey_rewrite`;
  - `audit.verify_anchor_prefix_ok`: writes after the anchor still pass;
  - `audit.verify_anchor_mismatch`;
  - `audit.verify_anchor_truncated`: tail removed, anchor beyond the tail;
  - `audit.verify_anchor_missing_file`: missing, 0-byte, and whitespace-only anchor files without `--anchor-new` (and bare `--anchor-new`) exit 2 with `invalid_args` and leave files unchanged;
  - `audit.verify_anchor_foreign_db`;
  - `audit.verify_anchor_known_bad_new_break`: a garbage-hash row is anchored with B=1 via `--anchor-new`, a later edit after position N returns `audit_broken` with reason `new_break`, `new_bad_ids` set, and no line appended;
  - `audit.verify_anchor_known_bad_prefix`: a garbage-hash row is anchored with B=1, an edit within the first N entries fails the B check with `anchor_mismatch` and no line appended;
  - `audit.verify_anchor_redacted`: a tombstone added after an anchor fails the R check;
  - `audit.verify_anchor_gap_baseline`: a chain with an ID gap is anchored by positional count `N` via `--anchor-new`, re-verifies cleanly, and advances on subsequent writes.

  Mutants: the verifier always returns intact, prev linkage isn't checked, the hash covers parsed `changes`, the anchor is ignored, the anchor is an exact match, anchors with N > entries are skipped, the verifier stops at the first break, B is ignored (caught by `audit.verify_anchor_known_bad_prefix`), new break appended (caught by `audit.verify_anchor_known_bad_new_break`), R is ignored, anchor N indexes by row id instead of position (`anchor_n_by_row_id`, caught by `audit.verify_anchor_gap_baseline`), empty anchor file silently re-baselines without `--anchor-new` (`anchor_empty_rebaselines`, caught by `audit.verify_anchor_missing_file`).
- [ ] Verification, perf: verify 10k entries. Fail at 2 s or more.

## R4 `feat(crm): real mode behind explicit outside-repo path`

- [ ] Depends on: R3 (which depends on R2; R4 adds the `outside_repo` rule for `verify-audit --anchor-file`).
- [ ] Files: `crm`, `README.md` (Storage and reset), `tests/test_crm.py`, `SKILL.md`, `features/README.md`, `features/audit-trail.md`, `features/status.md`, new `features/modes-and-paths.md`, `features/init-reset-safety.md`, `verify-loop.sh`, `mutation-check.sh`.
- [ ] Change: add `init --mode real`, `outside_repo(path)` and the `path_ok_for_real` rule (explicit absolute `AGENT_CRM_DB`, `outside_repo`, `st_nlink <= 1`). Real files are pre-created with `os.open(O_CREAT|O_EXCL, 0o600)`, and new parent directories get `0700`; an existing zero-byte file at the path is `refused` with a hint to remove it (demo `init` on a zero-byte file stays unchanged). For a real DB, the anchor path in `verify-audit --anchor-file` must also satisfy `outside_repo`. `status` answers with `path_ok: false` instead of refusing.
- [ ] Result: `AGENT_CRM_DB=/tmp/x/crm.db ./crm init --mode real` gives mode `real` with zero rows, and the README loop works against it. Each of the following returns `refused` with the file bytes unchanged:
  - reset;
  - `init --mode real` without `AGENT_CRM_DB`, or with a relative one;
  - `init --mode real` on an existing zero-byte file (with a hint to remove it);
  - a path inside the repo, including a case-variant path;
  - an in-repo symlink to a real DB;
  - a hardlinked real DB;
  - a real DB copied into `data/`, for every command except `status` (a test iterates over `COMMANDS`);
  - `init --mode real` on an existing demo DB;
  - `verify-audit --anchor-file` inside the repo for a real DB.
- [ ] Verification, live: one loop step for each refusal above (including `real.zero_byte_refused` and `real.anchor_in_repo_refused`), plus `real.loop` and `real.file_mode` (`0600` file, `0700` new directory). The case-variant step detects a case-sensitive volume and records a skip. Its DB lives outside the verify work dir, because "repo" means the checkout running `crm` (the temp copy). Mutants: the path check is removed, the symlink check is removed, case folding is removed, the nlink check is removed, real init seeds demo data, the file mode is left to the umask, the anchor `outside_repo` check is removed.
- [ ] Verification, perf: none.

## R5 `feat(crm): backup --out`

- [ ] Depends on: R4 for the mode and path rule, and R3, because the evidence uses `verify-audit`.
- [ ] Files: `crm`, `README.md`, `tests/test_crm.py`, new `features/backup.md`, `verify-loop.sh`, `mutation-check.sh`.
- [ ] Change: add `backup --out <path>`. It claims the path with `O_CREAT|O_EXCL`, copies with `Connection.backup`, sets the file to `0400`, and unlinks a partial file on failure. `head_hash` and `chain_ok` are read from the destination. For a real DB, `outside_repo(--out)` must hold. The README restore recipe: copy, `chmod 600`, point `AGENT_CRM_DB` at it, start a new anchor file.
- [ ] Result: follow the restore recipe. `AGENT_CRM_DB=<restored copy> ./crm verify-audit` passes with the `head_hash` printed by `backup`. `status` shows the source's mode and `db_id`. One `contact add` on the restored copy succeeds.
- [ ] Verification, unit: a backup taken during concurrent writes is consistent, repeated 200 times in-process (the P4 check). This test, not the loop, guards "uses the backup API" (see the answered objection in the design).
- [ ] Verification, live: loop steps `backup.demo`, `backup.real_outside`, `backup.refuse_existing`, `backup.refuse_dangling_symlink`, `backup.refuse_same_dir`, `backup.refuse_in_repo_real`, `backup.readonly_mode`, `backup.restore_write`. Mutants: the existing-file check is removed, `backup_same_dir_check_removed`, the in-repo check is removed, `chmod 0400` is skipped, `head_hash` is read from the source.
- [ ] Verification, perf: back up 10k contacts. P4 measured 8–11 ms. Fail at 1 s or more.

## R6 `docs(readme): using real data`

- [ ] Depends on: R5.
- [ ] Files: `README.md`, `.agents/skills/verify-agent-crm/features/README.md` (the index). In ojw-2, `brain/projects/agent-crm.md` gets a separate one-line log PR.
- [ ] Change: a short "Using real data" checklist:
  1. Only after the Grok for Builders application.
  2. `export AGENT_CRM_DB=<absolute path outside the repo>` and `AGENT_CRM_EXPECT_MODE=real`.
  3. `init --mode real`.
  4. `backup` before any bulk entry.
  5. `verify-audit --anchor-file <path outside the repo>` after each session.
  6. Contacts go in through the existing write commands. There is no import.
- [ ] Verification: on a fresh clone of main, run every command the checklist names, top to bottom, against `/tmp`, and attach the transcript.

## Still unproven after R6

- Identity. The actor is still self-declared.
- Detecting a truncated tail or a full rewrite when no anchor file is used.
- Migration of real DBs. P1 showed the pattern works, but none ships until a real DB exists and needs it.
