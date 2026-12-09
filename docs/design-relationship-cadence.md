# Design: relationship cadence

Status: phase 1 (schema v4, tiers) and phase 2 (`cadence due`, `note list`) implemented.

## Goal

Let an agent run a daily "who should Oliver reach out to, and why" loop. Each contact can sit in a tier, each tier has a contact cadence in days, and every tier change is audited. Finding intro ideas across notes is the agent's job, not the CLI's.

## Source

Sean Johnson, [How to be a better networker](https://www.sean-johnson.com/article/how-to-be-a-better-networker): the 5/25/150 method. The 5 most important people are contacted several times a week, the next 25 weekly, the next 150 monthly. The numbers are not hard-coded here; tiers are configurable, and the demo seeds three of them.

## Shape

Chosen: tiers and assignments live in the database, and notes stay the record of interactions. One file holds cadence, assignments, and their audit trail, so a backup carries all of it.

Rejected: cadence in a config file, the tier as a free-form tag, and a new `interactions` table. A config file would give cadence two owners and its edits would skip the audit chain. A tag has no referential check, so a typo creates a tier without a cadence. An `interactions` table would duplicate `notes`.

## Data model (schema v4)

- `tiers(id, name, cadence_days)`: `name` unique, 1 to 40 characters from `a-z`, `0-9`, `-`; `cadence_days` an integer from 1 to 366. Both CHECKs test `typeof`, so a real or text value cannot slip past a range check.
- `contacts.tier_id INTEGER REFERENCES tiers(id)`, nullable. `NULL` means not in the cadence.
- No rank column: tiers order by `cadence_days`, then `name`. No rename and no delete. Reads use a `LEFT JOIN`, so a dangling `tier_id` from a direct SQLite edit shows as `tier: null`.
- Demo seed: `key` 3 days, `weekly` 7, `monthly` 30. Mina Patel is `key`, Jonas Lindholm `weekly`, Bramble Logistics `monthly`, Northwind Foundry has no tier.

## Commands

Phase 1 (shipped):

- `tier list`: tiers with a `contacts` count, ordered by `cadence_days`, then `name`.
- `tier add --name --cadence-days`: create; an existing name is `invalid_args` with `details.reason: "tier_exists"`.
- `tier set --name --cadence-days`: update only; a missing name is `not_found`, so a typo never creates a tier.
- `contact tier <id> (--tier <name> | --clear)`: assign or remove a contact's tier.
- `contact add`, `contact list`, and `contact show` return `tier` (name or `null`).
- `tier set` and `contact tier` with no effective change return `changed: false`, `audit_id: null`, and write no audit entry.

Phase 2 (shipped, no schema change):

- `cadence due [--as-of] [--tier] [--limit]`: tiered contacts whose cadence has run out, each with `tier`, `last_interaction_at`, `last_note` (the interaction note or `null`), `due_at`, `overdue_days`, and `open_followups`; `data` is `{as_of, due, truncated}`. An unknown `--tier` is `not_found`; `--limit` defaults to 20.
- `note list [--since] [--before-id] [--limit]`: notes across contacts with `contact_name`, ordered by `id` descending (`id` is insertion order and the paging cursor, so pages never repeat or skip notes when `created_at` values are out of order), for the agent's intro scan. `--since` is inclusive (a date means `00:00:00Z`); `--before-id` keeps lower ids, so the last returned id pages back while `truncated` is `true`.
- Both are reads: no actor, no audit entry. The README section "Daily outreach loop (relationship cadence)" shows a real demo run.

## Overdue rule (phase 2, shipped)

- Only contacts with a tier are listed.
- Last interaction is the newest `call`, `email`, or `meeting` note at or before `as_of`; with none, the contact's `created_at`.
- `due_at` = last interaction + `cadence_days`. Overdue when `due_at <= as_of`. A date-only `--as-of` means `23:59:59Z`.
- `overdue_days` = whole days from `due_at` to `as_of`, `0` or more.
- Order: most overdue first, then shorter cadence, then contact id. Date math runs in Python, not SQLite floats.
- A note after `as_of` is ignored, so a past `--as-of` replays the list as it was. A malformed stored timestamp (only possible by a direct SQLite edit) returns `db_error` naming the table and row id.
- A dangling `tier_id` counts as untiered and is skipped.
- `note add` stamps the logging time, so a conversation reported days later resets the clock from then; there is no backdating flag.

## Audit entries

- `tier.add` (entity `tier`): the new row `{id, name, cadence_days}`.
- `tier.set` (entity `tier`): `{"cadence_days": {"from", "to"}}`.
- `contact.tier` (entity `contact`): `{"tier": {"from", "to"}}` with tier names or `null`.
- `contact.add` changes include `"tier": null`; the `reset` entry and `init`/`reset`/`status` counts include `tiers`.

## Migration

Schema v4 adds the table, the column, and wider `audit_entries` CHECKs on `action` and `entity_type`. A v3 file classifies as `older`: a `demo` file gets the `reset --yes` hint, a `real` file returns `db_error` "needs migration". No real databases exist yet, so an in-place v3 to v4 migration is deferred to the audit-hardening step, which also changes DDL.

## Decisions

- 2026-12-09 (Oliver): key tier every 3 days (cadence_days = 3).
- 2026-12-09 (Oliver): only call, email and meeting notes reset a contact's clock; a plain note-channel note does not.
