# Design: real-data guard and tamper-evident audit

Status: decided 2026-12-07 (/architect). Not implemented. The phases are in [plan-real-data-and-audit.md](plan-real-data-and-audit.md).

## Goal

Turn "demo data only" from a README sentence into a guard, and make the audit trail tamper-evident, so real contacts can enter later without a redesign. Real contacts still wait until Oliver has applied to Grok for Builders. This stage builds the guard and loads no real data.

Fixed inputs (agreed 2026-12-07):

- stdlib Python + SQLite, CLI only.
- Real data only at an explicit DB path outside the repo, and `reset` refuses there.
- Backup before bulk entry. No import command.
- The actor stays self-declared.
- Order: append-only audit first, then hash chain + `verify-audit`.
- Real identity only for shared DBs that span trust domains. That is out of scope here.

## What it touches today

| System | Today (`crm` on main) | Problem |
| --- | --- | --- |
| DB path | `resolve_db_path()`: `AGENT_CRM_DB` or `<repo>/data/crm.db` | Any path works, and nothing marks a file as demo or real. |
| Mode | none | "Demo only" exists only in the README. |
| `reset` | deletes all four tables, audit included | It would wipe real data and its history. |
| Audit | `insert_audit_entry()`, plain rows | Any sqlite3 client can edit or delete rows, and nothing shows it. |
| Backup | none | — |
| Verify skill | 65 loop steps, 65 mutants, Guarantees list | Every new promise needs a loop step and a mutant. |

## Shape A (chosen): the database file owns its mode

On disk it stays one SQLite file:

```
crm_meta(id=1 CHECK, schema_version INT, mode 'demo'|'real', db_id TEXT (32 lowercase hex), created_at, genesis_hash TEXT NOT NULL CHECK(typeof(genesis_hash)='text'))
   triggers: no second INSERT (blocks INSERT OR REPLACE), mode/db_id/created_at/genesis_hash immutable, no DELETE
contacts, notes, followups            unchanged
audit_entries + changes_hash, prev_hash, hash   NOT NULL, no default, CHECK(typeof(col)='text')
   triggers: no UPDATE, no DELETE; INSERT only if id = max+1 and prev_hash = current head (crm_meta.genesis_hash on an empty chain)
```
Schema v3 stores `genesis_hash` in `crm_meta` (immutable via trigger) so the insert trigger enforces genesis linkage on an empty chain and `classify` marks any v3 file whose stored `genesis_hash` disagrees with the recomputed value as `damaged`.

The code stays in the single `crm` file:

```python
Mode = Literal["demo", "real"]
FileKind = Literal["absent", "legacy_v1", "current", "older", "newer", "damaged", "foreign"]

@dataclass(frozen=True)
class Target:                 # built once from argv/env
    path: str                 # absolute
    explicit: bool            # came from AGENT_CRM_DB
    path_ok_for_real: bool    # explicit and outside_repo(path) and st_nlink <= 1

@dataclass(frozen=True)
class DbInfo:                 # parsed once from crm_meta, at the boundary
    mode: Mode
    schema_version: int
    db_id: str

def classify(conn) -> FileKind     # never returns 'absent': open_db decides absent from os.stat first (zero bytes counts for demo)
                                   # read-only; for writes, run on the same connection inside the transaction
                                   # manifest per schema version by object name + type (not SQL text), filtering sqlite_ with substr(name,1,7) <> 'sqlite_'
                                   # treats any db_id other than 32 lowercase hex chars as 'damaged'
def outside_repo(path) -> bool     # absolute + samefile walk on lexical, physical parent (cur + "/.."), and resolved ancestors
def open_db(target: Target, write: bool) -> ContextManager[Tuple[Connection, DbInfo]]
def create_schema(conn, mode: Mode, db_id: str) -> None # init and reset only
def append_audit(conn, actor, action, entity_type, entity_id, changes) -> int
def audit_hash(prev: str, row: AuditRow) -> str         # pure
def verify_chain(rows, genesis: str) -> ChainResult     # pure; never raises
```

### Permission is one function of (mode, path, kind)

| File kind | Demo DB | Real DB |
| --- | --- | --- |
| `absent` | `init` creates demo (zero bytes counts as absent) or real with `--mode real` (zero-byte file is `refused`); `reset` creates demo only, as today; every other command `db_error` | only `init --mode real` creates it (zero-byte file is `refused`) |
| `current` | all commands | all commands except `reset` (`refused`); refused outright (except `status`) when `path_ok_for_real` is false |
| `older` (schema_version below current) | `db_error`: "run ./crm reset --yes" | `db_error`: "needs migration"; never resettable |
| `newer`, unknown mode | `db_error`: "upgrade crm"; fail closed | same |
| `legacy_v1` (exactly the four v1 tables, no `crm_meta`) | `db_error` with the reset hint; `reset` rebuilds it | n/a: v1 had no real mode |
| `damaged` (anything else with crm objects: hash columns without `crm_meta`, `crm_meta` with zero rows, wrong types or non-32-hex `db_id`, missing triggers, `schema_version` disagreeing with the objects present) | `db_error`, no hint, `reset` refuses | same |
| `foreign` (non-SQLite, or SQLite without crm tables) | `db_error`, file untouched | same |

`status` is the exception to every `db_error` and `refused` in this table: it answers for every file kind it can open with a `kind` field, so the CLI never goes silent when a file is damaged; a path that is not a readable regular file is `db_error`. For kinds other than `current`, `older`, and `newer`, `mode`, `schema_version`, and `db_id` are null; `head_hash` is given for `current` only and null otherwise; counts are given for `current` and `legacy_v1` and null otherwise; `expect_mode_ok` is null when `mode` is null.

A trigger dropped and not recreated makes the file `damaged`; every command except `status` then returns `db_error`, including `verify-audit`. For a real DB, recovery is restoring from backup (R5).

Mode has exactly one owner, `crm_meta.mode`. A missing `crm_meta` never means demo unless the file is exactly the v1 object set. `classify` keeps the manifest of known objects, and every command goes through it. `db_id` is 32 lowercase hex characters (`uuid4().hex`); `classify` treats any other `db_id` as `damaged`, so anchor lines split unambiguously on `:`.

### CLI changes

| Command | Behavior |
| --- | --- |
| every command | Success responses add a top-level `"mode"`. If `AGENT_CRM_EXPECT_MODE` is set (non-empty; empty counts as unset) and differs from the file's mode, the command returns `refused`. When `init` or `reset` would create a file, the check compares against the mode about to be created. A non-empty value other than `demo` or `real` is always `refused`. `status` is exempt and returns `expect_mode_ok` (null when `mode` is null). The verify harness and `tests/test_crm.py` clear this variable. This catches the reverse mistake: real contacts written into the demo DB because `AGENT_CRM_DB` was forgotten. |
| `init [--mode demo\|real]` | Without `--mode`, an existing DB keeps its mode and a new one is demo (zero-byte file counts as absent). `--mode real` requires `path_ok_for_real`, otherwise `refused`. A real init writes an empty schema with no seed. It pre-creates the file with `os.open(O_CREAT\|O_EXCL, 0o600)` and creates new parent directories `0700`. For `init --mode real`, an existing zero-byte file at the path is `refused` with a hint to remove it (`O_EXCL` cannot claim it, and `crm` never adopts a file with an unknown owner or mode). Asking an existing DB for the other mode returns `refused`. |
| `status` (new, read) | Opens an existing file read-only (`file://<percent-encoded path>?mode=ro`), retrying once with `mode=rw` on a regular file if a hot journal or WAL file causes a SQLite error. It never creates a database file; opening a WAL database may create SQLite `-wal`/`-shm` sidecars, and the `mode=rw` retry rolls back a hot journal. Answers for every file kind it can open; a path that is not a readable regular file is `db_error`. Returns `kind`, `expect_mode_ok` (null when `mode` is null), `db_path`, `mode`, `schema_version`, `db_id`, counts (for `current` and `legacy_v1`, null otherwise), `head_hash` (genesis hash when the chain is empty; for `current` only, null otherwise), and `path_ok`. It answers even when the path rule fails, so an agent can see why it was refused. It does not verify the chain. |
| `reset --yes` | Allowed only when the mode is exactly `demo` (or `legacy_v1`), otherwise `refused` before any DDL. Runs as one `BEGIN IMMEDIATE`: refuse if `sqlite_master` has objects outside the manifest; drop tables children first; run `create_schema('demo', new db_id)`; seed; append the `reset` row as the first entry of a new chain. |
| `verify-audit [--anchor-file PATH [--anchor-new]]` (new; reads the DB, writes only the anchor file) | Recomputes the chain from the genesis hash over the stored `prev_hash` values in one deferred read transaction. It continues past a break, using the stored `hash` as the next `prev`, and returns `entries`, `head_hash`, `redacted`, `bad_count` (total, uncapped), `bad_ids` (at most 100) and `first_bad_id`. With an anchor file it also returns `known_bad` (B of the last anchor line) and `new_bad_ids` (bad ids of entries after position N of the last anchor line, capped at 100). A chain counts as intact when `bad_ids` is empty. Anchor lines are `db_id:N:H:B:R`, where N is the number of entries, H is the hash of the N-th entry in id order, B is the bad-id count over the first N entries, and R the redacted count over the first N entries; `db_id` is 32 lowercase hex chars so lines split unambiguously on `:`. `db_id:0:<genesis>:0:0` is valid for an empty chain. Per-line anchor checks run first (`anchor_malformed`, foreign `db_id` → `refused`, `anchor_beyond_tail`, `anchor_mismatch`): every existing line must hold as a prefix — at least N entries exist, the N-th entry in id order has hash H, at most B bad entries fall in the first N entries, and the redacted count in the first N entries is at most R. Only when every existing anchor line holds is `new_bad_ids` checked; if it is non-empty (any bad entry after position N of the last anchor line), the failure reason is `new_break` and the current line is NOT appended (a new break is never absorbed into B). Lines are appended only when every existing anchor holds and there is no new break (on `--anchor-new` with a fresh file, the initial baseline line records the current B). After a legitimate redaction (tombstone), start a new anchor file and keep the old one; earlier lines then fail their R check by design. Likewise, after investigating a `new_break`, start a new anchor file (`--anchor-new`) and keep the old one so anchoring can advance again; this is also how a known bad row (such as a garbage-hash row from a buggy client) gets `B > 0`. A missing or empty anchor file is `invalid_args` unless `--anchor-new` is given. A line with another `db_id` is `refused`. A malformed line is `audit_broken` with reason `anchor_malformed` and its line number. Once R4 introduces `outside_repo`, a real DB's anchor path must also satisfy `outside_repo`. Failures return `audit_broken` with `error.details`: `{reason: hash_mismatch\|link_mismatch\|id_gap\|type_error\|new_break, first_bad_id, bad_count, bad_ids, [known_bad, new_bad_ids]}` for chain or new-break failures, or `{reason: anchor_mismatch\|anchor_beyond_tail\|anchor_malformed, anchor_entries, line}` for anchors. |
| `backup --out <path>` (new, read) | Refuses writing into the same directory as the source database (comparing `--out`'s parent via `os.path.samefile` against both `dirname(abspath(source))` and `dirname(realpath(source))`, with no filesystem writes) so source and destination SQLite sidecars stay separated, and refuses if any destination sidecar name (`<out>-journal`, `<out>-wal`, `<out>-shm`) already exists (`os.path.lexists`, no writes). Claims `--out` with `O_CREAT\|O_EXCL`, so an existing file or a dangling symlink is refused. Copies with `sqlite3.Connection.backup`, then sets the file read-only (`0400`). A real DB's backup must satisfy `outside_repo(--out)`. Removes the partial file on failure. Returns the path, mode, `db_id`, counts, and `head_hash` and `chain_ok` read from the destination. A broken chain is still backed up and reported. To restore: copy the backup to a new path (in a different directory than where later backups go), `chmod 600` it, and point `AGENT_CRM_DB` at it. There is no restore command. After a restore to an earlier state, start a new anchor file and keep the old one. The copy keeps the source `db_id`, because `db_id` names a lineage, not a file. |

### Errors

- New codes: `refused` (exit 1) for a mode, path, expect-mode or anchor-`db_id` rule, and `audit_broken` (exit 1, from `verify-audit` only).
- Precedence: `invalid_args`, then `missing_actor`, then `db_error`, then `refused`, then `not_found` / `already_closed`.
- `init --mode real` without an explicit absolute `AGENT_CRM_DB` is `refused`, not `invalid_args`, because it is an environment fault, not a syntax fault.
- `error.details` is optional and appears only on `audit_broken`. The envelope is otherwise unchanged.

### Hash format

- Genesis: `sha256("agent-crm-audit/1|" + db_id + "|" + mode)`. Flipping the mode or swapping `db_id` breaks the chain.
- `changes_hash` is a stored column: `sha256(changes_text)` of the exact stored TEXT, which is never parsed.
- Row: `sha256(json.dumps(["agent-crm-audit/1", id, actor, action, entity_type, entity_id, changes_hash, created_at, prev_hash]))` with default `json.dumps` settings (ASCII escapes).
- The verifier also checks `sha256(changes) == changes_hash`, unless `changes` equals the tombstone literal `{"redacted":true}`, in which case it counts the row as `redacted`.
  - A duplicate-key rewrite is caught by the `changes_hash` comparison. P7 showed it changes the digest.
  - A payload can later be replaced by the tombstone, and the chain still verifies. After a legitimate redaction, start a new anchor file and keep the old one; earlier anchor lines fail their `R` check by design. The redaction tooling itself is out of scope.
- The caller fetches chain rows with `text_factory = bytes`, and the pure `verify_chain` decodes strictly per row inside its try block. The `audit` listing uses the same per-row decoding and reports undecodable fields as `null` with an `undecodable` flag. A BLOB, invalid UTF-8 (`CAST(X'ff' AS TEXT)` passes the CHECK but fails decoding), a wrong type, or any per-row exception is a `type_error` at that id, never a crash or `db_error`.
- `append_audit` reads the head inside `BEGIN IMMEDIATE` and inserts with an explicit id. The insert trigger enforces id and linkage for every client, but cannot check `hash`. A client can still append a linked row with a garbage hash. That shows up as one bad id, and because the verifier continues past it, it does not mask later tampering. If the hash is undecodable (invalid UTF-8), it shows up as two bad ids (that row and the next, whose `prev_hash` carries the same bytes), and CLI writes return `db_error` until another row is appended by a client.

### Schema versions

| Version | Introduced in | Contents |
| --- | --- | --- |
| 1 | v1, today | four tables |
| 2 | R1 | `crm_meta` with the final mode CHECK, `db_id`, meta triggers. v2 gives no protection against v1 code: main's `reset` succeeds on a v2 file. That is acceptable because no CLI can create a real DB before R4, and the plan makes R4 depend on R2 (v3). |
| 3 | R2 | `crm_meta.genesis_hash` (immutable, verified by `classify`), `changes_hash`, `prev_hash` and `hash` with type CHECKs, and audit triggers enforcing both empty-chain genesis linkage and tail linkage. v1 code's `DELETE` is blocked here. |

Every PR that changes DDL bumps the version. R3–R6 change no DDL. No migration code ships in this stage: older demo files are reset, and there are no older real files. P1 showed an in-place migration works, for when one is needed.

## Shape B (rejected): mode comes from where the file is

Shape B decides mode from `AGENT_CRM_MODE=real` or "outside the repo = real", enforces append-only in Python only, resets demo by `os.replace`ing a new file, keeps the chain head in a sidecar file, and backs up as a JSON export.

It lost for these reasons:

- Mode would have two owners (env and path), so the same file would behave differently depending on how it is addressed. The verify skill's `/tmp` DBs would count as real.
- A sidecar head drifts from the DB. A copy or backup takes one file and not the other.
- Any `sqlite3` client can bypass a Python-only rule.
- An `os.replace` reset loses writes (P2).
- A JSON export needs an import to restore, and import is what we are avoiding.

Honest cost of A: callers learn `status`, `verify-audit`, `backup`, `--mode`, two error codes, the anchor file, and that `AGENT_CRM_DB` must be the same absolute path on every call. Each of those has one owner: mode lives in `crm_meta`, the path rule in `Target`, the chain in `audit_entries`, and the anchor in the anchor file the agent names.

## Prototypes (throwaway, `~/code/agent-crm-work/arch/proto`, never committed)

P1–P4: Neon wrote and ran them on Python 3.9.6 (SQLite 3.54.0) and 3.15.2 (SQLite 3.54.1), and I re-ran them on 3.9.6 with the same outcomes.

| # | Fork | Observed | Decision |
| --- | --- | --- | --- |
| P1 | In-place v1→v2 migration | `ADD COLUMN … NOT NULL` needs a `DEFAULT`. A second run is a no-op. Two concurrent processes: 20/20 clean. `os._exit` at 7 points: 20/20 left a pure v1 file, and every retry upgraded it. | Works, not needed now. |
| P2 | Demo reset by `os.replace` vs one transaction, against a writer doing 200 transactions | `os.replace`: 3–5 commits returned OK and were then lost, plus "readonly database" errors. A forced probe lost the write every time. One transaction: 0 errors, 0 lost; a crash after `DROP TRIGGER` left the triggers intact 10/10. | Reset is one transaction. |
| P3 | What the chain detects | Edits, a deleted middle row, a forged insert and swapped ids were each caught at the exact first bad id. A truncated tail and a full rewrite were caught only against an external `(count, head)` anchor. | Anchor file, as a prefix check. |
| P4 | `Connection.backup` during 500 writes | Every snapshot was consistent with a valid chain, the mode was preserved, 0 writer errors. A 10k-contact DB took 8–11 ms. | `backup` uses the backup API. |
| P5–P7 | Reset as designed, the insert triggers, hash v3 | See below. | Adopted. `changes_hash`, the tombstone and continue-past are not prototyped. |

### P5–P7 results

Neon wrote these scripts. I ran them myself on 3.9.6 and 3.15.2 and got identical outcomes on both.

- **P5, reset as designed.** Tables dropped children first, then recreated, seeded and given a new `db_id`, with 20 resets against a writer doing 200 transactions: 0 reset errors, 0 writer errors, 0 lost commits, integrity ok, chain ok, on both fresh and reused writer connections. `os._exit` at 6 points inside the transaction, 120 trials: 120/120 left the pre-reset file with the same `db_id`, rows and head, and with triggers intact, firing and a valid chain. A foreign table `x` referencing `contacts`: refused before any DDL, file unchanged. Mode `real`: refused before any DDL, file unchanged.
- **P6, triggers.** Blocked: `INSERT OR REPLACE` into `crm_meta`, a second `crm_meta` row, `INSERT OR REPLACE` over audit id 1, id = max+2, a wrong `prev_hash`, an omitted id, `UPDATE` of mode or `db_id`, `DELETE` from `crm_meta`, and `UPDATE`/`DELETE` on `audit_entries`. Allowed: a valid append and a `schema_version` update. `DROP TABLE crm_meta` is allowed because SQLite has no DDL triggers, which is why `classify` treats such a file as `damaged`. Two processes appending 200 rows each with explicit ids: 400 rows, 0 errors, 0 chain breaks.
- **P7, hash v3.** The fixed vector hashes identically on both Pythons (genesis `a159dd54…`, row `e9b42b44…`). A duplicate-key rewrite now breaks at id 1, where hashing the parsed object was fooled. A stored `\ud800` escape and a stored `NaN` hash as text: valid rows, no crash (the parsed version crashed with `UnicodeEncodeError`). A BLOB actor gives a `type_error` break at id 2, not an exception.

Settled: reset as one drop-and-create transaction is safe under concurrency and crashes. The insert triggers close the `INSERT OR REPLACE` hole. Stored-text hashing is portable and did not crash the verifier on any P7 input. Not prototyped, and covered by R2/R3 tests instead: the `changes_hash` column, the tombstone, continuing past a break, and bytes decoding.

## Claude's objections and resolutions

Round 1 (27 objections, 4 blockers) is folded into this design:

- Blockers:
  1. Final mode check in R1, so reset refuses unless the mode is demo and unknown versions fail closed.
  2. Prefix anchor file.
  3. Hash the stored text, with a tag; a malformed row is a break at that id.
  4. Version bump per DDL change.
- Other fixes: `INSERT OR REPLACE` blocked; `classify` manifest so there is no second owner of mode; `mode` in every response and `AGENT_CRM_EXPECT_MODE`; path holes (case-insensitive APFS, symlinks, relative paths, hardlinks, `status` with `path_ok`); reset drops children first and refuses unknown objects; `db_id`; read-only backups; the anchor file has an owner; chain over a hash of the changes text; backup claims `O_EXCL` and reads its hash from the destination; stronger checks per phase; all 65 mutants ported; plain `init` keeps the mode; precedence spelled out; `error.details`; file modes.
- Answered rather than fixed: a loop-level check that `backup` uses the SQLite backup API rather than a file copy can't be made reliable, because a copy only diverges when it overlaps a commit. A repeated in-process concurrency unit test covers it instead, and the loop lists it under Does not guarantee.

Round 2 (24 of 27 resolved, 3 partly, 13 new findings: 1 blocker, 6 major, 6 minor or nit). All are fixed in this text:
- **N1 (blocker):** the stored `changes_hash` column and the tombstone make redaction actually work.
- **N2:** the "v1 code can't reset" test moved to R2. v2's lack of protection against v1 code is stated.
- **N3:** full anchor-file semantics.
- **N4:** the verifier continues past breaks, and the trigger claim is narrowed.
- **N5:** `EXPECT_MODE` on create, invalid values, the `status` exemption, and harness scrubbing.
- **N6:** bytes decoding and type CHECKs.
- **N7:** stronger R2/R3 checks.
- **N8:** an absolute perf budget.
- **N9:** restore recipe and the lineage meaning of `db_id`.
- **N10:** gaps in the permission table, and `status.kind`.
- **N11:** `outside_repo` split out.
- **N12:** R4 file-mode and case steps.
- **N13:** wording fixes.

Round 3 (14 of 16 resolved; 2 majors, 3 minors, nits). All are fixed in this text:
- **F1:** anchors are appended whenever the existing anchors hold, so B carries forward.
- **F2:** R4 depends on R2.
- **F3:** `absent` is decided by `os.stat`.
- **F4:** `status` overrides the table.
- **F5:** tamper steps recreate the triggers.
- **F6:** the redacted count is in the anchor, and listed under Does not guarantee.
- **F7:** stale sentences fixed.

Round 4 (R1 review, 2 design majors, 4 minors, 1 nit). All are fixed in this text and the plan:
- **D1:** `verify-audit` adds `bad_count` (uncapped), plus `known_bad` and `new_bad_ids` (capped 100) when anchored. Any bad id greater than `N` of the last anchor line (non-empty `new_bad_ids`) returns `new_break` and appends nothing (condition sharpened in Round 6), so a new break is never absorbed into B. Plan R3 splits `audit.verify_anchor_known_bad` into `new_break` and `prefix` steps and adds a "new break appended" mutant.
- **D2:** after a legitimate redaction, start a new anchor file and keep the old one; earlier lines fail their R check by design. Listed under Does not guarantee.
- **D3:** a trigger dropped and not recreated makes the file `damaged`; every command except `status` returns `db_error` (including `verify-audit`), and real-DB recovery is restoring from backup (R5). Listed under Does not guarantee.
- **D4:** `init --mode real` refuses an existing zero-byte file with a hint to remove it; demo `init` on a zero-byte file stays unchanged. Plan R4 adds `real.zero_byte_refused`.
- **D5:** `status` sets `mode`, `schema_version`, `db_id`, `head_hash` to null outside `current`/`older`/`newer` (`head_hash`: `current` only, narrowed in Round 5), gives counts only for `current` and `legacy_v1`, and sets `expect_mode_ok` to null when `mode` is null. Plan R2 notes `head_hash` in `status` and `undecodable` in `audit`.
- **D6:** empty-chain anchor line is `db_id:0:<genesis>:0:0`. `db_id` is 32 lowercase hex chars (`uuid4().hex`); any other value is `damaged`, so lines split unambiguously on `:`.
- **D7:** the anchor-path `outside_repo` rule for real DBs moves from R3 to R4, where `outside_repo` is introduced.

Round 5 (R1 review 2, 1 design major, 4 minors, nits). All are fixed in this text, the plan, tests, and docs: per-line anchor checks (`anchor_malformed`, foreign `db_id`, `anchor_beyond_tail`, `anchor_mismatch`) run before `new_break`, and `new_bad_ids` is bad ids greater than `N` of the last anchor line; after investigating a `new_break`, start a new anchor file (`--anchor-new`) and keep the old one (which is also how a known bad row gets `B > 0`); `status` reports `head_hash` for `current` only (`null` otherwise); `test_hot_journal_recovery_on_all_commands` adds `status` and `SKILL.md` notes the `mode=ro`-first open is not tested; `status` docs state it never creates a database file while opening a WAL database may create SQLite `-wal`/`-shm` sidecars, and the `mode=rw` retry rolls back a hot journal; plan R4 depends on R3 and `features/README.md` narrows the `status` wording.

Round 6 (R1 review 3, 3 minors/nits). Fixed: `new_break` fires on any bad id greater than N of the last anchor line (non-empty `new_bad_ids`), not on `bad_count > known_bad`, so repairing an old bad row cannot absorb a new break; WAL sidecars come from opening a WAL database (either open), not from the `mode=rw` retry; the D5 summary notes `head_hash` is `current` only.

## Does not guarantee (this stage)

- Detecting a full chain rewrite or a truncated tail without an anchor recorded outside the DB.
- Integrity of `contacts`, `notes`, `followups` or `crm_meta` rows. The chain covers audit entries only.
- Identity. `actor` stays self-declared.
- Prevention. Anyone who can write the file can drop triggers. This is detected (with an anchor), not prevented.
- Running `verify-audit` on a file whose trigger was dropped and not recreated: `classify` marks it `damaged`, so every command except `status` returns `db_error` (recovery for a real DB is restoring from backup in R5).
- Isolation between clones. "Inside the repo" means inside the checkout that runs `crm`, so another clone or worktree counts as outside.
- Showing every attested entry: `verify-audit` checks all entries, but `audit` shows at most 500 with no pagination.
- Anchor-file integrity: the same user who can rewrite the DB can truncate the anchor file.
- Detecting a tombstone added after the last anchor. Anyone who drops the update trigger can tombstone a payload. Before the next anchor it shows only as a higher `redacted` count. After an anchor it breaks the `R` check.
- Distinguishing a legitimate redaction from a tamper tombstone: anchors cannot tell them apart, so a legitimate redaction requires starting a new anchor file and keeping the old one.
- Advancing an existing anchor file after a `new_break`: a `new_break` freezes that anchor file by design so the break is never absorbed into `B`; after investigating a `new_break`, start a new anchor file (`--anchor-new`) and keep the old one (this is also how a known bad row gets `B > 0`).
- B is a count of bad entries within the first N entries, not the set; tampering a known-bad row, or moving a break while keeping the count, is not detected by the prefix check.
- Case-variant path checks on case-sensitive volumes, where that step is recorded as skipped, and macOS `/.vol` volfs path checks where `/.vol` is unavailable (recorded as skipped).
- Defending the real-mode path check against a concurrent same-user process swapping path components during the check-to-open window (TOCTOU): post-open re-checks (`O_RDONLY` `fstat` vs `os.stat(path)` dev/ino, `st_nlink <= 1`, and `outside_repo(path)`) narrow the window, but a concurrent same-user process can still win; the guard targets mistakes, not an adversary with write access (who can edit the file anyway).
- Encryption at rest.
