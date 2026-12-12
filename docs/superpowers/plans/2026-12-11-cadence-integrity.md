# Cadence, the daily loop and the integrity pieces: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give acrm a relationship clock (tiers, `cadence due`, a `brief` that starts the day), and add a consistent backup, a trigger fingerprint, a local anchor file and two publishing scripts, plus four small fixes that make the daily loop reliable.

**Architecture:** Everything is a command in the one registry (`src/core/registry.ts`, wired in `src/commands/index.ts`) and runs through the one pipeline (`src/core/pipeline.ts`). Migration `002` adds one table and one column; due-ness is computed in JavaScript from `people`, `tiers` and `activities`, with no new clock table. The integrity pieces reuse what exists: the trigger generator becomes the fingerprint, `audit verify` gains the anchor file, and publishing lives outside the app in two POSIX shell scripts.

**Tech stack:** TypeScript run natively by Node >= 22.18, `node:sqlite` (including its `backup()` function), `node:test`, fast-check, POSIX `sh`, git.

**Spec:** `docs/superpowers/specs/2026-12-11-cadence-integrity-brief.md` (the owner's brief, binding). It extends `docs/superpowers/specs/2026-12-09-agent-crm-design.md` (the design; its sections 2, 3, 9 and 10 bind every task).

## Global Constraints

- Zero runtime dependencies. Node >= 22.18 and git only. No build step. Nothing in `src/`, `bin/` or `scripts/` imports from `node_modules`.
- TypeScript that Node strips: no enums, no parameter properties, no namespaces; relative imports end in `.ts`; `import type` for types.
- New commands are `CommandDef`s added in `src/commands/index.ts`. The CLI and MCP stay one surface with the four tools `acrm_help`, `acrm_run`, `acrm_run_sensitive`, `acrm_send_email`. No new tool.
- Every command prints exactly one JSON object. Every error has a `hint` that names the next command to run.
- The audit model is untouched: every command is logged, including one that changes nothing (writes, failures and refusals in the chain; successful reads in `access_log`). No `INSERT OR REPLACE`, no upsert statements, no cascading foreign keys; every foreign key is `ON DELETE RESTRICT`.
- Email sending keeps one spelling: `acrm email send` and the `acrm_send_email` tool. No dry-run send, no second send command.
- `setup` run twice changes nothing that already exists (I15). Secrets never reach the database, the log, stdout or exports (I14).
- Roles are a claim, not authentication. `docs/security.md` states every new limit in its existing plain style and never claims the software stops a program running as the user.
- A list with a cap is `{items, total, truncated}`. Text is cut with `cutText` (`src/core/validate.ts`), which cuts on code-point boundaries.
- Timestamps are ISO-8601 UTC with milliseconds. Ids are a prefix plus 12 Crockford base32 characters; the new prefix is `tier_`.
- Tests use `node:test`, `makeEnv` (`test/helpers.ts`: temporary `ACRM_HOME` and `HOME`, fake clock starting `2026-01-01T00:00:00.000Z`, seeded ids), and never the network or the real home.
- A document that shows a command is checked by `test/docs.test.ts`; change a command and its documents in the same commit. `README.md` stays under 120 lines.
- A phase is done only when `npm test` and `npm run typecheck` pass with clean output.

## Rulings

The brief leaves these open. Each is decided here; the cost if wrong follows the dash.

- **R1. Day math is in whole UTC calendar days.** `day(t) = floor(Date.parse(t) / 86_400_000)`. `due_day = day(clock) + cadence_days`. A person is due when `due_day <= day(as_of)`. `overdue_days = day(as_of) - due_day`. `due_at` is the start of the due day (`YYYY-MM-DDT00:00:00.000Z`). This matches `brief`'s existing "due today (UTC)" and makes a person appear on the morning of the due day. — If the owner meant exact instants, a person shows up to one day earlier than intended; one function changes.
- **R2. The clock follows the activity's own time (`occurred_at`).** No flag is added. `activity add` already takes `--occurred-at`; without it the time is now, so logging today starts the clock today. — If the clock should ignore `--occurred-at`, one column name changes in one query.
- **R3. `last_activity` is the person's newest activity of any kind at or before `as_of`** (so a note is shown), with `occurred_at` added to the fields the brief lists. `last_interaction_at` is the time of the newest `call`, `email` or `meeting` at or before `as_of`, or null when there is none (the clock is then `created_at`). — If the owner meant the clock activity, one query changes.
- **R4. `open_tasks` is a capped list** `{items, total, truncated}` with at most 10 items of `{id, title, due_at}`, because the design gives every capped list that shape. — A reader expecting a bare array reads `.items`.
- **R5. `brief.cadence` is `{items, total, truncated}` capped at 20**, and its items are exactly `cadence due` (no arguments) `.due`. 20 is `cadence due`'s default, so the two calls agree, and the brief stays small. — A person with more than 20 due sees `truncated: true` and runs `cadence due --limit`.
- **R6. `person add` also takes `tier`; a person row shows `tier` (the name or null) and never `tier_id`; `person list --tier <name>` filters.** The three generated commands share one field list, and an agent sets what it reads. — Slightly more than the brief asks.
- **R7. `setup` inserts the three tiers only in the call that registers the first agent of a database, and only when `tiers` is empty.** That is "a new setup" in a form that keeps I15. — A home created before this version gets none; `doctor` prints the three commands.
- **R8. `activity list` keeps its order (`created_at` descending, then `id` descending), the order every list uses.** Ids here are random, so "newest id first" is implemented as "most recently recorded first"; the order never reads `occurred_at`, so out-of-order activity times cannot skip or repeat a row. `--before-id <act id>` continues after that activity in the same order; `next_cursor` keeps working. — An agent that expected ids to sort by time must use the list order instead.
- **R9. `backup` is a staged command**, because `node:sqlite`'s `backup()` is asynchronous and a staged command's effect runs with no transaction of the pipeline open. It therefore leaves two operations in the chain. The default file is `<home>/backups/backup-<time>.db`. — Two log entries per backup.
- **R10. One path rule for `backup --out` and `export --out`:** absolute; the parent directory exists; not inside the app clone; not directly in the home directory (the directory that holds `crm.db`); the file does not exist. `export` gains the two refusals it lacked. — An export to `<home>/x.jsonl` that worked before is now refused; `<home>/exports/` and `<home>/backups/` still work.
- **R11. The fingerprint covers every trigger in the database**, not only the audit and append-only ones: any trigger acrm would not generate is "extra". While it mismatches, no operation is appended to the chain (so the refusal itself is not logged and the envelope has no `op`), reads still work, and the second stage of a staged command whose effect already ran is still recorded. — A refused write leaves no trace in the log; `doctor` is where it shows.
- **R12. The anchor file's age is its modification time.** A passing `audit verify` whose head is already the last line appends nothing and sets the file's modification time to now, so the age means "time since the log last verified against this file". `doctor` also re-checks every line. — The time is trivially forgeable; `docs/security.md` says it is an alarm against forgetting, not against an attacker.
- **R13. `audit verify --check-file <path>` checks any copy of an anchor file read-only and never writes to it;** the file named by the policy is the only one acrm appends to. `audit head` gains `db_id`: the first 16 hex characters of the hash of the operation at `seq` 1. The scripts need both. — Two small additions to the audit commands.
- **R14. The publishing scripts** print exactly one line and exit 0 (`OK:`), 1 (`ALARM:`), 2 (`ERROR:` for a usage or setup problem) or 3 (`RETRY:`). The published file is `anchors/<db_id>.log`. — None known.
- **R15. `search` keeps its keys `type` and `id`.** It already returns a snippet cut around the first matching word, the kind of record and its id; renaming the keys to `entity_type` and `entity_id` would break every caller for no gain. — If the owner needs those names, the rename is a breaking change later.
- **R16. `batch --dry-run` checks every entry the way a real batch does before it runs anything** (the command exists and is batchable, the role, the arguments, the reason) and runs no handler. It goes through the read path, so nothing can be written. Its answer says that conflicts with existing records only show in the real run. — A dry run can pass and the real batch still be refused at the first conflict (which also writes nothing).

## Rulings made during the build

These are the decisions made while the plan was being built, where neither the brief nor the plan gave the answer.

- **R17. `--as-of` and `--since` also accept the product's own timestamp form with milliseconds** (`YYYY-MM-DDTHH:MM:SS.sssZ`), and this changes Review Focus 1. A time copied from any acrm output was refused with a generic hint; the brief names two forms and this is a superset. Offsets and lower case stay refused. Made during task 2. Cost if wrong: one more accepted spelling.

### Before task 1

- Two rules disagree on purpose: "every command is logged" (a global constraint) and R11 (a write refused for a trigger mismatch is not logged). The brief says such a write "changes nothing" and its fix text says "do not write", and a database whose triggers are wrong cannot be trusted to record anything. Cost if wrong: a refused write leaves no trace in the log; `doctor` shows the state.
- `batch --dry-run` "appends no audit op" (the brief) and "every command is logged" both hold, because a dry run is logged as a read in `access_log`. Cost if wrong: none.

### Task 1

- The brief's raw-INSERT test with `cadence_days` `'7'` is a plan error: SQLite's INTEGER column affinity turns the text `'7'` into 7 before the CHECK runs. The test uses `'7x'` and 7.5, and the command's own validation is what makes the argument strict. Cost if wrong: a raw write of the text `'7'` is stored as the integer 7, which is harmless.
- A non-integer `--cadence-days` flag answers `usage` (exit 2), as every integer flag already does, not `validation`. Cost if wrong: none (same exit code).
- The change outside the brief in `src/core/migrations.ts` is accepted: no backup between migrations 001 and 002 when the database was created by that very call. Without it every new home starts with a useless backup of an empty database. Cost if wrong: not stated.

### Task 3

- The plan's cleanup of `<target>-journal`, `-wal` and `-shm` could remove files this call did not create. `backup` now refuses when any of them exists, and the cleanup removes only what this call created. Cost if wrong: a backup target next to a stale sidecar file is refused until another name is chosen.
- The seven minor problems found in the first check are fixed together with the important ones, because they are in the code that creates and removes files on a person's disk and in the restore instructions. Cost if wrong: a larger fix to read.

### Task 4

- The minor problems found in the first check are fixed together with the main ones: a foreign table made every write fail with `internal` and a hint that named no command (breaking a global constraint), so it is now reported as a trigger problem; tests were added for the refusal from a keyed write, a batch, a staged first stage and setup; the golden hash is also checked on a migrated database; "restore the newest backup" is corrected in the document and in `doctor`'s fix. Cost if wrong: a larger fix to read.

### Task 5

- A line is appended to the anchor file only when the file is empty or the head's `seq` is greater than the last line's `seq`. A last line equal to or ahead of this call's head (another verify ran in between) that verifies appends nothing, because two verifies racing must not write lines out of order, which would mark the file bad for good. Cost if wrong: none known.
- The modification time is set only when the verify passed and every line was good. Otherwise a failing verify would reset the age that `doctor` reports. Cost if wrong: none.
- `doctor` states the age whenever the file's time can be read; a missing file says `never confirmed`, because a missing file has no age. Cost if wrong: the plan's test line is read that way.
- A symlink at the anchor path is judged by where it points, at `policy set` and at every verify. `--check-file` on a missing or unreadable file answers `check_file.ok: false` with a detail and is not a thrown error, because the scripts tell ALARM from ERROR themselves. Cost if wrong: none known.
- A symlink that leads nowhere is refused, and verify opens the judged real path with `O_NOFOLLOW`; following a dangling link by hand is more code for no gain. Cost if wrong: a person who wants the file behind a not-yet-existing link target must create the target first.
- The kind of problem is an internal value that `doctor` branches on; the answers of `audit verify` keep the keys the brief names. Cost if wrong: an agent reads the reason from the `detail` text only.
- Minor problems 5 to 8 of the first check are fixed together with the main ones, because they sit in the same lines. Cost if wrong: a larger fix to read.

### Task 6

- The scripts tell three answers of `audit verify` apart: stdout beginning `{"ok":true,"data":{"ok":true,` passes, one beginning `{"ok":true,"data":{"ok":false,` is ALARM, and anything else (an error envelope, a crash) is ERROR. A wrong agent name must not look like tampering. Cost if wrong: none known.
- An empty remote (no commit yet) is a valid first run, and the branch is the checked-out one even when unborn, because the person has just created the repository. Cost if wrong: none.
- A state tip that is not a commit in the clone stays ALARM, with a line that names both causes (history replaced, or another repository: remove the state file). The script cannot tell them apart, and treating it as a new start would hide a replaced history behind a fresh clone. Cost if wrong: a person who moves repositories sees one alarm and must delete a file.
- Decision 7 is amended: `db_id` may appear in the printed line, because it is the published file's name. Cost if wrong: none.
- `anchors` existing as a non-folder is ERROR (not an anchors repository), and both scripts get an exit-trap guard that prints an ERROR line whenever the script ends without one, so R14's one-line rule holds for failures nobody listed. Cost if wrong: an unexpected failure is reported as ERROR, never ALARM.
- Minor problems 8 to 14 of the first check are fixed together with the main ones (untrue or incomplete sentences, one-line script fixes, one untested push branch). Cost if wrong: a larger fix to read.

### Task 7

- A dry run given `--idempotency-key` ignores the key as every read does and stores nothing, because it is a read. Cost if wrong: none.
- `readOnlyWhen` is asked after the arguments are validated and after the role check, so a dry run needs the batch's own role and still answers on a database whose triggers do not match (reads work, R11). Cost if wrong: none known.
- I20, I21 and I22 become named fast-check properties, and the design's sentence stays: the owner's bar is invariants as property tests, and two of the three already had an unnamed property. Cost if wrong: a few seconds of suite time.
- A dry run still stops at a line that is not JSON, as a real batch does, and that refused command is logged like every refused command; the texts are corrected instead. The audit model (every command logged) is on the owner's leave-alone list, and "append no audit op" is read as binding a dry run that ran. Cost if wrong: an import file with several unparseable lines needs one dry run per such line.
- Minor problems 4 to 7 of the first check are fixed together with the main ones. Cost if wrong: a larger fix to read.

### Final review

- A dry run on a database with mismatched triggers reports the mismatch as an extra error item and `ok: false`, because a dry run exists to predict the real run. Cost if wrong: one trigger comparison per dry run (about 0.4 ms).
- The migration backup is set to mode 0600, because the security page says copies are 0600 and this is the first migration every existing home will run. Cost if wrong: none.
- A backup killed during its copy can leave a partial file that `doctor` lists as the newest backup. This is fixed in the documents only (the answer of `backup` is the proof, and the restore steps' checks catch a bad copy), because writing to a temporary name and renaming would rework file handling that needed ten fixes already, with no second round to catch a slip. Cost if wrong: after a power loss during a backup, `doctor` can name an incomplete file as the newest backup until the next good one.
- On the points left open at the end: `person duplicates` grouping people without email stays (the plan says so); `backup` refusing a copy whose chain fails stays (the brief mandates the read-back) and the page now says to rename the home to keep a damaged database; R15 stays; an anchor file inside the anchors clone gets one warning sentence; per-line hash recomputation stays; Node 22.18 stays untested here and is listed as a known gap. Cost if wrong: not stated.
- Six remaining wording items get one sentence-only pass at the end. Normally one round of fixes is allowed, but these are sentences the owner reads at the worst moment (a restore), each fix is one or two lines, and parking them would ship a known-misleading step. Cost if wrong: a deviation from the one-round rule; those sentence changes were not checked a second time.

### Publishing

- The README and CONTRIBUTING name the real address of the repository, while INSTALL.md keeps `<repo-url>`, because the installing agent fills in the address or folder it was given. Cost if wrong: a fork's README points at the original.
- The anchor path test expects a changed-case home to be refused only where the filesystem ignores case. The first CI run on Linux failed because the test expected an upper-cased home path to be refused, which is true only on a case-insensitive filesystem; the product code was correct and the test was made portable. Cost if wrong: not stated.
- The time limit of the end-to-end scenario becomes 300 seconds, a guard against a hang and not a speed promise. A run took 71.8 s on a slow CI runner against a limit of 60 s, 60 s was only 1.4 times the usual 44 s under load, and no document promises a time. Cost if wrong: a slowdown of up to several times no longer fails a test; the diagnostic line still prints the time. The 5 s limit in `test/email.test.ts` stays (0.5 s on the slow runner).

## Review Focus

1. A date that is not real or not in the stated form (`2026-02-30`, `2026-03-01T09:00:00+01:00`, `2026-03-01t09:00:00z`, `2026-03-01T09:00:00.000Z`) given as `--as-of` or `--since`: refused with `validation`, never silently read as another day. (Task 2)
2. A database created by the previous version, with people and activities, opened by this one: it migrates after a backup, `audit verify` passes, `cadence due` answers, and `doctor` names the missing tiers. (Tasks 1 and 2)
3. An anchor file a person or a tool touched: Windows line ends, a blank line, no final newline, a line out of order, a line for a `seq` beyond the head (an old backup was restored): verify fails and appends nothing. (Task 5)
4. A backup target reached through a symlink into the app clone or the home, an unwritable directory, and writers running during the copy: refused or cleaned up, and a finished backup always verifies. (Task 3)
5. The scripts run under `dash`, with spaces in every path, with the remote unreachable, and with the state file gone: one line, the right exit code, nothing pushed on an alarm. (Task 6)

---

### Task 1: Tiers and the person's tier (migration 002)

**Files:**
- Create: `src/core/schema/002_cadence.ts`, `src/commands/tiers.ts`, `src/commands/doctor-checks.ts`, `test/tiers.test.ts`
- Modify: `src/core/migrations.ts`, `src/commands/index.ts`, `src/commands/entities.ts`, `src/commands/people.ts`, `src/commands/search.ts` (person rows in `context`), `src/commands/system.ts` (setup), `src/commands/install.ts` (doctor), `test/property/arbitraries.ts`, `test/property/audit.property.test.ts`, and any existing test the change breaks (`test/db.test.ts`, `test/replay.test.ts`, `test/setup.test.ts`, `test/doctor.test.ts`, `test/every-command.test.ts`, `test/docs.test.ts`)

**Interfaces:**
- Consumes: `Migration`, `MIGRATIONS` (`src/core/migrations.ts`); `EntitySpec`, `FieldSpec`, `insertRow`, `updateRow`, `present`, `requireRow`, the `TABLES` list (`src/commands/entities.ts`); `Check`, `pass`, `fail`, `cmd` (`src/commands/install.ts`).
- Produces:
  - `export const cadence: Migration` (version 2, name `'cadence'`, one `schema` step, no data step).
  - `export function tierByName(db: DatabaseSync, name: string): { id: string; name: string; cadence_days: number }`, throwing `not_found` (`no tier named "<name>"`, hint naming `acrm tier list`). In `src/commands/tiers.ts`.
  - `export const tierCommands: CommandDef[]` (`tier list`, `tier add`, `tier set`).
  - `export function presentPerson(db: DatabaseSync, row: Record<string, unknown>): Record<string, unknown>` in `src/commands/people.ts`: the row as shown, with `tier` (name or null) in place of `tier_id`.
  - `src/commands/doctor-checks.ts` holds the `Check` type and the `pass`, `fail`, `cmd`, `reason` helpers (moved out of `install.ts`, which imports them) and `export function cadenceCheck(rt: Runtime, raw: DatabaseSync): Check`. Tasks 3, 4 and 5 add their checks to this file.

**The schema step, exactly:**

```sql
CREATE TABLE tiers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 40 AND name NOT GLOB '*[^a-z0-9-]*'),
  cadence_days INTEGER NOT NULL CHECK (typeof(cadence_days) = 'integer' AND cadence_days BETWEEN 1 AND 366),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE people ADD COLUMN tier_id TEXT REFERENCES tiers(id) ON DELETE RESTRICT;
CREATE INDEX people_tier ON people(tier_id);
```

**Behavior to build:**
- `tier list` (read, reader): `{items: [{id, name, cadence_days, people, created_at, updated_at}]}`, `people` being the number of people in the tier, ordered by `cadence_days`, then `name`.
- `tier add` (write, writer): args `name` (`type: 'string'`, `pattern: '^[a-z0-9-]{1,40}$'`) and `cadence_days` (`type: 'integer'`, `minimum: 1`, `maximum: 366`), both required. An existing name throws `conflict` with `details: {reason: 'tier_exists', id}` and a hint naming `acrm tier set --name <name> --cadence-days <days>`. Returns the stored row.
- `tier set` (write, writer): same args. A missing name throws `not_found` (hint names `acrm tier list` and `acrm tier add`) and writes no row. Returns the stored row.
- No rename and no delete command. Add `{table: 'tiers', prefix: 'tier', group: 'tier'}` to `TABLES`.
- Person: `person add`, `person update` and `person upsert` take `tier` (`type: ['string', 'null']`, a tier name; null clears). `person list` takes `--tier <name>`. An unknown name is `not_found` (the `tierByName` error) and nothing is written. Every person row returned by `person add|get|list|update|upsert` and by `context` (its `record`, its `people` list, a linked person) has `tier` and no `tier_id`. How: the smallest addition to `entities.ts`' spec style that lets one field be given by another table's unique name and stored as that row's id, and one place that turns a stored row into the shown row.
- `setup` (R7): in the call that inserts the first non-system agent, when `tiers` is empty, insert `key`/3, `weekly`/7, `monthly`/30 with `insertRow` in the same operation. The result gains `cadence_tiers: string[]` (the names this call created, else `[]`).
- `doctor` gains the check `cadence` (level `warn`). With at least one tier: ok, detail `<n> tiers (<name> every <d> days, ...); <m> people on the cadence`. With none, or on a database that has no `tiers` table yet: not ok, detail starting `no cadence tiers`, fix being the three lines `<launcher> tier add --name key --cadence-days 3 --as <your-name>`, `... weekly ... 7 ...`, `... monthly ... 30 ...` joined with `; `. `doctor.ok` stays true (the level is `warn`).
- Tests that carry a synthetic migration numbered 2 on top of the real list move to 3.

- [ ] **Step 1: Write the failing tests** in `test/tiers.test.ts`:
  - `migration 002: a database made by version 1 gains tiers and people.tier_id, after a backup, and its log still verifies`: build a home with `migrations: [initial]`, add a person through `execute`, reopen with the default list. Assert `PRAGMA user_version` is 2, one file `crm-v1-*.db` in `backups/`, `tiers` is empty, the person's `tier` is null, `audit verify` has `ok: true`, and `audit revert` of the person's `person add` is refused with `schema_changed`.
  - `tier add creates, refuses an existing name with tier_exists and never updates; tier set updates and refuses a missing name`: after `tier add {name:'vip', cadence_days:14}`, a second `tier add {name:'vip', cadence_days:30}` fails with `code: 'conflict'`, `details.reason: 'tier_exists'`, and `tier list` still shows 14; `tier set {name:'vip', cadence_days:30}` returns 30; `tier set {name:'nope', cadence_days:5}` fails with `not_found` and the row count is unchanged.
  - `tier names and cadence_days are strict`: names `' key'`, `'Key'`, `'a_b'`, `''`, 41 characters; `cadence_days` 0, 367, 1.5, the JSON string `"7"`; and `--cadence-days 7x` through `env.cli`: each is `validation` (exit 2 on the CLI) and adds no row. A raw `INSERT INTO tiers` of `cadence_days` `'7'` inside an operation fails on the CHECK.
  - `tier list orders by cadence_days then name and counts people`.
  - `person tier: set by name, cleared with null, unknown name is not_found, shown as tier and never tier_id`: covers `person add`, `update` (`{id, tier: null}`), `upsert` (create, update, clear), `person list --tier`, `person get`, and `context` for the person and for their company.
  - `reverting tier add removes an unused tier and is refused, changing nothing, while a person holds it`: the refusal's code is `conflict`; `tiers` and `people` are unchanged; `audit verify` is ok.
  - `setup seeds key/3, weekly/7, monthly/30 once; a second setup changes nothing; a version-1 home gets none`: the second setup's operation has `change_count` 0 and returns `cadence_tiers: []`.
  - `doctor: cadence is ok after a fresh setup and names the three tier add commands when there are no tiers`.
  - `a write to tiers or people.tier_id outside the pipeline fails` (I5, a raw second connection).
  - `export includes the tiers table`.
- [ ] **Step 2: Run them and see them fail** — `node --disable-warning=ExperimentalWarning --test test/tiers.test.ts`; expected: failures naming the missing `tier` commands.
- [ ] **Step 3: Implement** the migration, the commands, the person field, the setup seeding and the doctor check as specified above.
- [ ] **Step 4: Extend the property suite.** In `test/property/arbitraries.ts` add a `tiers: string[]` list to `Model` and actions for `tier add` (fresh and existing names), `tier set` (existing and missing names) and `person update` with `tier` set to a known name, an unknown name and null. The existing properties for I1, I2, I3, I5 and I10 in `test/property/audit.property.test.ts` must run over these actions and cover the `tiers` table; add `tiers` wherever those tests list tables by hand. Add a direct-write case for `tiers` and for `people.tier_id` to the I5 property.
- [ ] **Step 5: Run everything** — `npm test` and `npm run typecheck`; expected: all pass, output clean.
- [ ] **Step 6: Commit** — `feat: tiers and a person's tier (migration 002); setup seeds three tiers on a new home; doctor names missing tiers`.

### Task 2: `cadence due`, `brief.cadence`, the activity scan, and the daily loop in the skill

**Files:**
- Create: `src/commands/cadence.ts`, `test/cadence.test.ts`, `test/activity-scan.test.ts`
- Modify: `src/core/clock.ts`, `src/commands/search.ts` (brief), `src/commands/activities.ts`, `src/commands/entities.ts` (only what the list needs), `src/commands/index.ts`, `skill/SKILL.md`, `INSTALL.md`, `README.md`, `test/search.test.ts`, `test/docs.test.ts`, `test/property/audit.property.test.ts` or a new `test/property/cadence.property.test.ts`

**Interfaces:**
- Consumes: `tierByName`, `presentPerson` (Task 1); `DAY_MS`; `cutText`; `Capped`-style lists in `search.ts`.
- Produces:
  - In `src/core/clock.ts`: `export function utcPoint(text: string, edge: 'start' | 'end'): string | null`. It accepts exactly `YYYY-MM-DD` (start: `T00:00:00.000Z`; end: `T23:59:59.000Z`) or `YYYY-MM-DDTHH:MM:SSZ`, returns the ISO time with milliseconds, and returns null for any other form or a date that does not exist. `export const dayIndex = (iso: string): number => Math.floor(Date.parse(iso) / DAY_MS)`.
  - In `src/commands/cadence.ts`: `export function cadenceDue(ctx: HandlerCtx, opts: { asOf: string; tierId?: string; limit: number }): { due: Row[]; total: number; truncated: boolean }` and `export const cadenceCommands: CommandDef[]` (`cadence due`).

**Behavior to build:**
- `cadence due` (read, reader). Args: `as_of` (string, at most 20 characters; `utcPoint(as_of, 'end')`, null is `validation` with the hint `give --as-of as a UTC date such as 2026-03-01 or a time such as 2026-03-01T09:00:00Z`), `tier` (a tier name; unknown is `not_found`), `limit` (integer 1 to 500, default 20). Without `as_of` it is `ctx.now`.
- Result: `{as_of, due, total, truncated}`; `as_of` is the ISO time used.
- Who is due and the numbers: the brief's "Who is due" section with rulings R1, R2 and R3. Only people with a tier. Activities count only when `person_id` is the person and `occurred_at <= as_of`.
- Each item: `{person: {id, name, email, company_id}, tier: {id, name, cadence_days}, last_interaction_at, last_activity: {id, kind, occurred_at, body, body_truncated} | null, due_at, overdue_days, open_tasks: {items: [{id, title, due_at}], total, truncated}}`. `body` is `cutText(body, 500)`. `open_tasks` holds the person's tasks with status `open`, at most 10, ordered `due_at IS NULL, due_at, created_at, id`.
- Order: `overdue_days` descending, then `cadence_days` ascending, then person id ascending.
- `brief` gains `cadence: {items, total, truncated}` = `cadenceDue(ctx, {asOf: ctx.now, limit: 20})` with `due` renamed `items`. `brief` takes no new argument; its summary names the new list.
- `activity list` (R8): each item gains `person_name` (the linked person's name, or null). New args: `since` (`utcPoint(since, 'start')`; keeps activities with `occurred_at >= since`, inclusive; null is `validation`) and `before_id` (an activity id: only activities after it in the list order; an id that does not exist is `not_found` with a hint to start again without it; given together with `cursor` it is `validation`). Order, `limit` and `next_cursor` are unchanged. The summary says it lists activities across everyone unless a filter is given.
- `skill/SKILL.md`, section "Start of any CRM work", becomes the daily loop, in the file's existing voice:
  1. Run `brief`. From `cadence.items` write the person one list: person, tier, days overdue, last activity, open tasks, and a next step you suggest. Contact nobody.
  2. When `cadence.truncated` is true, `cadence due --limit <n>` shows the rest; `activity list --limit <n>` (then `--before-id <the last id>`) reads what was said across everyone, to find people worth introducing.
  3. After the person has really talked to someone, log it: `activity add --kind call|email|meeting --person-id per_<id> --body "..."`. That restarts the person's clock. A private remark is `--kind note` and does not.
  4. `tier list` shows the tiers; `person update per_<id> --tier <name>` puts a person on one.
  The rule that the agent never adds `email send` to an allowlist stays word for word.
- `INSTALL.md` and `README.md`: where they describe `brief` or list what the CRM does, add the cadence list in one sentence each.

- [ ] **Step 1: Write the pinned fixture test** in `test/cadence.test.ts`:

```ts
// Three tiers come from setup: key/3, weekly/7, monthly/30. Every time below is set on the fake clock, so occurred_at and created_at agree.
async function fixture(env: TestEnv) {
  const at = (iso: string) => env.clock.set(iso);
  at('2026-01-01T09:00:00.000Z');
  const ada = await env.ok('person add', { name: 'Ada', email: 'ada@example.com', tier: 'key' });
  const ben = await env.ok('person add', { name: 'Ben', email: 'ben@example.com', tier: 'weekly' });
  const cy = await env.ok('person add', { name: 'Cy', tier: 'monthly' });
  const dee = await env.ok('person add', { name: 'Dee', tier: 'weekly' });
  at('2026-01-06T15:00:00.000Z');
  const meeting = await env.ok('activity add', { kind: 'meeting', body: 'Roadmap review', person_id: ben.id });
  at('2026-01-10T10:00:00.000Z');
  const call = await env.ok('activity add', { kind: 'call', body: 'Intro call', person_id: ada.id });
  at('2026-01-12T09:00:00.000Z');
  const task = await env.ok('task add', { title: 'Send Ben the quote', person_id: ben.id, due_at: '2026-01-15T09:00:00Z' });
  at('2026-01-20T08:00:00.000Z');
  const note = await env.ok('activity add', { kind: 'note', body: 'Back from leave on the 25th', person_id: ben.id });
  return { ada, ben, cy, dee, meeting, call, task, note };
}
const names = (r: { due: { person: { name: string }; overdue_days: number }[] }) => r.due.map((d) => `${d.person.name}:${d.overdue_days}`);
```

  Assertions, one `test` each over a fresh `fixture`:
  - `due order: most overdue, then the shorter cadence`: `cadence due {as_of: '2026-01-21'}` gives `as_of: '2026-01-21T23:59:59.000Z'`, `names` `['Dee:13', 'Ada:8', 'Ben:8']`, `total: 3`, `truncated: false`; with `as_of: '2026-01-31'`: `['Dee:23', 'Ada:18', 'Ben:18', 'Cy:0']`.
  - `the item carries the person, the tier, the clock, the last activity and the open tasks`: at `2026-01-21`, Ben's item has `tier.name: 'weekly'`, `tier.cadence_days: 7`, `last_interaction_at: '2026-01-06T15:00:00.000Z'`, `due_at: '2026-01-13T00:00:00.000Z'`, `last_activity.id` the note's id with `kind: 'note'` and `body_truncated: false`, and `open_tasks` `{items: [{id: task.id, title: 'Send Ben the quote', due_at: '2026-01-15T09:00:00.000Z'}], total: 1, truncated: false}`; Dee's has `last_interaction_at: null`, `last_activity: null`, `due_at: '2026-01-08T00:00:00.000Z'`.
  - `a note does not move the clock`: Ben is due at `2026-01-21` although his note is from the 20th.
  - `a later email activity moves the clock`: set the clock to `2026-01-20T12:00:00.000Z`, add `{kind: 'email', body: 'Sent the deck', person_id: dee.id}`; at `2026-01-21` `names` is `['Ada:8', 'Ben:8']`.
  - `a past as-of ignores later activities`: after that email, `as_of: '2026-01-19'` gives `['Dee:11', 'Ada:6', 'Ben:6']`, and `as_of: '2026-01-09'` gives `['Ada:5', 'Dee:1']`.
  - `brief.cadence is cadence due for now`: set the clock to `2026-01-21T12:00:00.000Z`; `(await env.ok('brief')).cadence` deep-equals `{items: due.due, total: due.total, truncated: due.truncated}` where `due` is `cadence due` with no arguments.
- [ ] **Step 2: Write the remaining failing tests:**
  - `test/cadence.test.ts`: `--tier` filters and an unknown tier is `not_found`; `--limit 1` gives one item, `total: 3`, `truncated: true`; a person with no tier is never listed; a tie on overdue days and cadence orders by person id; an explicit `--occurred-at` in the past moves the clock to that time and one after `as_of` is ignored (R2); a body of 600 characters comes back as 500 with `body_truncated: true`, and a body of 300 emoji is cut on a code-point boundary; 12 open tasks give 10 items, `total: 12`, `truncated: true`; `email record` for a person moves that person's clock; the Review Focus 1 forms for `--as-of` are each `validation`; `cadence due` on a database migrated from version 1 (people with activities, no tiers) returns `{due: [], total: 0, truncated: false}`.
  - `test/activity-scan.test.ts`: `activity list` with no filter returns every person's activities with `person_name`; an activity linked only to a company has `person_name: null`; `--since 2026-01-06T15:00:00Z` includes the activity at exactly that time and `--since 2026-01-07` excludes it; paging 7 activities with `--limit 2` and `--before-id` visits each id exactly once when both `occurred_at` and the clock went backwards between inserts (set the fake clock non-monotonically); an unknown `--before-id` is `not_found`; `--before-id` with `--cursor` is `validation`; the Review Focus 1 forms for `--since` are each `validation`.
  - A fast-check property (`cadence due` at a fixed `as_of`): for random people, tiers and activities, the answer is unchanged by adding any activity after `as_of` and by adding a `note` at any time; every item has `overdue_days >= 0`; the order is the stated order; `total` equals the number of people with a tier whose clock has run out when recomputed by a second, straightforward implementation inside the test.
- [ ] **Step 3: Run them and see them fail** — `node --disable-warning=ExperimentalWarning --test test/cadence.test.ts test/activity-scan.test.ts`.
- [ ] **Step 4: Implement** `utcPoint`, `dayIndex`, `cadenceDue`, `cadence due`, `brief.cadence` and the `activity list` additions.
- [ ] **Step 5: Rewrite the skill section and the two document sentences;** run `node --disable-warning=ExperimentalWarning --test test/docs.test.ts test/install.test.ts` and fix what the documents' tests report.
- [ ] **Step 6: Run everything** — `npm test` and `npm run typecheck`.
- [ ] **Step 7: Commit** — `feat: cadence due and brief.cadence list whose relationship clock has run out; activity list scans across everyone; the skill shows the daily loop`.

### Task 3: `backup`, and one path rule for files acrm writes

**Files:**
- Create: `src/core/outpath.ts`, `src/commands/backup.ts`, `test/backup.test.ts`
- Modify: `src/commands/install.ts` (`export` uses the shared rule; doctor calls the new check), `src/commands/doctor-checks.ts`, `src/commands/index.ts`, `docs/security.md`, `skill/SKILL.md` (one line under "Health and tools"), `test/doctor.test.ts`, `test/install.test.ts` or wherever `export` is tested

**Interfaces:**
- Consumes: `verifyChain` (`src/core/audit.ts`), `auditedTables`, staged commands (`CommandDef.stages`), `rt.paths`.
- Produces:
  - `export function newFileTarget(rt: Runtime, out: string | undefined, fallback: { dir: string; name: string }): string` in `src/core/outpath.ts`. With `out` undefined it creates `fallback.dir` (mode 0700, and sets 0700 on it) and returns `join(dir, name)`. With `out` it applies R10 using real paths (`realpathSync` of the parent, so a symlinked parent is judged by where it leads) and returns `out`. Errors: not absolute, missing parent, inside the app clone, directly in the home directory: `validation`, each with a hint giving a path that works; the file exists: `conflict`.
  - `export const backupCommands: CommandDef[]` (`backup`).
  - `export function backupsCheck(rt: Runtime): Check` in `doctor-checks.ts`.

**Behavior to build:**
- `backup` (staged, admin, not sensitive). Arg `out` (string, 1 to 4096 characters; default `<home>/backups/backup-<time>.db`, the time being `ctx.now` with `:` and `.` replaced by `-`).
  - `begin`: `newFileTarget`; returns `{path}`. A refusal here creates nothing.
  - `effect` (never throws; returns `{kind: 'done', ...}` or `{kind: 'failed', message}`): create the file with flag `wx` and mode 0600; open a second, read-only connection to the database; begin a read transaction and read the head (`seq`, `hash`) so the view is fixed; `await backup(source, path)` from `node:sqlite`; end the transaction and close. Then open the destination read-only and read back `PRAGMA user_version`, the head (`seq`, `hash`) and the row count of every audited table plus `audit_op` and `audit_change`; require `verifyChain(destination).ok` and the destination's head to equal the head read at the start. On any failure remove the file and any `-journal`, `-wal` or `-shm` next to it.
  - `end`: `done` returns `{path, bytes, user_version, head: {seq, hash}, counts}` (summary `{path, seq}`); `failed` returns an `internal` error whose hint names the directory to check and `acrm backup` to run again.
  - If `backup()` cannot run inside the open read transaction on the Node versions in the support range, copy all pages in one step instead and keep every check above; say which in the report.
- `export --out` goes through `newFileTarget`; its default directory handling moves there unchanged.
- `doctor` gains the check `backups` (level `warn`, always ok): detail `newest backup: <file name>, <age> old` for the newest `*.db` file in `backups/` by modification time (age in whole days, or hours under two days), or `no backup yet; make one with <launcher> backup --as <your-name>`.
- `docs/security.md`, new section "Backup and restore", in the page's voice. It must say: what `backup` copies (the database only; sign-in tokens are not in it, so email accounts need connecting again after a restore) and that the file holds every contact and email body, mode 0600; the restore steps: stop the agents, make a new directory, copy the backup there as `crm.db`, point `ACRM_HOME` at that directory, run `doctor` and `audit verify`, then start a new anchor; and that a restored file keeps its history, so an anchor taken before the backup still matches and one taken after it reports a log cut short, which is the truth.

- [ ] **Step 1: Write the failing tests** in `test/backup.test.ts`:
  - `backup round trip`: after some writes, `backup {out}` returns `user_version` equal to the source's and a `head` that a `DatabaseSync` opened on the file reports as its newest `audit_op` (`seq` and `hash`); `audit verify {anchor_seq: head.seq, anchor_hash: head.hash}` on the live database is ok; `counts.people` equals the number of people; the file's mode is 0600.
  - `the default target is <home>/backups/backup-<time>.db in a 0700 directory`.
  - `an existing target is refused with conflict and left byte for byte as it was`.
  - `a target inside the app clone, directly in the home, relative, or in a missing directory is refused with validation and creates nothing`; the same four for `export --out`.
  - `a target whose parent is a symlink into the app clone is refused` (Review Focus 4).
  - `a failed copy removes the partial file`: make the effect fail (for example a target directory without write permission, skipped when running as root) and assert no file is left and the error is `internal` with a hint.
  - `writers running during the backup do not break it`: start the backup and several `person add` calls together with `Promise.all`; the destination passes `verifyChain`.
  - `backup needs the admin role` (a writer is refused with `permission_denied`).
  - `a restored copy works`: copy the backup into a new temporary home as `crm.db`, run `audit verify` there with `ACRM_HOME` pointing at it: ok.
  - `doctor shows the newest backup and its age, and says how to make one when there is none`.
- [ ] **Step 2: Run them and see them fail** — `node --disable-warning=ExperimentalWarning --test test/backup.test.ts`.
- [ ] **Step 3: Implement** `newFileTarget`, `backup`, the `export` change and the doctor check.
- [ ] **Step 4: Write the security section and the skill line;** run the documents' tests.
- [ ] **Step 5: Run everything** — `npm test` and `npm run typecheck`.
- [ ] **Step 6: Commit** — `feat: backup copies the database with SQLite's backup API and reads it back; export and backup share one path rule; doctor shows the newest backup`.

### Task 4: The trigger fingerprint

**Files:**
- Create: `test/fingerprint.test.ts`
- Modify: `src/core/triggers.ts`, `src/core/pipeline.ts`, `src/commands/doctor-checks.ts`, `src/commands/install.ts` (doctor), `docs/security.md`, `test/doctor.test.ts`, `test/property/audit.property.test.ts`

**Interfaces:**
- Produces, in `src/core/triggers.ts`:
  - `export function expectedTriggers(db: DatabaseSync): { name: string; sql: string }[]`: every trigger this version generates for the live schema (audit, search, append-only). `regenerateTriggers` executes exactly this list.
  - `export function triggerProblems(db: DatabaseSync): string[]`: compares every row of `sqlite_master` with `type = 'trigger'` against that list and returns sorted lines `missing: <name>`, `rewritten: <name>`, `extra: <name>`; `[]` when they are the same.
  - `export function triggersCheck(rt: Runtime, raw: DatabaseSync, version: number): Check` in `doctor-checks.ts`.

**Behavior to build (R11):**
- In the pipeline's `inTx`, after `BEGIN IMMEDIATE` and before the work, unless this is the second stage of a staged command (`parentOp !== null`): when `triggerProblems` is not empty, throw `conflict` with the message `the database triggers do not match this version of acrm`, the hint `the database triggers do not match this version of acrm; do not write; restore from backup or upgrade (run \`acrm doctor\` for the list)`, and `details: {reason: 'trigger_mismatch', problems: <the first 20>, count}`. Because the record of a failed operation goes through `inTx` too, nothing is appended and the envelope has no `op`.
- Reads are not checked.
- `doctor` gains the check `triggers` (level `error`). Same: ok, detail `<n> triggers match this version`. Different: not ok, detail giving the count and the first five problems, fix starting with the sentence `the database triggers do not match this version of acrm; do not write; restore from backup or upgrade` followed by where the backups are. When the database's schema version is older than the code's: ok, detail `not compared: the next command migrates the database and regenerates the triggers`.
- `docs/security.md`, new section "The trigger check": what it catches (a trigger dropped, rewritten or added by a tool, a manual repair gone wrong, a database and a program of different versions) and, kept from the current page, what it does not: any connection can turn triggers off or drop and recreate them around a write, and a program running as the user can do that; the check runs before a write, not during it.

- [ ] **Step 1: Write the failing tests** in `test/fingerprint.test.ts`:
  - `a fresh database, one migrated from version 1, and one without FTS5 (ACRM_NO_FTS=1) all have no trigger problems`.
  - `one changed byte in a trigger: doctor fails and a write is refused`: on a raw connection rewrite one audit trigger (drop it and create it again with one character of its body changed). `doctor` has `ok: false`, the `triggers` check is not ok and its fix contains `the database triggers do not match this version of acrm; do not write; restore from backup or upgrade`. `person add` fails with `code: 'conflict'`, `details.reason: 'trigger_mismatch'`, no `op`; the count of `audit_op` rows and of `people` rows is unchanged. `person list` and `audit verify` still answer.
  - `a dropped trigger is reported as missing, an added one as extra, a rewritten append-only guard as rewritten`, each refusing writes.
  - `a refused command of another kind (a validation error, an unknown agent) appends nothing while the triggers mismatch`.
  - `the second stage of a staged command is still recorded when the triggers change during its effect`: a test registry with a staged command whose effect drops a trigger; the result operation exists with `parent_op` set.
  - `regenerating the triggers makes writes work again`.
  - `the generated trigger SQL has not changed without a migration`: the sha256 of `expectedTriggers` on a fresh database, joined with newlines, equals a constant in the test. The comment above it says: a change here means every existing database will refuse writes until a migration regenerates its triggers, so add a migration with a schema step and then update this constant.
- [ ] **Step 2: Run them and see them fail** — `node --disable-warning=ExperimentalWarning --test test/fingerprint.test.ts`.
- [ ] **Step 3: Implement** `expectedTriggers`, `triggerProblems`, the pipeline check and the doctor check.
- [ ] **Step 4: Extend the property suite:** after every random command sequence in the I1 to I3 properties, and after the migration property, `triggerProblems` is `[]`.
- [ ] **Step 5: Write the security section;** run the documents' tests.
- [ ] **Step 6: Run everything** — `npm test` and `npm run typecheck`.
- [ ] **Step 7: Commit** — `feat: doctor and every write compare the database's triggers with the ones this version generates; a mismatch refuses writes`.

### Task 5: The anchor file

**Files:**
- Create: `src/core/anchor-file.ts`, `test/anchor-file.test.ts`
- Modify: `src/commands/policy.ts`, `src/commands/audit.ts`, `src/commands/doctor-checks.ts`, `src/commands/install.ts` (doctor), `docs/security.md`, `skill/SKILL.md` (only if it shows `audit head` output), `test/agents-policy.test.ts`, `test/audit-commands.test.ts`, `test/doctor.test.ts`, `test/docs.test.ts`

**Interfaces:**
- Consumes: `recomputeHashAt`, `verifyChain` (`src/core/audit.ts`); `POLICY_KEYS`, `getPolicy`; `Check` helpers.
- Produces, in `src/core/anchor-file.ts`:
  - `export function anchorPathProblem(rt: Runtime, path: string): string | null`: null when the path is absolute and lies outside the home directory and outside the app clone (judged by the real path of the parent directory when it exists, and by the path as written otherwise); else what is wrong.
  - `export interface AnchorFileReport { path: string; ok: boolean; checkpoints: number; appended: boolean; detail: string }`
  - `export function checkAnchorFile(db: DatabaseSync, path: string): { ok: boolean; checkpoints: number; last: string | null; detail: string }`: reads every line and never writes.
  - `export function syncAnchorFile(db: DatabaseSync, path: string, opts: { passed: boolean; head: { seq: number; hash: string }; now: string }): AnchorFileReport`: `checkAnchorFile`, then, only when `passed` and every line was good, append `<seq>:<hash>\n` (creating the file with mode 0600 when the parent exists) unless that is already the last line, and set the file's modification time to `now` either way.
  - `export function anchorCheck(rt: Runtime, raw: DatabaseSync): Check` in `doctor-checks.ts`.

**Behavior to build (R12, R13):**
- Policy keys: `audit.anchor_path` (`{type: ['string', 'null'], maxLength: 4096}`, default null) and `audit.anchor_max_age_hours` (`{type: 'integer', minimum: 1, maximum: 87600}`, default 168). `policy set audit.anchor_path <path>` refuses with `validation` when `anchorPathProblem` is not null; `policy set audit.anchor_path null` clears it. `policy set` is already admin, sensitive and needs a reason.
- A line is `<seq>:<hash>`: `seq` a positive decimal integer with no leading zero, `hash` 64 lower-case hex characters, ended by `\n`. A file is good when it is empty or when every line has that form, the last line ends with `\n`, `seq` never decreases from one line to the next, and for every line `recomputeHashAt(db, seq).hash` equals the line's hash. Anything else is not ok, and `detail` names the line number and the reason (malformed; out of order; the log ends before this seq; the log has another hash at this seq).
- `audit verify`: when `audit.anchor_path` is set, the result gains `anchor_file` (an `AnchorFileReport`) from `syncAnchorFile`, with `passed` true only when the chain, the replay and any `--anchor-seq`/`--anchor-hash` and `--check-file` checks passed. A path that now breaks the path rule, a missing parent directory, a directory at that path or an unreadable file gives `ok: false` with a `detail` that says what to fix, and writes nothing. New arg `check_file` (an absolute path, 1 to 4096 characters): the result gains `check_file: {path, ok, checkpoints, detail}` from `checkAnchorFile`; that file is never created, appended to or touched. The top-level `ok` is true only when every part present is ok.
- `audit head` gains `db_id`: the first 16 characters of the stored hash of the operation at `seq` 1. Its summary says what it is for.
- `doctor` gains the check `anchor`. Policy unset: ok (level `warn`), detail `no anchor file is set (policy audit.anchor_path)`. Set (level `error`): not ok when the file is missing, cannot be read, has a bad line, or its modification time is more than `audit.anchor_max_age_hours` before now; the detail always states the age (`last confirmed <n> hours ago`) and the number of checkpoints; the fix for a stale or missing file is `<launcher> audit verify --as <your-name>`, and for a bad line is to compare with a backup and not to delete the anchor file.
- `docs/security.md`, new section "The anchor file": what the policy does; that the file must live where the agents are not expected to write, and that acrm cannot enforce that; the line format; that `audit verify` appends to it and `--check-file` only reads; that the age is the file's modification time and can be forged with one command, so it catches forgetting and not an attacker; that a program running as the user can rewrite the database and this file together, which is why a copy somewhere else (the next section, Task 6) matters.

- [ ] **Step 1: Write the failing tests** in `test/anchor-file.test.ts`:
  - `a good verify appends one line`: with the policy set to a file in a temporary directory outside the home, `audit verify` has `ok: true`, `anchor_file.appended: true`, `anchor_file.checkpoints: 1`; the file is `<seq>:<hash>\n` for the current head and its mode is 0600.
  - `a second verify with no new operation does not repeat the last line`: one line still, `appended: false`, and the modification time moved to the fake clock's now.
  - `a new operation adds a second line, and both lines verify`.
  - `a tampered chain appends nothing and returns not ok`: change a stored value of an early operation on a raw connection with the guards dropped and recreated; the file is byte for byte unchanged.
  - `an anchor path inside ACRM_HOME, inside the app clone, relative, or reached through a symlinked parent into the home is refused by policy set with validation`; null clears the policy.
  - Review Focus 3, one case each, all not ok with the file unchanged: `\r\n` line ends; a blank line in the middle; no final newline; a line with a seq lower than the one before; a line for a seq beyond the head; a line whose hash is one character off; a line `007:<hash>`.
  - `a missing parent directory is an error and creates nothing`; `a directory at the anchor path is an error`.
  - `--check-file checks a copy and never writes`: a correct copy gives `check_file.ok: true` and its bytes and modification time are unchanged; a copy with one changed hash gives the whole verify `ok: false`; with the policy also set, nothing is appended to the policy's file in that case.
  - `audit head reports db_id, 16 hex characters, the same before and after more writes`.
  - `doctor: no policy is ok; a missing file, an unreadable file, a bad line and a file older than the limit each fail and state the age; a fresh verify makes it pass`; with `audit.anchor_max_age_hours` set to 1 and the fake clock moved two hours on, the check fails.
  - A fast-check property: with the policy set, after any random command sequence interleaved with `audit verify` calls, every line of the file passes `checkAnchorFile`, the number of lines equals the number of distinct heads at the verify calls, and the final verify is ok.
- [ ] **Step 2: Run them and see them fail** — `node --disable-warning=ExperimentalWarning --test test/anchor-file.test.ts`.
- [ ] **Step 3: Implement** the policy keys, `anchor-file.ts`, the `audit verify` and `audit head` changes and the doctor check.
- [ ] **Step 4: Write the security section;** run the documents' tests.
- [ ] **Step 5: Run everything** — `npm test` and `npm run typecheck`.
- [ ] **Step 6: Commit** — `feat: an optional anchor file that audit verify checks and extends; doctor fails when it is missing, wrong or stale; audit head names the database`.

### Task 6: Publishing the anchor with two scripts

**Files:**
- Create: `scripts/anchor-publish.sh`, `scripts/anchor-verify.sh` (both mode 0755, `#!/bin/sh`), `test/e2e/anchor-scripts.test.ts`
- Modify: `docs/security.md`, `test/docs.test.ts` (only if a documents' test needs to learn about `scripts/`)

**Interfaces:**
- Consumes: `acrm audit head --fields db_id,seq,hash --as <agent>` (its stdout holds `"db_id":"<16 hex>"`, `"seq":<digits>` and `"hash":"<64 hex>"`); `acrm audit verify [--check-file <path>] --as <agent>`, whose stdout begins `{"ok":true,"data":{"ok":true,` exactly when everything verified. A test in this task pins both shapes.
- Produces: the two scripts. Nothing in `src/` calls them, `acrm update` does not, and no scheduler is installed.

**Behavior to build (R14):**
- Both scripts use only `git`, the acrm launcher and POSIX tools (`sed`, `grep`, `cmp`, `head`, `wc`, `mktemp`, `mv`, `rm`, `cat`); no `local`, no arrays, no `[[ ]]`, no `jq`. `set -eu`; every expansion quoted. Inputs: `ACRM_AGENT` (required, the name passed as `--as`), `ACRM_BIN` (the launcher; default `bin/acrm` next to the scripts' parent directory), `ACRM_HOME` (passed on to acrm). They print exactly one line on stdout and exit 0 (`OK: ...`), 1 (`ALARM: ...`), 2 (`ERROR: ...`: wrong usage, not a git checkout, no `origin`, uncommitted changes, `ACRM_AGENT` unset, acrm cannot run) or 3 (`RETRY: ...`). git's own chatter goes nowhere.
- `anchor-publish.sh <dir>`: `<dir>` is a clone of the anchors repository the person created, with a remote `origin` and a checked-out branch.
  1. `git fetch origin`; a failure is `RETRY:`.
  2. Read the state file `<home>/anchor-publish.state` (two lines, `id=<db_id>` and `tip=<commit>`; mode 0600; `<home>` is `ACRM_HOME` or `$HOME/.agent-crm`). Read `db_id`, `seq` and `hash` from `audit head`.
  3. `ALARM:` when the state names another `id` than the database's; when the state's `tip` is not an ancestor of `origin/<branch>`; or when any commit between that tip and `origin/<branch>` is a merge, touches a path other than `anchors/<16 hex>.log`, deletes or renames a file, changes a file in any way other than adding lines at its end, or adds a line that is not `<seq>:<64 hex>`.
  4. Bring the branch to `origin/<branch>` with a fast-forward only. Local commits that are not on the remote are pushed first when the remote has not moved; when it has, `ERROR:` and nothing is changed.
  5. Run `audit verify`, with `--check-file <dir>/anchors/<db_id>.log` when that file exists. Not ok is `ALARM:`.
  6. When the file's last line is already `<seq>:<hash>`: write the state, `OK: nothing new`.
  7. Otherwise append the line, commit only that file, and `git push origin HEAD:<branch>` with no `--force`. A failed push is `RETRY:`; the commit stays for the next run (step 4).
  8. Write the state file through a temporary file and `mv`, under `umask 077`: `id` and the new tip. `OK: published seq <seq>`.
  With no state file (a first run, or the file was lost) step 3 skips the two checks that need the old tip; steps 5 to 8 still run.
- `anchor-verify.sh <url or dir>`: clones into a `mktemp -d` directory (a failure is `RETRY:`), removes it on exit, takes `anchors/<db_id>.log` from the clone (`ALARM:` when there is none), runs `audit verify --check-file` on it, and prints `OK: <n> checkpoints, newest seq <seq>` or `ALARM:`.
- `docs/security.md`, new section "Publishing the anchor", in the page's voice. It gives the two command lines and one example of scheduling the first by hand (the person's own cron or launchd entry; acrm installs none). It must say all of: this catches a bad local rewrite, a restored old backup, and a slipped hand edit. It does not stop someone who can push to that repository, including the user and any agent that can use the user's git credentials. It does not see writes that happened after the last successful publish. Commit times are the publisher's clock. Nothing in the app creates the remote repository. A lost state file starts over without the two history checks. The repository gets one file per database, named by `db_id`.

- [ ] **Step 1: Write the failing tests** in `test/e2e/anchor-scripts.test.ts`. Each builds, under one temporary directory whose name contains a space: an acrm home made with `setup` through the real launcher, a bare repository as the remote (`git init --bare -b main`), and a clone of it. git runs with `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1` and author and committer names and emails from the environment. The scripts run with `spawnSync('sh', [script, ...])`.
  - `the output shapes the scripts parse`: `audit head --fields db_id,seq,hash` and `audit verify` print what the Interfaces block says.
  - `first publish`: `OK: published seq <n>`, exit 0; the remote has `anchors/<db_id>.log` with one line equal to the head; the state file exists with mode 0600.
  - `nothing new`: a second run prints `OK: nothing new` and adds no commit.
  - `a new operation publishes a second line`, and the first line is unchanged.
  - `anchor-verify.sh` against the remote: `OK: 2 checkpoints, newest seq <n>`.
  - `the same under dash`, when `/bin/dash` exists (skipped otherwise): first publish and verify.
  - `rewritten remote history is an alarm`: force the remote's branch to another commit from a second clone; publish prints one `ALARM:` line, exits 1, and pushes nothing.
  - `a commit that edits or removes a published line is an alarm`; `a commit that adds another file is an alarm`; `a merge commit is an alarm`.
  - `a database that no longer matches the published file is an alarm`: replace `crm.db` with a copy taken before the last published operation (a restored old backup); publish and `anchor-verify.sh` both print `ALARM:` and nothing is pushed.
  - `another database is an alarm`: point the scripts at a second, new home that reuses the first home's state file.
  - `an unreachable remote is RETRY, exit 3`, for fetch (the remote's directory moved away) and for `anchor-verify.sh`; after the remote is back, the next run publishes.
  - `a lost state file`: delete it; the next run prints `OK:` and writes it again.
  - `usage and setup problems are ERROR, exit 2`: no argument; a directory that is not a git checkout; `ACRM_AGENT` unset; uncommitted changes in the clone.
  - `every run prints exactly one line on stdout`.
- [ ] **Step 2: Run them and see them fail** — `node --disable-warning=ExperimentalWarning --test test/e2e/anchor-scripts.test.ts`.
- [ ] **Step 3: Write the two scripts.**
- [ ] **Step 4: Write the security section;** run the documents' tests.
- [ ] **Step 5: Run everything** — `npm test` and `npm run typecheck`.
- [ ] **Step 6: Commit** — `feat: two scripts publish the anchor to a git repository and check the database against it`.

### Task 7: Duplicates report, `batch --dry-run`, the search snippet, the first live send, and current documents

**Files:**
- Create: `src/commands/duplicates.ts`, `docs/first-live-send.md`, `test/duplicates.test.ts`
- Modify: `src/core/registry.ts`, `src/core/pipeline.ts`, `src/commands/batch.ts`, `src/cli.ts` (only if the batch flag needs it), `src/commands/index.ts`, `skill/SKILL.md`, `README.md`, `INSTALL.md`, `docs/superpowers/specs/2026-12-09-agent-crm-design.md`, `test/batch.test.ts`, `test/search.test.ts`, `test/docs.test.ts`, `test/e2e/scenario.test.ts`

**Interfaces:**
- Produces:
  - `CommandDef.readOnlyWhen?(args: any): boolean` in `src/core/registry.ts`: when it returns true for the validated arguments, the pipeline runs the handler through the read path (query-only, logged in `access_log`, no operation appended) whatever the command's `kind`.
  - `export const duplicateCommands: CommandDef[]` (`person duplicates`).

**Behavior to build:**
- `person duplicates` (read, reader). Arg `limit` (integer 1 to 500, default 50). Result:
  - `same_name: {items, total, truncated}`: one item per group of two or more people whose normalised name is equal: `{name, count, people: [{id, name, email, company_id}]}` with at most 20 people per group in `created_at, id` order. Normalised means NFKC, lower case, runs of whitespace as one space, trimmed. Groups are ordered by `count` descending, then `name`. People without an email belong to their group (no two people share an email, so every member of a group differs in email or has none).
  - `unlinked_company: {items, total, truncated}`: one item per person with an email and no `company_id` whose email's domain (the text after the last `@`) equals a company's `domain`: `{person: {id, name, email}, company: {id, name, domain}}`, in the person's `created_at, id` order.
  - It reports only. Its summary says how to act: `person update <id> --company-id <id>` links one; merging two people is done by hand with `person update` and `person delete`.
- `batch --dry-run` (R16): `batch` gains `dry_run` (boolean) and `readOnlyWhen: (args) => args.dry_run === true`. In a dry run the handler checks every entry with the same `checkEntry` a real batch uses, collects every failure instead of stopping at the first, runs no entry's handler, and returns `{dry_run: true, ok, entries, errors: [{index, code, message, hint, details?}], note}`; `note` says that only the arguments were checked and that a conflict with an existing record shows in the real run, which writes nothing when it fails. A real batch is unchanged.
- `search` (R15): no change to its keys or cap. Add the test below; change the snippet code only if the test shows the matching word can fall outside the snippet.
- `docs/first-live-send.md`: the owner's checklist for the first real Gmail send and the first real Outlook send, each as numbered steps with the exact command and what to look for: create the app (pointing at `docs/email-gmail.md` or `docs/email-outlook.md`), connect and finish, `doctor --online`, draft to an address the owner controls, ask to send, approve with the code and the person's words, find the message in the provider's Sent folder and in the inbox, and `email resolve` when the result is `unknown`. It opens by saying that the automated tests use fake providers, that no real send has been made by the builders, and that this page is done only when the owner has ticked it with a real message. It lists what is most likely to go wrong the first time (the Gmail API not enabled in the project; Outlook's "Allow public client flows" off; an app left in "Testing").
- Documents made current:
  - `docs/superpowers/specs/2026-12-09-agent-crm-design.md`: section 6 (the `tiers` table, a person's tier, the two new policy keys, "v1 ships one migration" becomes two); section 7 (the anchor file, `--check-file`, `db_id`); section 10, three rows: `I20` `cadence due` at a given `as_of` depends only on people, tiers and the activities at or before `as_of`; a note never moves a clock; `I21` no operation is appended while the database's triggers differ from the ones this version generates, except the result of a staged command whose effect already ran; `I22` every line of the anchor file equals the recomputed hash at its `seq`, and verify never appends after a failed check; section 11 (the new commands, `brief`'s cadence list, `batch --dry-run`); section 12 (`doctor`'s new checks). Sections 2 and 9 change only where a sentence became untrue.
  - `skill/SKILL.md`: `person duplicates` and `batch --dry-run` in one line each where they fit; `backup` under "Health and tools".
  - `README.md` (under 120 lines) and `INSTALL.md`: one sentence each where the list of what acrm does, or the hand-over to the person, is now incomplete.
  - `test/e2e/scenario.test.ts`: one added step, through the CLI and through MCP: set a tier on the scenario's person, read `brief`, find the person in `cadence.items` after the clock moved past the cadence, log a call, and see them gone.

- [ ] **Step 1: Write the failing tests:**
  - `test/duplicates.test.ts`: `people who share a normalised name are grouped` (`'Ada  Lovelace'`, `'ada lovelace'`, `'ＡＤＡ lovelace'` in full-width letters form one group of 3; a fourth person with another name is in no group); `a person whose email domain is a company's domain and who has no company is listed, and one who is linked is not`; `limit caps each list and sets truncated`; `it changes nothing` (the count of `audit_op` rows is unchanged); `a reader may run it`.
  - `test/batch.test.ts`: `a dry run reports every bad entry and writes nothing`: five entries of which the second (an unknown command) and the fifth (a bad argument) are wrong: `ok: false`, `errors` has indexes 1 and 4 with their codes and hints, and the counts of `audit_op`, `people` and `idempotency` rows are unchanged while `access_log` gained a row; `a dry run of a good batch says ok and still writes nothing`; `the same input as a real batch fails as a whole at the first bad entry`; `a dry run refuses a send, a sensitive command and a nested batch entry the same way a real batch does`; `a dry run over MCP gives the same answer as the CLI`; `a reader cannot dry-run` (the role check is the batch's own).
  - `test/search.test.ts`: `a hit in a long activity body returns type, id and a snippet that contains the matched word`: a 5,000-character body with the word near the end.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** `person duplicates`, `readOnlyWhen` and the dry run.
- [ ] **Step 4: Write `docs/first-live-send.md` and bring the documents up to date;** add the scenario step; run `node --disable-warning=ExperimentalWarning --test test/docs.test.ts test/e2e/scenario.test.ts`.
- [ ] **Step 5: Run everything** — `ACRM_PROP_RUNS=300 npm test` and `npm run typecheck`.
- [ ] **Step 6: Commit** — `feat: person duplicates, batch --dry-run and the first-live-send checklist; the design and the skill describe what was added`.
