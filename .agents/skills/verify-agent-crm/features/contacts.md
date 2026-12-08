# Contacts

Contacts lets a user add people or organizations, list and filter them by name substring, and inspect a single contact alongside its notes and follow-ups.

## Sub-features

- `contact-add` creates a person or organization contact with optional email and records a `contact.add` audit entry.
- `contact-add-duplicates` permits duplicate contact names because `id` is the only identity.
- `contact-list` returns contacts ordered by `id` ascending with optional `--name` substring filtering and `--limit`.
- `contact-show` returns one contact with its notes (`id` ascending) and follow-ups (`due_at` then `id` ascending).

## How to get to it (user POV)

- Run `./crm contact add --kind <person|organization> --name <name> [--email <email>] [--actor <name>]` in a terminal.
- Run `./crm contact list [--name <substring>] [--limit <1..500>]` in a terminal.
- Run `./crm contact show <id>` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json` initialized with `./crm init`.
- `AGENT_CRM_ACTOR` is set to `outreach-agent` inside the shell session.

- **Add a person with email.** Create a contact with surrounding whitespace to check trimming and capture its ID. Run `OUT=$(./crm contact add --kind person --name "  Ada Lovelace  " --email "  ada@example.com  ")` and `CONTACT_ID=$(printf '%s\n' "$OUT" | python3 -c "import json, sys; print(json.load(sys.stdin)['data']['contact']['id'])")`. Exit code is `0`, `ok` is `true`, `command` is `"contact.add"`, `data.contact.name` is `"Ada Lovelace"`, `data.contact.email` is `"ada@example.com"`, and `data.audit_id` is a positive integer.
- **Add an organization without email.** Omit `--email` and repeat the command once to confirm duplicates are allowed. Run `./crm contact add --kind organization --name "100% Real_Corp"` twice. Both calls exit `0` with distinct ascending `id` values and `"email": null`.
- **Filter list case-insensitively.** Match literal `%` and `_` characters. Run `./crm contact list --name "100% real_"`. Exit code is `0`, `command` is `"contact.list"`, and `data.contacts` contains both `"100% Real_Corp"` rows in ascending `id` order.
- **Limit list results.** Cap the returned list size. Run `./crm contact list --limit 2`. Exit code is `0` and `data.contacts` contains the two lowest-ID contacts (`1` and `2` in demo data).
- **Show a contact.** Inspect the newly created contact by ID. Run `./crm contact show "$CONTACT_ID"`. Exit code is `0`, `command` is `"contact.show"`, `data.contact` matches the created record, and `data.notes` and `data.followups` are arrays.
- **Verify missing contact.** Request an absent ID. Run `./crm contact show 9999`. Exit code is `1`, `ok` is `false`, `command` is `"contact.show"`, and `error.code` is `"not_found"`.
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records all command transcripts and confirms `contact show` returns the stored fields from SQLite rather than trusting `contact add` alone.

## Gotchas

- `contact list` and `contact show` reject `--actor` with exit code `2` and `invalid_args`.
- `contact list` defaults to 20 results and caps `--limit` at 500 with no pagination in v1.
- Passing `--email "   "` or `--name ""` fails with `invalid_args` because whitespace is trimmed before validation.
- `--name` substring matching treats `%` and `_` as literal characters rather than SQL wildcards.
