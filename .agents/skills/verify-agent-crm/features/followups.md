# Follow-ups

I schedule due work on a contact, check which open follow-ups are due now or by a cutoff time, and close follow-ups once done so they leave the due list.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `followups.add_date` | schedule a follow-up with a date-only `--due` | `./crm followup add --contact <id> --summary <text> --due <YYYY-MM-DD> --actor <agent>` | exit 0; `ok: true`, `command: "followup.add"`, `mode`, `data.followup{id,contact_id,summary,due_at,status:"open",created_at,closed_at:null}`, `data.audit_id` | `followup.add` |
| `followups.add_timestamp` | schedule a follow-up at an exact UTC timestamp | `./crm followup add --contact <id> --summary <text> --due <YYYY-MM-DDTHH:MM:SSZ> --actor <agent>` | exit 0; `ok: true`, `command: "followup.add"`, `mode`, `data.followup{id,contact_id,summary,due_at,status:"open",created_at,closed_at:null}`, `data.audit_id` | `followup.add.full_timestamp`, `followup.add.tiebreak` |
| `followups.add_missing_contact` | schedule a follow-up for a missing contact ID | `./crm followup add --contact <id> --summary <text> --due <ts> --actor <agent>` | exit 1; `ok: false`, `command: "followup.add"`, `error.code: "not_found"` | `guard.not_found_followup_contact` |
| `followups.add_invalid_date` | pass a non-existent calendar date or malformed timestamp | `./crm followup add --contact <id> --summary <text> --due <invalid-ts> --actor <agent>` | exit 2; `ok: false`, `command: "followup.add"`, `error.code: "invalid_args"` | `guard.invalid_calendar_date` |
| `followups.due_now` | list open follow-ups due at the current UTC time | `./crm followup due` | exit 0; `ok: true`, `command: "followup.due"`, `mode`, `data.as_of`, `data.followups[]` (with `contact{id,kind,name}`) | `followup.due.before_close`, `followup.due.after_close` |
| `followups.due_as_of` | list open follow-ups due by a date or exact UTC cutoff | `./crm followup due --as-of <ts>` | exit 0; `ok: true`, `command: "followup.due"`, `mode`, `data.as_of`, `data.followups[]` | `followup.due.date_only_as_of`, `followup.due.exact_boundary` |
| `followups.close` | close an open follow-up with an actor override | `./crm followup close <id> --actor <agent>` | exit 0; `ok: true`, `command: "followup.close"`, `mode`, `data.followup{id,status:"closed",closed_at}`, `data.audit_id` | `followup.close` |
| `followups.close_already_closed` | close a follow-up that is already closed | `./crm followup close <id> --actor <agent>` | exit 1; `ok: false`, `command: "followup.close"`, `error.code: "already_closed"` | `followup.close.already_closed` |
| `followups.close_missing` | close a follow-up ID that does not exist | `./crm followup close <id> --actor <agent>` | exit 1; `ok: false`, `command: "followup.close"`, `error.code: "not_found"` | `guard.not_found_followup_close` |

## Gotchas
- Date-only `--due` normalizes to `00:00:00Z`, whereas date-only `--as-of` normalizes to `23:59:59Z`.
- Lowercase `z`, timezone offsets (such as `+00:00`), fractional seconds, and invalid calendar dates return `invalid_args`.
