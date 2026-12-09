# Notes

I attach timestamped notes and interaction logs to an existing contact, read them back through that contact's record, and list notes across all contacts newest first (by `id`, which is insertion order) for an intro scan.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `notes.add_email` | log an email interaction on an existing contact | `./crm note add --contact <id> --channel email --body <text> --actor <agent>` | exit 0; `ok: true`, `command: "note.add"`, `mode`, `data.note{id,contact_id,channel:"email",body,created_at}`, `data.audit_id` | `note.add.email` |
| `notes.add_default` | attach a note using the default `note` channel | `./crm note add --contact <id> --body <text> --actor <agent>` | exit 0; `ok: true`, `command: "note.add"`, `mode`, `data.note{id,contact_id,channel:"note",body,created_at}`, `data.audit_id` | `note.add.default` |
| `notes.list_all` | read every note across contacts, newest first | `./crm note list --limit 500` | exit 0; `ok: true`, `command: "note.list"`, `mode`, `data.notes[{id,contact_id,contact_name,channel,body,created_at}]` ordered by `id` descending (`id` is insertion order, so newest added first), `data.truncated`; default `--limit` is `20` | `notes.list_all` |
| `notes.list_page` | page through older notes | `./crm note list --limit <n> --before-id <id>` | exit 0; only notes with `id` below `--before-id`; `truncated: true` while more notes remain, so pass the last returned `id` as the next `--before-id`; every note appears exactly once even when `created_at` order disagrees with `id` order (clock moved back, imported data) | `notes.list_page`, `notes.list_page_out_of_order` |
| `notes.list_since` | read notes from a date or timestamp on | `./crm note list --since <ts>` | exit 0; only notes with `created_at >= since` (inclusive); date-only `--since` means `00:00:00Z`; an invalid date exits 2 with `invalid_args` | `notes.list_since` |
| `notes.add_missing_contact` | attach a note to a contact ID that does not exist | `./crm note add --contact <id> --body <text> --actor <agent>` | exit 1; `ok: false`, `command: "note.add"`, `error.code: "not_found"` | `guard.not_found_contact` |
| `notes.add_invalid_channel` | pass an unsupported `--channel` value | `./crm note add --contact <id> --channel <invalid> --body <text> --actor <agent>` | exit 2; `ok: false`, `command: "note.add"`, `error.code: "invalid_args"` | `guard.invalid_channel` |

## Gotchas
- Whitespace-only `--body` returns `invalid_args` (not proven by the loop; covered by unit tests).
- `--channel meeting` is accepted by the CLI but not proven by the loop (the loop proves `email`, default `note`, invalid channel rejection, and `call` and explicit `note` through the [Cadence](./cadence.md) steps).
- Confirming saved `channel`, `body`, and `created_at` fields inside `contact show` is covered by unit tests rather than proven by the loop (the loop checks note IDs and ascending order).
