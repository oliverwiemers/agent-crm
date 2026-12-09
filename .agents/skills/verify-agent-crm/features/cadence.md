# Cadence

I group contacts into relationship tiers, each with a contact cadence in days, so a daily agent loop can see who belongs to which tier. Every tier and assignment change is audited.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `cadence.demo_tiers_seeded` | see the seeded demo tiers with their cadence and contact counts | `./crm tier list` | exit 0; `ok: true`, `command: "tier.list"`, `mode`, `data.tiers[{id,name,cadence_days,contacts}]` ordered by `cadence_days`, then `name` | `cadence.demo_tiers_seeded` |
| `cadence.tier_list_order` | rely on tier order when two tiers share a cadence | `./crm tier list` | exit 0; `data.tiers[]` ordered by `cadence_days` ascending, then `name` ascending (not by `id`) | `cadence.tier_list_order` |
| `cadence.tier_add` | create a tier | `./crm tier add --name <name> --cadence-days <1..366> --actor <agent>` | exit 0; `ok: true`, `command: "tier.add"`, `mode`, `data.tier{id,name,cadence_days}`, `data.audit_id`; audit `tier.add` with the new row as `changes` | `cadence.tier_add` |
| `cadence.tier_add_exists` | add a tier whose name already exists | `./crm tier add --name <existing> --cadence-days <days> --actor <agent>` | exit 2; `ok: false`, `command: "tier.add"`, `error.code: "invalid_args"`, `error.details.reason: "tier_exists"`; no audit entry | `cadence.tier_add_exists` |
| `cadence.tier_set_update` | change an existing tier's cadence | `./crm tier set --name <name> --cadence-days <1..366> --actor <agent>` | exit 0; `ok: true`, `command: "tier.set"`, `data.tier`, `data.changed: true`, `data.audit_id`; audit `tier.set` changes `{"cadence_days": {"from", "to"}}` | `cadence.tier_set_update` |
| `cadence.tier_set_missing` | change a tier name that does not exist (a typo) | `./crm tier set --name <missing> --cadence-days <days> --actor <agent>` | exit 1; `ok: false`, `command: "tier.set"`, `error.code: "not_found"`; no tier created | `cadence.tier_set_missing` |
| `cadence.tier_set_noop` | set a tier to the cadence it already has | `./crm tier set --name <name> --cadence-days <same> --actor <agent>` | exit 0; `data.changed: false`, `data.audit_id: null`; no audit entry | `cadence.tier_set_noop` |
| `cadence.tier_invalid` | pass a bad cadence (`0`, `367`, `abc`) or a bad name (`Key`, `a b`) | `./crm tier add --name <name> --cadence-days <days> --actor <agent>` | exit 2; `ok: false`, `error.code: "invalid_args"`; nothing written | `cadence.tier_invalid` |
| `cadence.contact_tier_set` | put a contact in a tier | `./crm contact tier <id> --tier <name> --actor <agent>` | exit 0; `ok: true`, `command: "contact.tier"`, `data{contact_id,tier,changed:true,audit_id}`; audit `contact.tier` changes `{"tier": {"from": null, "to": <name>}}` | `cadence.contact_tier_set` |
| `cadence.contact_tier_noop` | put a contact in the tier it already has | `./crm contact tier <id> --tier <same> --actor <agent>` | exit 0; `ok: true`, `command: "contact.tier"`, `data.changed: false`, `data.audit_id: null`; no audit entry | `cadence.contact_tier_set` |
| `cadence.contact_tier_clear` | take a contact out of its tier | `./crm contact tier <id> --clear --actor <agent>` | exit 0; `data{contact_id,tier:null,changed:true,audit_id}`; audit `contact.tier` changes `{"tier": {"from": <name>, "to": null}}` | `cadence.contact_tier_clear` |
| `cadence.contact_tier_unknown` | assign an unknown tier or an unknown contact | `./crm contact tier <id> --tier <unknown> --actor <agent>` | exit 1; `ok: false`, `command: "contact.tier"`, `error.code: "not_found"`; no audit entry | `cadence.contact_tier_unknown` |
| `cadence.contact_tier_both` | pass both or neither of `--tier` and `--clear` | `./crm contact tier <id> --tier <name> --clear --actor <agent>` | exit 2; `ok: false`, `command: "contact.tier"`, `error.code: "invalid_args"`; no audit entry | `cadence.contact_tier_both` |
| `cadence.contact_outputs_tier` | read a contact's tier name from contact outputs | `./crm contact show <id>` | exit 0; `data.contact.tier` is the tier name or `null`; `contact add` and `contact list` carry the same field | `contact.add`, `reset.full_readback`, `cadence.contact_tier_set`, `cadence.contact_tier_clear` |

## Gotchas
- `tier set` never creates a tier, so a typo returns `not_found`; use `tier add` to create one.
- `tier set` and `contact tier` with no effective change return `changed: false` and write no audit entry, unlike `followup close`, which returns `already_closed` on a repeat.
- Tier names are 1 to 40 characters from `a-z`, `0-9`, and `-`, and are not trimmed; tiers cannot be renamed or deleted.
- A `tier_id` left dangling by a direct SQLite edit with foreign keys off reads as `tier: null` (covered by unit tests, not the loop).
- `cadence due` and `note list` are planned and not shipped yet; see [`docs/design-relationship-cadence.md`](../../../../docs/design-relationship-cadence.md).
