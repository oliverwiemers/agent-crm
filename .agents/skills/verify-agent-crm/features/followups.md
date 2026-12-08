# Follow-ups

Follow-ups lets a user schedule due work on a contact, query open items due by a cutoff time, and close a follow-up so it leaves the due list.

## Sub-features

- `followup-add` creates an open follow-up with `YYYY-MM-DD` (stored as `T00:00:00Z`) or full UTC `YYYY-MM-DDTHH:MM:SSZ`.
- `followup-due` lists open follow-ups with `due_at <= as_of`, ordered by `due_at` then `id` ascending, with embedded contact summaries.
- `followup-close` marks an open follow-up closed with a UTC `closed_at` timestamp and records the actor override.
- `followup-close-idempotency-guard` rejects closing an already-closed follow-up with `already_closed`.

## How to get to it (user POV)

- Run `./crm followup add --contact <id> --summary <text> --due <ts> [--actor <name>]` in a terminal.
- Run `./crm followup due [--as-of <ts>]` in a terminal.
- Run `./crm followup close <id> [--actor <name>]` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json` initialized with `./crm init`.
- `AGENT_CRM_ACTOR` is set to `outreach-agent`.
- `CONTACT_ID` is set to a valid contact ID (for example `CONTACT_ID=1` from `demo.json`, or captured via `CONTACT_ID=$(./crm contact add --kind person --name "Ada Lovelace" | python3 -c "import json, sys; print(json.load(sys.stdin)['data']['contact']['id'])")`).

- **Add a date-only follow-up due today.** Pass today's UTC date to `--due` and capture the new ID. Run `OUT=$(./crm followup add --contact "$CONTACT_ID" --summary "Review scope reply" --due "$(date -u +%Y-%m-%d)")` and `FOLLOWUP_ID=$(printf '%s\n' "$OUT" | python3 -c "import json, sys; print(json.load(sys.stdin)['data']['followup']['id'])")`. Exit code is `0`, `command` is `"followup.add"`, `data.followup.status` is `"open"`, `data.followup.closed_at` is `null`, and `data.followup.due_at` ends in `"T00:00:00Z"`.
- **List due follow-ups now.** Query open due items with default current UTC time. Run `./crm followup due`. Exit code is `0`, `command` is `"followup.due"`, `data.followups` includes `$FOLLOWUP_ID` with embedded `contact` (`id`, `kind`, `name`) plus seeded overdue IDs `1` and `2`, and excludes seeded closed ID `4` and future ID `3`.
- **Check date-only `--as-of` cutoff.** Pass a date-only cutoff. Run `./crm followup due --as-of "2025-03-15"`. Exit code is `0`, `data.as_of` is `"2025-03-15T23:59:59Z"`, and `data.followups` includes ID `1` (`2025-03-15T14:00:00Z`) but excludes ID `2` (`2025-04-20T09:00:00Z`).
- **Close the follow-up with actor override.** Override `AGENT_CRM_ACTOR` for one command. Run `./crm followup close "$FOLLOWUP_ID" --actor "triage-agent"`. Exit code is `0`, `command` is `"followup.close"`, `data.followup.status` is `"closed"`, and `data.followup.closed_at` is a non-null UTC timestamp.
- **Confirm removal from due list and persistence.** Run `./crm followup due` and `./crm contact show "$CONTACT_ID"`. `$FOLLOWUP_ID` is absent from `followup due` and appears with `"status": "closed"` and the matching `closed_at` in `contact show`.
- **Reject closing twice.** Run `./crm followup close "$FOLLOWUP_ID" --actor "triage-agent"` again. Exit code is `1`, `ok` is `false`, and `error.code` is `"already_closed"`.
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records every command and read-back. A `followup close` response without a subsequent `followup due` and `contact show` check does not prove persistence.

## Gotchas

- Date-only `--due` normalizes to `00:00:00Z`, whereas date-only `--as-of` normalizes to `23:59:59Z`.
- Lowercase `z`, timezone offsets such as `+00:00`, fractional seconds, and invalid dates such as `2026-02-29` fail with `invalid_args`.
- `demo.json` includes follow-up ID `3` due in `2029-06-15T15:00:00Z`. Compute expected seeded due IDs against `as_of` rather than hardcoding forever.
- `followup due` rejects `--actor` with exit code `2` and `invalid_args`.
