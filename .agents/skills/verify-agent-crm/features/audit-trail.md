# Audit trail

Audit trail records one hash-chained, append-only attribution entry for every successful write command, lets a user inspect recent mutations newest first or filtered by exact actor name, and lets a user cryptographically verify the full chain (optionally against an external anchor file) with `verify-audit`.

## Sub-features

- `audit-empty-on-init` confirms `./crm init` creates zero audit entries.
- `audit-write-attribution` records actor, action, entity type, entity ID, change payload, UTC timestamp, and `undecodable: false` for every clean write command.
- `audit-actor-override` confirms `--actor` overrides `AGENT_CRM_ACTOR` for a single write command.
- `audit-filter-and-limit` filters by exact `--by <actor>` match and caps output with `--limit <1..500>`.
- `audit-append-only` confirms SQLite triggers on `audit_entries` block forged row 1 with a wrong `prev_hash` on an empty chain, `DELETE`, `UPDATE`, `INSERT OR REPLACE` over existing IDs, omitted IDs, ID gaps, and unchained `prev_hash` inserts after both `init` and `reset`.
- `audit-verify-chain` verifies the full SHA-256 chain from genesis with `./crm verify-audit`, continues past breaks, catches edited rows, deleted middle rows, self-consistent forged rows (`prev_hash` linkage), and duplicate-key JSON rewrites (`changes_hash`), and returns `audit_broken` (exit `1`) with `error.details`.
- `audit-verify-anchor` checks and advances `db_id:N:H:B:R` anchor files (`db_id:0:<genesis>:0:0` on empty chains) where `N` is the entry count and `H` is the hash of the `N`-th entry in id order, enforces per-line checks (`anchor_malformed`, foreign `db_id` `refused`, `anchor_beyond_tail`, `anchor_mismatch` including `B` and `R`) before `new_break`, refuses missing or empty anchor files without `--anchor-new` (`invalid_args`), refuses in-repo anchor paths on `real` databases (`refused`), baselines chains with ID gaps, and appends only when every existing line holds and there is no new break.

## How to get to it (user POV)

- Run `./crm audit [--by <actor>] [--limit <1..500>]` in a terminal.
- Run `./crm verify-audit [--anchor-file <path> [--anchor-new]]` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json` initialized with `./crm init`.
- No write commands have run yet when starting the recipe.

- **Confirm empty trail after init (not driven by `verify-loop.sh`; covered by `tests/test_crm.py` and by `init` reporting `audit_entries: 0`).** Run `./crm audit`. Exit code is `0`, `ok` is `true`, `command` is `"audit"`, and `data.entries` is `[]`.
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
- **Verify a clean chain and empty-chain anchor.** Run `./crm verify-audit` on a freshly initialized database (`entries: 0`, `head_hash` equal to `status.head_hash`) and with `--anchor-file /tmp/anchor.txt --anchor-new` (writes `<db_id>:0:<genesis>:0:0`). After writes, re-run `./crm verify-audit` (`entries` and `head_hash` match `status`) and `./crm verify-audit --anchor-file /tmp/anchor.txt` (exits `0` and appends a second `db_id:N:H:0:0` line).
- **Verify tamper detection without an anchor.** On disposable copies (dropping only the needed audit trigger and recreating it afterwards so the file stays `current`), confirm `./crm verify-audit` returns exit `1` and `audit_broken` with `error.details`:
  - Editing row `1` returns `reason: "hash_mismatch"`, `first_bad_id: 1`; editing a second row too reports both IDs in `bad_ids` (continues past breaks).
  - Deleting a middle row returns `reason: "id_gap"`, `first_bad_id: 3`.
  - Rewriting row `1` with a self-consistent hash returns `reason: "link_mismatch"`, `first_bad_id: 2`.
  - Rewriting row `1` `changes` with a duplicate JSON key preserving the parsed object returns `reason: "hash_mismatch"`, `first_bad_id: 1`.
- **Verify anchor guards and failure modes.** Confirm:
  - Missing or empty anchor file without `--anchor-new` (or `--anchor-new` without `--anchor-file`) exits `2` with `invalid_args`.
  - A malformed anchor line exits `1` with `audit_broken`, `reason: "anchor_malformed"`, `anchor_entries: null`, and its 1-based `line`.
  - An anchor line with another `db_id` exits `1` with `refused` and no `error.details`; on a `real` database, an anchor path inside the repository (including symlinks and case-variants) also exits `1` with `refused` and no `error.details` without creating or modifying the file.
  - A truncated tail (`N > entries`) exits `1` with `audit_broken`, `reason: "anchor_beyond_tail"`.
  - A hash mismatch, a prefix edit in the first `N` entries exceeding `B` (`B > 0` recorded via `--anchor-new`), or a tombstone added in the first `N` entries exceeding `R` exits `1` with `audit_broken`, `reason: "anchor_mismatch"` and appends no line.
  - An edit after position `N` on a `B=1` anchored DB exits `1` with `audit_broken`, `reason: "new_break"`, `new_bad_ids` populated, and appends no line.
  - Baselining a chain with an ID gap (e.g., 5 entries with id `2` deleted) via `--anchor-new` writes `N=4` with the hash of the 4th entry in id order (`id=5`), passes immediate re-verify, and advances to `N=5` after a subsequent CLI write.
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records all `audit` and `verify-audit` outputs and confirms failed writes do not increment the entry count and failed anchor checks leave anchor files unchanged.

## Gotchas

- `audit --by` is an exact match after trimming whitespace, unlike `contact list --name` which is a case-insensitive substring match.
- `audit` defaults to 20 entries and caps `--limit` at 500 with no pagination.
- `audit` decodes each row strictly and reports undecodable fields (invalid UTF-8, BLOBs, or corrupted JSON in `changes`) as `null` with `undecodable: true` rather than failing with `db_error`.
- `audit` and `verify-audit` are read commands and reject `--actor` with exit code `2` and `invalid_args`.
- Dropping an audit trigger without recreating it marks the database `damaged`, so `verify-audit` returns `db_error` instead of `audit_broken`.
- After a legitimate redaction (tombstone) or after investigating a `new_break`, start a new anchor file with `--anchor-new` and keep the old one.
- Passing an explicitly empty `--actor "   "` on a write command fails with `missing_actor` and does not fall back to `AGENT_CRM_ACTOR`.
