# Roadmap

Date: 2026-12-15. This page says what agent-crm has, what other CRMs have that it lacks, and in which order the gaps are closed. Each item says why it is there. When an item ships, its line here changes to "Shipped" with the pull request, and the design, the skill and the security page describe it.

## Where it stands

agent-crm already has people, companies, deals, activities, tasks, tags, free-form custom fields, a relationship cadence, full-text search, a session brief, a one-record context view, JSONL import and export, duplicate reporting, backups, email through Gmail and Outlook with approval and limits, a never-email list, roles (reader, writer, admin), and a hash-chained audit log with history, verify, revert and an anchor file.

## How items are chosen

1. Trust between agents first. Several agents share one CRM, and some of them read text that strangers wrote (an inbox, a web page). One of them must never be able to act as another.
2. Then what every mainstream CRM (HubSpot, Salesforce, Pipedrive, Attio, Folk, Close, Twenty, Zoho) has and an agent actually needs: merging duplicates, typed custom fields, filters, reports, templates.
3. Nothing that breaks the design's anti-goals: no screen, no telemetry, no network call other than the mail provider and `update`, nothing a person cannot see in the log and undo.

## Now: trust between agents

The incident that set this order, 2026-12-15: the agent Hestia reads the owner's inbox. She was given her own CRM agent and a wrapper script that always writes under her name and blocks deletes, email, deals and settings. The detour was needed because acrm took the name after `--as` on trust: with direct access, a prepared email could have told Hestia to write `--as athene` and use Athene's admin rights.

| # | Item | What it does | Status |
|---|---|---|---|
| T1 | Agent keys | An agent can be given a secret key. Once it has one, its name alone no longer identifies it: a call must present the key (`ACRM_AGENT_KEY_FILE` or `ACRM_AGENT_KEY` in the agent's environment), and a key that belongs to another agent is refused. The key is written to a file and never printed; only its hash is stored. A policy can require a key from every agent. | Shipped (#35) |
| T2 | Agent scopes | Per agent, a list of allowed and refused commands and arguments, enforced by acrm for the CLI, MCP and every batch entry, on reads and writes. `* delete`, `email *`, `deal *`, `policy *` and `person update --do-not-email` are each one rule. This replaces wrapper scripts like Hestia's. | Shipped (#36) |
| T3 | Write limits per agent | A cap on writes and deletes per agent per hour, so an agent that runs away (or was told to "clean up the CRM") stops early. Counted from the log, like the email daily cap. | Shipped (#39) |
| T4 | Key recovery from a terminal | A way for the person to replace a lost admin key that an agent without a terminal cannot use. Until then the security page says how to avoid losing one. | Shipped (#40) |
| T5 | Untrusted text marks | Records created from outside text (an email, a form) carry an `external` mark (set with `--external`, and on everything an agent marked `--external-text` writes), and `context`, `brief` and `search` show it, so an agent reading a note knows a stranger wrote it. | Shipped (#41) |

## Next: what other CRMs have

| # | Item | Other CRMs | What it does here | Status |
|---|---|---|---|---|
| C1 | Merge duplicates | All of them | `person merge` and `company merge`: move every link, activity, task, deal and email from one record to the other, fill empty fields, keep the tags, delete the loser. One operation, so one revert undoes it. `person duplicates` names the pairs. | Shipped (#37) |
| C2 | Reports | All of them (dashboards) | `report pipeline` (open value per stage and currency, weighted by a win probability per stage), `report won` (won and lost, win rate, by period), `report activity` (calls, emails and meetings per agent and per person). JSON, no charts. | Shipped (#38) |
| C3 | Better list filters | All of them (views) | Filter lists by several tags, by a custom field, by created or updated time, and sort by any column. | Shipped (#42) |
| C4 | Email templates | HubSpot, Pipedrive, Close | Named templates with `{{first_name}}`-style fields; `email draft --template` fills them from the person, company and deal. Sending is unchanged: the person still approves each email. | Shipped (#44) |
| C5 | Recurring tasks | Salesforce, Pipedrive, Zoho | A task can repeat every N days, weeks or months; marking it done creates the next one. | Shipped (#43) |
| C6 | Typed custom fields | All of them | Declare a field per entity (text, number, date, choice, yes/no) so agents write the same key and type every time; undeclared keys still work. | Shipped (#46) |
| C7 | Deal contacts and relationships | Salesforce, HubSpot, Attio | Several people on one deal with a role (buyer, champion, signer), and links between people (introduced by, reports to). | Shipped (#47) |
| C8 | Inbound email log | All of them (inbox sync) | Record an email the person received, with its Message-ID so the same one is never logged twice, so a reply moves the cadence clock. acrm still does not read the inbox itself. | Shipped (#45) |
| C9 | Saved views | All of them | Store a named filter (`view save`), run it by name. | Shipped (#51) |
| C10 | CSV import and export | All of them | Read and write CSV directly, next to JSONL. | Shipped (#48) |
| C11 | Several pipelines | Pipedrive, HubSpot | More than one list of deal stages (sales, partnerships, hiring). | Shipped (#52) |
| C12 | Products and line items | HubSpot, Pipedrive, Zoho | A price list and line items on a deal; the deal amount is their sum. | Shipped (#53) |
| C13 | Privacy requests | All of them (GDPR tools) | Export everything about one person; erase a person in a way the hash chain can still verify. | Shipped (#49) |
| C14 | Company hierarchy | Salesforce, HubSpot | A parent company, and roll-ups over it. | Shipped (#50) |
| C15 | Simple automations | All of them (workflows) | Rules such as "when a deal enters proposal, add a task in 3 days", run inside the same operation and logged like any other write. | Shipped (#54) |

## Not planned, and why

- **A screen of any kind.** The product is for agents; the person asks an agent.
- **Open and click tracking.** It needs tracking pixels and rewritten links: telemetry on the people being emailed.
- **Webhooks and outbound integrations.** Every network call other than the mail provider and `update` is an anti-goal. An agent that wants to tell another system reads `audit log` and does it itself.
- **Sequences and bulk campaigns.** Each email is approved by the person, and the daily cap stays. A sequence would be a way around both.
- **Data enrichment from third-party services.** It sends contacts to someone else's server.
- **Hosting, accounts, sync between machines.** Everything stays in one file on the owner's computer.
