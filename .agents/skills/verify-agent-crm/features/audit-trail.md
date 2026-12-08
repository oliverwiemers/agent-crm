# Audit trail

I inspect who changed what and when newest first, filter history by exact actor, and verify the SHA-256 hash chain against an external anchor file to detect tampering.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `audit.list` | read recent write audit entries newest first | `./crm audit [--limit <n>]` | exit 0; `ok: true`, `command: "audit"`, `mode`, `data.entries[]{id,actor,action,entity_type,entity_id,changes,created_at,undecodable}` | `audit.all`, `audit.limit`, `default_limit.twenty` |
| `audit.filter_by_actor` | filter audit entries by exact actor name | `./crm audit --by <actor>` | exit 0; `ok: true`, `command: "audit"`, `mode`, `data.entries[]` | `audit.by_exact`, `audit.by_non_substring` |
| `audit.append_only` | rely on append-only triggers blocking direct SQLite edits | `./crm init` | SQLite triggers reject `DELETE`, `UPDATE`, `INSERT OR REPLACE`, ID gaps, omitted IDs, and unchained `prev_hash` | `audit.append_only`, `audit.append_only.after_reset` |
| `audit.verify_clean` | verify an intact audit hash chain from genesis | `./crm verify-audit` | exit 0; `ok: true`, `command: "verify-audit"`, `mode`, `data{entries,head_hash,redacted,bad_count,bad_ids,first_bad_id}` | `audit.verify_clean` |
| `audit.verify_tamper` | detect edited, deleted, forged, or duplicate-key rewritten rows | `./crm verify-audit` | exit 1; `ok: false`, `command: "verify-audit"`, `error.code: "audit_broken"`, `error.details{reason,first_bad_id,bad_count,bad_ids}` | `audit.verify_edit`, `audit.verify_delete_middle`, `audit.verify_forged_row`, `audit.verify_dupkey_rewrite` |
| `audit.anchor_advance` | check and advance an external anchor file across writes | `./crm verify-audit --anchor-file <path> [--anchor-new]` | exit 0; `ok: true`, `command: "verify-audit"`, `mode`, `data{entries,head_hash,redacted,bad_count,bad_ids,first_bad_id,known_bad,new_bad_ids}` | `audit.verify_anchor_prefix_ok`, `audit.verify_anchor_gap_baseline` |
| `audit.anchor_mismatch` | detect anchor hash, malformed line, `B`/`R` prefix, or tail truncation failures | `./crm verify-audit --anchor-file <path>` | exit 1; `ok: false`, `command: "verify-audit"`, `error.code: "audit_broken"`, `error.details{reason,anchor_entries,line}` | `audit.verify_anchor_mismatch`, `audit.verify_anchor_truncated`, `audit.verify_anchor_known_bad_prefix`, `audit.verify_anchor_redacted` |
| `audit.anchor_new_break` | catch a new break after the last anchored entry without absorbing it into `B` | `./crm verify-audit --anchor-file <path>` | exit 1; `ok: false`, `command: "verify-audit"`, `error.code: "audit_broken"`, `error.details{reason:"new_break",first_bad_id,bad_count,bad_ids,known_bad,new_bad_ids}` | `audit.verify_anchor_known_bad_new_break` |
| `audit.anchor_missing_file` | fail when `--anchor-file` is missing or empty without `--anchor-new` | `./crm verify-audit --anchor-file <path>` | exit 2; `ok: false`, `command: "verify-audit"`, `error.code: "invalid_args"` | `audit.verify_anchor_missing_file` |
| `audit.anchor_foreign_db` | refuse an anchor file belonging to a different `db_id` | `./crm verify-audit --anchor-file <path>` | exit 1; `ok: false`, `command: "verify-audit"`, `error.code: "refused"` | `audit.verify_anchor_foreign_db` |

## Gotchas
- `audit --by` matches the trimmed actor name exactly, unlike `contact list --name` which does a case-insensitive substring match.
- Dropping an audit trigger without recreating it classifies the database as `damaged`, so `verify-audit` returns `db_error` instead of `audit_broken`.
- After a legitimate redaction tombstone or a `new_break`, the existing anchor file stays frozen; start a new anchor file with `--anchor-new` and keep the old one.
- Empty `audit` output immediately after `init` and `undecodable: true` decoding of corrupted rows are not proven by the loop (covered by unit tests; `init` proves `audit_entries: 0`).
