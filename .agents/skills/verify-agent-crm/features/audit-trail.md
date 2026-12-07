# Audit trail

Audit trail records one attribution entry for every successful write command and lets a user inspect recent mutations newest first or filtered by exact actor name.

## Sub-features

- `audit-empty-on-init` confirms `./crm init` creates zero audit entries.
- `audit-write-attribution` records actor, action, entity type, entity ID, change payload, and UTC timestamp for every write command.
- `audit-actor-override` confirms `--actor` overrides `AGENT_CRM_ACTOR` for a single write command.
- `audit-filter-and-limit` filters by exact `--by <actor>` match and caps output with `--limit <1..500>`.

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
- **Verify newest-first order and change shapes.** Run `./crm audit`. Exit code is `0`, `data.entries` has 4 items with `id` values `[4, 3, 2, 1]`, actors `["triage-agent", "outreach-agent", "outreach-agent", "outreach-agent"]`, and actions `["followup.close", "followup.add", "note.add", "contact.add"]`. The `followup.close` entry's `changes` object contains `status` (`open` to `closed`) and `closed_at` (`null` to timestamp).
- **Filter by exact actor.** Run `./crm audit --by "  triage-agent  "`. Exit code is `0`, surrounding whitespace on `--by` is trimmed, and `data.entries` contains only the single `followup.close` entry.
- **Check exact-match non-substring behavior.** Run `./crm audit --by "triage"`. Exit code is `0` and `data.entries` is `[]`.
- **Cap entries with limit.** Run `./crm audit --limit 2`. Exit code is `0` and `data.entries` returns IDs `[4, 3]`.
- **Proof.** Record all `audit` outputs in `$EVIDENCE_DIR/transcript.log` and confirm failed writes do not increment the entry count.

## Gotchas

- `audit --by` is an exact match after trimming whitespace, unlike `contact list --name` which is a case-insensitive substring match.
- `audit` defaults to 20 entries and caps `--limit` at 500 with no pagination in v1.
- `audit` is a read command and rejects `--actor` with exit code `2` and `invalid_args`.
- Passing an explicitly empty `--actor "   "` on a write command fails with `missing_actor` and does not fall back to `AGENT_CRM_ACTOR`.
