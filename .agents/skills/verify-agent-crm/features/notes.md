# Notes

I attach timestamped notes and interaction logs to an existing contact and read them back through that contact's record.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `notes.add_email` | log an email interaction on an existing contact | `./crm note add --contact <id> --channel email --body <text> --actor <agent>` | exit 0; `ok: true`, `command: "note.add"`, `mode`, `data.note{id,contact_id,channel:"email",body,created_at}`, `data.audit_id` | `note.add.email` |
| `notes.add_default` | attach a note using the default `note` channel | `./crm note add --contact <id> --body <text> --actor <agent>` | exit 0; `ok: true`, `command: "note.add"`, `mode`, `data.note{id,contact_id,channel:"note",body,created_at}`, `data.audit_id` | `note.add.default` |
| `notes.add_missing_contact` | attach a note to a contact ID that does not exist | `./crm note add --contact <id> --body <text> --actor <agent>` | exit 1; `ok: false`, `command: "note.add"`, `error.code: "not_found"` | `guard.not_found_contact` |
| `notes.add_invalid_channel` | pass an unsupported `--channel` value | `./crm note add --contact <id> --channel <invalid> --body <text> --actor <agent>` | exit 2; `ok: false`, `command: "note.add"`, `error.code: "invalid_args"` | `guard.invalid_channel` |

## Gotchas
- Whitespace-only `--body` returns `invalid_args` (not proven by the loop; covered by unit tests).
- There is no standalone `note list` command; read saved notes back through `./crm contact show <id>`.
- `--channel call` and `--channel meeting` are accepted by the CLI but not proven by the loop (the loop only proves `email`, default `note`, and invalid channel rejection).
- Confirming saved `channel`, `body`, and `created_at` fields inside `contact show` is covered by unit tests rather than proven by the loop (the loop checks note IDs and ascending order).
