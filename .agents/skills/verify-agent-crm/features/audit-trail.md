# Audit trail

Audit trail records one hash-chained, append-only attribution entry for every successful write command and lets a user inspect recent mutations newest first or filtered by exact actor name.

## Sub-features

- `audit-empty-on-init` confirms `./crm init` creates zero audit entries.
- `audit-write-attribution` records actor, action, entity type, entity ID, change payload, UTC timestamp, and `undecodable: false` for every clean write command.
- `audit-actor-override` confirms `--actor` overrides `AGENT_CRM_ACTOR` for a single write command.
- `audit-filter-and-limit` filters by exact `--by <actor>` match and caps output with `--limit <1..500>`.
- `audit-append-only` confirms SQLite triggers on `audit_entries` block forged row 1 with a wrong `prev_hash` on an empty chain, `DELETE`, `UPDATE`, `INSERT OR REPLACE` over existing IDs, omitted IDs, ID gaps, and unchained `prev_hash` inserts after both `init` and `reset`.

## How to get to it (user POV)

- Run `./crm audit [--by <actor>] [--limit <1..500>]` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` holds a fresh copy of `crm` and `demo.json` initialized with `./crm init`.
- No write commands have run yet when starting the recipe.

- **Confirm empty trail after init.** Run `./crm audit`. Exit code is `0`, `ok` is `true`, `command` is `"audit"`, and `data.entries` is `[]`.
- **Execute attributed writes.** Run the four literal write commands with `AGENT_CRM_ACTOR="outreach-agent"` and a single `--actor` override on close:
  - `export AGENT_CRM_ACTOR="outreach-agent"`
  - `CONTACT_ID=$(./crm contact add --kind person --name "Ada Lovelace" --email "ada@example.com" | python3 -c "import json, sys; print(json.load(sys.stdin)['data']['contact']['id'])")`
  - `./crm note add --contact "$CONTACT_ID" --channel email --body "Sent v1 project scope."`
  - `FOLLOWUP_ID=$(./crm followup add --contact "$CONTACT_ID" --summary "Review scope reply" --due "$(date -u +%Y-%m-%d)" | python3 -c "import json, sys; print(json.load(sys.stdin)['data']['followup']['id'])")`
  - `./crm followup close "$FOLLOWUP_ID" --actor "triage-agent"`
  Each write returns an incrementing integer `audit_id` (`1` through `4`).
- **Verify whitespace-only `--actor` does not fall back.** With `AGENT_CRM_ACTOR="outreach-agent"` still exported, run `./crm contact add --kind person --name "Blank Actor" --actor "   "`. Exit code is `2`, `error.code` is `"missing_actor"`, and zero audit entries are appended.
- **Verify newest-first order and change shapes.** Run `./crm audit`. Exit code is `0`, `data.entries` has 4 items with `id` values `[4, 3, 2, 1]`, actors `["triage-agent", "outreach-agent", "outreach-agent", "outreach-agent"]`, actions `["followup.close", "followup.add", "note.add", "contact.add"]`, and `undecodable: false` on each entry. The `followup.close` entry's `changes` object contains `status` (`open` to `closed`) and `closed_at` (`null` to timestamp).
- **Verify append-only triggers after `init` and after `reset`.** On a freshly initialized database (0 audit entries), confirm inserting forged row `1` with a wrong `prev_hash` fails with `audit_entries is append-only` and leaves 0 rows. With at least one audit row present (after a write following `init`, and again after `./crm reset --yes --actor triage-agent`), run `sqlite3 "$DB" "DELETE FROM audit_entries"` and `sqlite3 "$DB" "UPDATE audit_entries SET actor='x' WHERE id=1"` — both fail with `audit_entries is append-only`. Confirm `INSERT OR REPLACE` over id `1`, omitted IDs, ID gaps (`max+2`), and inserts with a mismatched `prev_hash` all fail, leaving the row count unchanged.
- **Filter by exact actor.** Run `./crm audit --by "  triage-agent  "`. Exit code is `0`, surrounding whitespace on `--by` is trimmed, and `data.entries` contains only the single `followup.close` entry.
- **Check exact-match non-substring behavior.** Run `./crm audit --by "triage"`. Exit code is `0` and `data.entries` is `[]`.
- **Cap entries with limit.** Run `./crm audit --limit 2`. Exit code is `0` and `data.entries` returns IDs `[4, 3]`.
- **Proof.** Record all `audit` outputs in `$EVIDENCE_DIR/transcript.log` and confirm failed writes do not increment the entry count.

## Gotchas

- `audit --by` is an exact match after trimming whitespace, unlike `contact list --name` which is a case-insensitive substring match.
- `audit` defaults to 20 entries and caps `--limit` at 500 with no pagination.
- `audit` decodes each row strictly and reports undecodable fields (invalid UTF-8, BLOBs, or corrupted JSON in `changes`) as `null` with `undecodable: true` rather than failing with `db_error`.
- `audit` is a read command and rejects `--actor` with exit code `2` and `invalid_args`.
- Passing an explicitly empty `--actor "   "` on a write command fails with `missing_actor` and does not fall back to `AGENT_CRM_ACTOR`.
