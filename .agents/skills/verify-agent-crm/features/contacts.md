# Contacts

I store people and organizations here, search them by name substring, and pull up a single contact together with its notes and follow-ups.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `contacts.add` | add a person with an optional email | `./crm contact add --kind person --name <name> [--email <email>] --actor <agent>` | exit 0; `ok: true`, `command: "contact.add"`, `mode`, `data.contact{id,kind,name,email,created_at,tier:null}`, `data.audit_id` | `contact.add` |
| `contacts.add_duplicates` | add duplicate organizations without email | `./crm contact add --kind organization --name <name> --actor <agent>` | exit 0; `ok: true`, `command: "contact.add"`, `mode`, `data.contact{id,kind,name,email:null,created_at,tier:null}`, `data.audit_id` | `contact.add.duplicates` |
| `contacts.list` | list contacts in ascending ID order with a limit | `./crm contact list [--limit <n>]` | exit 0; `ok: true`, `command: "contact.list"`, `mode`, `data.contacts[]` | `contact.list.all`, `contact.list.limit`, `default_limit.twenty` |
| `contacts.filter` | search contacts by case-insensitive literal name substring | `./crm contact list --name <substring>` | exit 0; `ok: true`, `command: "contact.list"`, `mode`, `data.contacts[]` | `contact.list.filter`, `contact.list.filter_midstring` |
| `contacts.show` | inspect one contact with its notes and follow-ups | `./crm contact show <id>` | exit 0; `ok: true`, `command: "contact.show"`, `mode`, `data.contact`, `data.notes[]`, `data.followups[]` | `contact.show.before_close`, `contact.show.after_close` |
| `contacts.show_missing` | look up a contact ID that does not exist | `./crm contact show <id>` | exit 1; `ok: false`, `command: "contact.show"`, `error.code: "not_found"` | `guard.not_found_show` |
| `contacts.add_invalid` | pass an unsupported `--kind` or blank `--email` | `./crm contact add --kind <invalid> --name <name> --actor <agent>` | exit 2; `ok: false`, `command: "contact.add"`, `error.code: "invalid_args"` | `guard.invalid_kind`, `guard.blank_email` |

## Gotchas
- Lists default to 20 results and cap `--limit` at 500, no pagination.
- Contact objects in `contact add`, `contact list`, and `contact show` carry `tier` (tier name or `null`); see [Cadence](./cadence.md).
- Duplicate contact names are allowed because `id` is the only identity; keep `data.contact.id` from `contact add` instead of assuming names are unique.
- `--name` treats `%` and `_` as literal characters rather than SQL wildcards.
- Whitespace-only `--name` or `--email` trims to empty and fails with `invalid_args`.
- `--limit 500` saturation at 501 rows is not proven by the loop.
