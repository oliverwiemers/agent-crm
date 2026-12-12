# Brief: cadence, a daily loop, and the integrity pieces from the Python CRM

Date: 2026-12-11. This is the owner's brief, word for word. What it leaves open is ruled on in `docs/superpowers/plans/2026-12-11-cadence-integrity.md` (section "Rulings"). The design it extends is `docs/superpowers/specs/2026-12-09-agent-crm-design.md`.

---

# Implementation brief: cadence, a daily loop, and the integrity pieces from the Python CRM

You are extending the existing acrm app. Read `docs/superpowers/specs/2026-12-09-agent-crm-design.md`, `docs/security.md`, and `skill/SKILL.md` before writing code. Obey sections 2, 3, 9, and 10 of the design spec. New commands go through the existing registry, so the CLI and MCP stay one surface (`acrm_run` / `acrm_run_sensitive` / `acrm_send_email`). Do not add a tool per command.

Ship in the order below. Each phase is done only when `npm test` and `npm run typecheck` pass, and the new behavior has tests at the same level as the surrounding code (including a fast-check property where an invariant is claimed).

## Leave these alone

- The audit model: every command is logged, including one that changes nothing. Do not copy the Python rule that a no-op write skips the audit log.
- Email sending stays one spelling: `acrm email send` and the `acrm_send_email` tool. No dry-run send, no second send command, no inbox scope, no sequences, no bulk campaign.
- `setup` run twice still changes nothing that already exists (invariant I15).
- Secrets stay out of the database, the log, stdout, and exports (I14).
- Roles stay what they are: a claim, not authentication. Document any new limit the same way `docs/security.md` already does. Do not claim the software stops a program running as the user.
- No runtime dependencies, no build step for the user, TypeScript that Node strips (erasable syntax, `.ts` import extensions).

## Phase 1 — Relationship cadence (this is the product change)

The Python repo’s useful idea is a daily list of people whose relationship clock has run out. Promised work stays in `tasks`. The relationship clock is separate. Do not add a follow-ups table. Do not auto-send, auto-draft, or rank people with a model.

### Data

Add migration `002` (forward-only, `PRAGMA user_version`, existing backup-before-migrate rule, triggers regenerated from the live schema after the schema step).

- Table `tiers`: `id`, `name` (unique; 1–40 chars from `a-z`, `0-9`, `-`; not trimmed), `cadence_days` (integer 1–366, type-strict), `created_at`, `updated_at`. No rename command and no delete command. Undo is `audit revert`.
- `people.tier_id` nullable, `REFERENCES tiers(id) ON DELETE RESTRICT`. Null means “not on the cadence”.
- The migration creates the table and the column only. It inserts no rows. On a new `setup`, the system agent may insert three tiers as normal audited writes: `key` / 3, `weekly` / 7, `monthly` / 30. On an existing home, `setup` inserts nothing. `doctor` reports “no cadence tiers” and prints the three `tier add` commands.

### Commands

All reads are `reader`. All writes are `writer`, audited, revertible.

- `tier list` — each tier with `cadence_days` and `people` (count), ordered by `cadence_days`, then `name`.
- `tier add --name --cadence-days` — create. An existing name is `conflict` with `details.reason: "tier_exists"`. A typo must not update.
- `tier set --name --cadence-days` — update only. A missing name is `not_found` and creates nothing.
- Extend `person update` and `person upsert` with optional `tier` (a tier name) and a way to clear it (`tier: null` in JSON). An unknown tier name is `not_found`. `person get`, `person list`, and `context` include `tier` (name or null).
- `cadence due` — optional `--as-of` (UTC `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SSZ`; a date means `23:59:59Z`), optional `--tier`, optional `--limit` (1–500, default 20). Unknown `--tier` is `not_found`.

### Who is due

- Only people with a tier.
- The clock is the newest activity with kind `call`, `email`, or `meeting` whose time is at or before `as-of`. If there is none, the clock is the person’s `created_at`. Kind `note` does not move the clock. If `note` is not a valid activity kind, add it. A sent or recorded email that already creates an `email` activity counts as that activity; do not add a second clock.
- Due when `clock + cadence_days <= as-of`. Do the day math in JavaScript, in UTC, in whole days. `overdue_days` is 0 or more.
- Order: most overdue, then shorter cadence, then person id.
- Each item: `person` (`id`, `name`, `email`, `company_id`), `tier` (`id`, `name`, `cadence_days`), `last_interaction_at`, `last_activity` (`id`, `kind`, `body` cut at 500 characters, `body_truncated`), `due_at`, `overdue_days`, `open_tasks` (that person’s open tasks: `id`, `title`, `due_at`).
- Return `{ as_of, due, total, truncated }` using the same capped-list shape as `brief`.
- An activity after `as-of` is ignored, so a past `--as-of` replays that day.
- There is no backdating flag. Logging a conversation today starts the clock from today.

### `brief` becomes the session start

Add a `cadence` field to `brief`: the same list as `cadence due` for “now”, capped like the other brief lists, with `total` and `truncated`. `brief` takes no new arguments. The skill’s “start of any CRM work” section tells the agent to read `brief`, write the person one list (person, tier, days overdue, last activity, open tasks, a suggested next step), and contact nobody. A real conversation is logged afterwards with `activity add --kind call|email|meeting`. A private remark uses `--kind note`.

### Activity scan

The agent matches people by reading activities. `activity list` with no person filter returns activities across everyone, newest id first, with `person_id` and the person’s name, `--limit`, and `--before-id` as a cursor (lower ids). Pages must not skip or repeat when timestamps are out of order. `--since` filters on the activity time and is inclusive.

### Tests for phase 1

Pin one fixture: three tiers, four people, a call, a meeting, a note, and an open task. Assert the due order, that the note does not move the clock, that a later `email` activity does, that `--as-of` in the past ignores later activities, and that `brief.cadence` matches `cadence due`. Extend the property suite so I1, I2, I3, I5, and I10 still hold for `tiers` and `people.tier_id`.

## Phase 2 — Integrity pieces from the Python repo, fitted to acrm

### Consistent backup

Add `backup`, admin, same path rules as `export`: absolute path, parent must exist, refuse an existing file, refuse a path inside the app clone or the database’s own directory, mode `0600` on the file and `0700` on a directory acrm creates. Copy with SQLite’s online backup API while holding a consistent view. Read `user_version`, `audit head` (`seq`, `hash`), and table counts back from the destination and return them. Remove a partial file on failure. `doctor` reports the newest file in `backups/` and its age. Document restore in `docs/security.md`: copy the backup to a new path, point `ACRM_HOME` at a home that uses that file only by the documented restore steps, run `audit verify`, and start a new anchor. The restored file keeps its history, so the old anchor still describes the old prefix; say that.

### Schema fingerprint

`doctor` and the write path compare the live audit-trigger and append-only-trigger SQL in `sqlite_master` with the SQL this version of acrm would generate. A missing, extra, or rewritten trigger means `doctor` fails with the `chmod`-style fix “the database triggers do not match this version of acrm; do not write; restore from backup or upgrade”. Writes return `conflict` (or the project’s existing damaged-database code, if one exists) and change nothing. Keep the current fact in the security page: a connection can turn triggers off, and this check does not stop that.

### Anchor file

Keep `audit head` and `audit verify --anchor-seq --anchor-hash`.

Add an optional local anchor file, set by the admin with a sensitive policy `audit.anchor_path` (absolute path, outside `ACRM_HOME` and outside the app clone; refuse otherwise). `audit verify` then also:

- Reads every existing line. A line is `seq:hash` for one checkpoint. A malformed line or a hash that does not match the recomputed hash at that `seq` fails verify and appends nothing.
- Appends one new line for the current head only when the chain and the replay both pass and the new line is not already the last line.
- A missing parent directory is an error. acrm does not create a tree outside the home except the single file when the parent exists.
- `doctor`, when the policy is set, fails when the file is missing, unreadable, or older than `audit.anchor_max_age_hours` (default 168). That is the staleness alarm the Python publisher does not have. State the age in the check’s `detail`.

acrm itself does not push anywhere in this phase.

### Tests for phase 2

Backup round-trip: destination `user_version` and head hash match; an existing target is untouched; a path inside the repo is refused. Flip one byte of a trigger in `sqlite_master` and assert `doctor` fails and a write is refused. Anchor: a good verify appends one line; a tampered chain appends nothing and returns not ok; a second verify with no new ops does not duplicate the last line; an anchor path inside `ACRM_HOME` is refused.

## Phase 3 — Publish the anchor, as a script, not as a CRM command

Add `scripts/anchor-publish.sh` and `scripts/anchor-verify.sh`, using only `git`, `acrm`, and POSIX tools. Do not install a scheduler and do not call these from `acrm update`.

Publish, given an anchors git repo the person already created:

- Fetch. Remember the tip seen last time in a state file under `ACRM_HOME` with mode `0600`.
- Refuse (non-zero, one `ALARM:` line) if the previous tip is no longer an ancestor, if any new commit does anything other than append lines to `anchors/<head-hash-prefix or a stable db id>.log`, or if `audit verify` fails.
- On success, commit the new anchor lines and push with no `--force`. A network failure is `RETRY:`, not an alarm.
- `anchor-verify.sh` clones fresh and runs `audit verify` read-only against the published file.

`docs/security.md` must say, in the same plain style as the rest of that page: this catches a bad local rewrite, a restored old backup, and a slipped hand edit. It does not stop someone who can push to that repo, including the user and any agent that can use the user’s git credentials. It does not see writes that happened after the last successful publish. Commit times are the publisher’s clock. Nothing in the app creates the remote repo.

## Phase 4 — Small product fixes that make the daily loop reliable

- `search` returns a short snippet (the matching text, cut) plus `entity_type` and `entity_id`, so the agent does not re-read every row. Keep the existing result cap.
- `person duplicates`: reader command. Report groups that share a normalised name and differ in email, and people whose email domain equals a company domain but whose `company_id` is null. Report only. Do not merge in this phase.
- `batch --dry-run`: validate every entry and return the errors. Write nothing and append no audit op. A real `batch` stays all-or-nothing.
- `docs/first-live-send.md`: the owner’s checklist for the first real Gmail and Outlook send (create the app, connect, draft, approve, confirm the Sent folder, `email resolve` if the result is `unknown`). State that automated tests use fake providers. Do not mark this done by simulating success.

## Out of scope

A UI. Inbox sync, replies, attachments, templates, sequences. Sync between machines. npm publish. A shared OAuth app. SMTP. An AI call inside acrm. A demo-versus-real database mode. Porting the Python CLI’s command names, JSON envelope, or single-file layout. Authenticating `--as`. Detecting a person who holds the machine’s git credentials and rewrites both the database and the anchors repo.

## Done means

- Phases 1–3 are in, with the tests named above.
- `skill/SKILL.md` shows the daily loop: `brief`, then `cadence due` or `activity list` when `truncated` is true, then `activity add` after a real conversation. It still says the agent contacts nobody and never allowlists `email send`.
- `docs/security.md` describes the anchor file, the publisher’s limits, backup restore, and the trigger fingerprint in the same honest tone as the current page.
- `doctor` is green on a fresh `setup`, names missing tiers on an old database, and names a stale anchor when one is configured.
