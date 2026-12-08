# Notes

Notes lets a user attach a timestamped note or interaction log to an existing contact and read it back through that contact's record.

## Sub-features

- `note-add-channel` saves a note with an explicit `--channel` (`note`, `call`, `email`, or `meeting`).
- `note-add-default` defaults `--channel` to `"note"` when omitted.
- `note-add-missing-contact` rejects notes targeting an absent contact ID without writing an audit entry.

## How to get to it (user POV)

- Run `./crm note add --contact <id> --body <text> [--channel <note|call|email|meeting>] [--actor <name>]` in a terminal.
- Read saved notes back via `./crm contact show <id>` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json` initialized with `./crm init`.
- `AGENT_CRM_ACTOR` is set to `outreach-agent`.
- `CONTACT_ID` is set to an existing contact ID (for example `CONTACT_ID=1` from `demo.json`, or captured via `CONTACT_ID=$(./crm contact add --kind person --name "Ada Lovelace" | python3 -c "import json, sys; print(json.load(sys.stdin)['data']['contact']['id'])")`).

- **Add an email note.** Log an interaction on the target contact. Run `./crm note add --contact "$CONTACT_ID" --channel email --body "Sent v1 project scope."`. Exit code is `0`, `ok` is `true`, `command` is `"note.add"`, `data.note.channel` is `"email"`, `data.note.body` is `"Sent v1 project scope."`, and `data.audit_id` is set.
- **Add a default-channel note.** Omit `--channel`. Run `./crm note add --contact "$CONTACT_ID" --body "Follow-up call prep."`. Exit code is `0`, `data.note.channel` is `"note"`, and `data.note.id` is greater than the first note ID.
- **Confirm persistence and ordering (`verify-loop.sh` compares the note IDs and their order in `contact show`; the `channel`, `body` and `created_at` values are covered by `tests/test_crm.py`).** Read the contact back. Run `./crm contact show "$CONTACT_ID"`. Exit code is `0` and `data.notes` lists both notes in ascending `id` order with matching `channel`, `body`, and UTC `created_at`.
- **Reject missing contact.** Target an absent contact ID. Run `./crm note add --contact 9999 --body "Orphan note"`. Exit code is `1`, `ok` is `false`, `command` is `"note.add"`, and `error.code` is `"not_found"`.
- **Reject invalid channel.** Pass an unsupported channel name. Run `./crm note add --contact "$CONTACT_ID" --channel sms --body "Bad channel"`. Exit code is `2` and `error.code` is `"invalid_args"`.
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records the `note add`, `contact show`, and `audit` transcripts and confirms the failed `note add` calls created zero audit entries.

## Gotchas

- There is no standalone `note list` command in v1. Always confirm saved notes through `contact show <id>`.
- Whitespace-only `--body` values fail with `invalid_args` after trimming.
- Non-positive or non-integer `--contact` values fail with exit code `2` (`invalid_args`) before any database lookup happens.
