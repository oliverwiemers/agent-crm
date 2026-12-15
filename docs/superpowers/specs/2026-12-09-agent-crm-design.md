# agent-crm: design

Date: 2026-12-09. Status: approved by delegation (the owner asked Claude to make the calls).

## 1. Intent

A CRM that only AI agents operate. There is no UI of any kind. The owner uses it himself with his own agents and publishes it as open source so anyone can benefit. No monetization.

What the owner asked for, in his words:

- "an agent only crm without a ui"
- "an audit log to check what each agent did"
- "installed by agent by sharing the github repo with the agent and ask it to install it"
- "connect to gmail or outlook to send mails for the user"
- "make it great"

Everything else in this document is Claude's call, made on the owner's behalf.

## 2. Goals, non-goals, anti-goals

### Goals

1. **One-sentence install.** A person pastes the repo URL to a coding agent and says "install this". The agent finishes without asking the person anything, except for the email sign-in. Install is idempotent and verifies itself.
2. **An audit log that can be trusted.** Every command is logged against the agent that ran it. Every row change is captured with before and after images. The log is append-only and hash-chained. The whole CRM state can be rebuilt from the log, and any logged operation can be reverted.
3. **Email sent as the user** through Gmail or Outlook, with the narrowest permission each provider offers (send only, no inbox access), safe defaults, and never twice.
4. **Built for agents.** JSON in and out, self-describing commands, errors that say what to do next, idempotent writes, compact output, tiny footprint in the agent's context.
5. **Invariants are written down and attacked by tests** (section 10).

### Non-goals for v1

- Any UI, web page, or TUI.
- Reading the inbox, syncing replies, attachments, templates, sequences, bulk campaigns, reply threading.
- Hosting, multi-user accounts, syncing between machines.
- Native Windows (WSL is fine).
- Publishing to npm.
- A shared OAuth app shipped in the repo, and generic SMTP. The code leaves room for both.

### Anti-goals (these make it a failure even if it "works")

- Data changes without a log entry.
- An email goes out twice, or goes out without a record.
- Install needs the person to do anything beyond the email sign-in.
- The docs claim protection the design cannot give (section 9 is deliberately honest).
- The tool bloats the agent's context with dozens of tool definitions.
- Any telemetry or network call other than Google or Microsoft during email operations and `git pull` during `acrm update`.

## 3. Constraints

- Zero runtime dependencies. Node >= 22.18 and git are the only prerequisites. No `npm install`, no build step for users.
- TypeScript run directly by Node (native type stripping), so only erasable syntax: no enums, no parameter properties, no namespaces; imports carry `.ts` extensions; `import type` for types.
- Storage is Node's built-in `node:sqlite`.
- macOS and Linux.
- Everything is local to the user's machine.
- Dev dependencies are allowed for contributors only: `typescript`, `@types/node`, `fast-check`.
- The repo is not on GitHub yet. Nothing is pushed without the owner's go-ahead.

Verified on this machine (Node 26.14, SQLite 3.54.1): FTS5 is available; a trigger that calls a per-connection function blocks every write made outside an operation, including writes from a second raw connection ("no such function"); an abort trigger makes a table append-only.

## 4. Approaches considered

**A. Local CLI with a thin MCP wrapper over one SQLite file (chosen).** One command registry drives both the CLI and the MCP server. Agents with a shell use the CLI; chat apps without a shell use MCP. Nothing runs in the background. Trade-off: each user registers their own Google or Microsoft app for email, about ten minutes once.

**B. MCP server only, one tool per operation.** Works in chat apps, but 40+ tool definitions load into every conversation, it cannot be scripted from a shell, and the owner's own rules prefer CLIs over MCPs. Rejected.

**C. Hosted service with a verified OAuth app.** Email sign-in would be one click. But it needs hosting, accounts, running costs, and Google's review, and people's customer data would sit on someone else's server. It contradicts "no monetization" and "anyone can benefit". Rejected.

**D. Plain files in a git repo, with git history as the audit log.** Agents are good with files and it needs no tooling. But an agent can edit a file without committing, nothing enforces integrity, concurrent agents conflict, and sending email still needs a tool. The audit log is the product, so it cannot be optional. Rejected.

Chosen: **A**, because it is the only one where the audit log is enforced by the storage layer and install stays a clone plus one command.

## 5. Shape of the system

Name: **agent-crm**. Command: `acrm`. Home directory: `~/.agent-crm` (override with `ACRM_HOME`), containing `app/` (the git clone), `crm.db`, `secrets/` (mode 0700, files 0600), `backups/`.

```
bin/acrm            POSIX sh launcher: resolves its real path, runs node with
                    --disable-warning=ExperimentalWarning on src/cli.ts
src/cli.ts          argv -> registry -> one JSON object on stdout
src/mcp.ts          stdio JSON-RPC server, four tools
src/registry.ts     every command: name, description, JSON Schema for args,
                    role needed, flags (read/write, sensitive, sends), handler
src/core/           db (open, pragmas, functions, migrations), schema and
                    generated triggers, pipeline, audit (chain, verify, replay,
                    revert), ids, clock, errors, canonical JSON
src/commands/       people, companies, deals, activities, tasks, search, email,
                    agents, policy, audit, system
src/email/          mime, gmail, outlook, oauth, secrets
skill/SKILL.md      usage instructions for agents (template with the agent name)
INSTALL.md          the runbook an installing agent follows
docs/               email-gmail.md, email-outlook.md, security.md
test/               unit, property, end-to-end
```

**One registry, two front ends.** The CLI parser, the MCP tool list, `acrm help`, and the docs are all generated from `registry.ts`. A command cannot exist in one front end and not the other.

**One pipeline.** Every command, read or write, goes through `execute(command, args, actor)`: identify the agent, check its role, validate args against the schema, open a `BEGIN IMMEDIATE` transaction, run the handler, write the audit entry, commit. No handler touches the database outside the pipeline.

**Staged commands never hold the write lock across the network.** Commands that talk to the network (`email send`, `account connect`, `account finish`, `update`) are declared `staged` in the registry. They run as a first operation that commits on its own (the claim or the start), then the network call with no transaction open, then a second operation that commits the result with `parent_op` pointing at the first. Both operations belong to the calling agent. If the process dies in between, there is no result operation, and the state left by the first one is what later commands see.

**No daemon.** Each CLI call and each MCP server is its own process. SQLite in WAL mode with `busy_timeout=5000`, `foreign_keys=ON`, `synchronous=FULL` handles several agents at once.

## 6. Data

IDs are a type prefix plus 12 Crockford base32 characters of randomness: `per_`, `com_`, `deal_`, `act_`, `tsk_`, `eml_`, `acct_`, `agt_`, `op_`, `tier_`. Timestamps are ISO-8601 UTC with milliseconds. The clock and the ID source are injectable for tests.

| Table | Holds |
|---|---|
| `people` | name, email (unique, case-insensitive, nullable), phone, title, company, tags (JSON array), custom (JSON object), do_not_email, tier (nullable link to `tiers`; null means not on the cadence) |
| `companies` | name, domain (unique, case-insensitive, nullable), parent_id (the company it belongs to, nullable; migration 013: the commands refuse a loop at any depth), tags, custom |
| `deals` | title, company, person, pipeline_id (null for the default pipeline; migration 015; shown as `pipeline`, its name or "default"), stage (one of its pipeline's stages), amount, currency, expected_close, closed_at, tags, custom |
| `automations` | name (unique; `a-z`, `0-9`, `-`, `_`, at most 63), event (deal_stage, deal_added, person_added), stage, pipeline (a pipeline name or null for all), task_title, task_due_days, task_agent, add_tag, enabled, description; migration 017 |
| `products` | name, sku (unique, nullable, no spaces), price (at least 0), currency (deals.default_currency by default), unit, active (true by default), description, tags; migration 016 |
| `line_items` | deal (required; it stays on that deal), product (nullable), name, quantity (more than 0), unit_price (at least 0, in the deal's currency), discount_percent (0 to 100); migration 016. A forced delete of the deal deletes its line items; one of the product clears the link and keeps the line |
| `pipelines` | name (unique; `a-z`, `0-9`, `-`, at most 40, never "default"), stages (JSON array, each once, with won and lost), win_probability (JSON: open stage to a number from 0 to 1), description; migration 015. The default pipeline is no row: it is the `deals.stages` and `deals.win_probability` policies |
| `activities` | kind (note, call, meeting, email, other), body, occurred_at, links to person, company, deal (at least one), optional link to an email |
| `tasks` | title, body, due_at, status (open, done, cancelled), links, assigned agent, completed_at |
| `emails` | the outbox: account, to, cc, bcc, subject, body_text, body_html, status, links, provider ids, our Message-ID, error, attempt_count, sent_at, sent_via, created_by_agent |
| `email_accounts` | provider (gmail, outlook), address, client_id, tenant, is_default, status (connected, needs_reauth). Tokens are never in the database |
| `tiers` | name (unique; 1 to 40 characters of `a-z`, `0-9`, `-`), cadence_days (integer, 1 to 366). How often a person on the tier should hear from us. There is no rename and no delete command; undo is `audit revert`. `setup` on a new home adds `key` (3 days), `weekly` (7) and `monthly` (30) as ordinary logged writes; on an existing home it adds none |
| `email_templates` | name (unique; `a-z`, `0-9`, `-`, at most 63), subject, body_text, body_html (null for none); migration 008. Placeholders `{{first_name}}`, `{{last_name}}`, `{{name}}`, `{{email}}`, `{{title}}`, `{{company}}`, `{{deal}}`, each with an optional fallback `{{key|text}}`; an unknown one is refused when the template is saved |
| `custom_fields` | entity (person, company, deal), key (`a-z`, `0-9`, `_`, starting with a letter; unique per entity), type (text, number, date, choice, boolean), choices (JSON array for a choice field, else null), description; migration 010. A declaration checks what is written to that key of `custom`; values stay in the records |
| `stakeholders` | deal, person (both required), role (decision_maker, champion, buyer, signer, influencer, user, blocker, other; other by default), note; migration 011. One person is on a deal once (the commands check it) |
| `relations` | person, kind (reports_to, introduced_by, works_with, knows, family, other), other person, note; migration 011. It reads "person kind other"; works_with, knows and family read the same both ways. No self-relation and no repeat (the commands check both) |
| `views` | name (unique; `a-z`, `0-9`, `-`, at most 63), command (a read that writes no file), filter (JSON: the command's arguments), description; migration 014 |
| `erasures` | person (by id only), redacted_changes (images blanked), redacted_fields (entry fields blanked), seals (JSON: for each blanked entry, its hash as blanked); migration 012. One row per `person erase`, written by it |
| `audit_redaction` | not audited, append-only like the log: by_op (the erasure), op_id, change_id (null for a field of the entry itself), field; migration 012. The log guards allow an UPDATE of a sealed entry only for a field listed here, and an entry's other columns never |
| `suppressions` | addresses that must never be emailed, with a reason |
| `agents` | name (unique), kind, role (admin, writer, reader), email_send override, disabled, key_hash (the SHA-256 of the agent's key, unique, null for none; migration 003), scope (JSON allow and deny rules, null for none; migration 004), limits (JSON `changes_per_hour` and `deletes_per_hour`, each optional, null for none; migration 005), external_text (the agent reads outside text; migration 006). A seeded `system` agent runs setup and migrations |
| `policy` | key and JSON value: `email.send_mode`, `email.daily_cap`, `email.max_recipients`, `deals.stages`, `deals.default_currency`, `deals.win_probability` (open stage to a number from 0 to 1, for `report pipeline`; {}), `audit.read_retention_days`, `audit.anchor_path` (the anchor file, section 7; null is off), `audit.anchor_max_age_hours` (how old the anchor file may be before `doctor` fails it; 168), `agents.require_key` (refuse every agent without a key; false), `agents.changes_per_hour` (2000) and `agents.deletes_per_hour` (100) (section 7, null for no cap) |
| `idempotency` | key, agent, command, args hash, stored result |
| `audit_op`, `audit_change` | the chained log (section 7) |
| `access_log` | successful reads, unchained and pruned (section 7) |
| `search_index` | FTS5 over names, emails, titles, bodies. Derived data, not audited |

Rules that keep the log complete:

- Deletes are hard deletes. They are safe because the before image is in the log and `audit revert` can bring the row back.
- Deleting a record that others point at is refused with `conflict`, listing what points at it. With `--force`, the same operation clears the link on records that can live without it and deletes activities that would be left with no link at all. Outbox emails are never deleted this way; their link is cleared. One revert restores everything.
- Agents and email accounts are never deleted, because the log refers to them. Agents are disabled; accounts are disconnected (tokens removed, row kept).
- No `INSERT OR REPLACE` and no cascading foreign-key actions anywhere, because both can change rows without firing triggers. Handlers clean up references with explicit statements inside the same operation. Foreign keys stay as a `RESTRICT` safety net.
- Default deal stages: lead, qualified, proposal, negotiation, won, lost. `won` and `lost` always exist and set `closed_at`.
- Migrations are forward-only, keyed on `PRAGMA user_version`. Before migrating an existing database, a consistent copy goes to `backups/`.
- A migration is an ordered list of steps of two kinds. A `schema` step is DDL only and must not change what any row contains. A `data` step is ordinary INSERT, UPDATE, and DELETE statements run with the audit triggers active, so its row changes are captured like any other. Dropping or rebuilding a table means emptying it in a `data` step first. After each `schema` step, all generated audit and search triggers are dropped and regenerated from the live schema, so they cannot drift from the columns.
- Each migration is logged as a `system` operation (`system.migrate`, with the from and to versions), and every operation records the schema version it ran under. Replay re-runs a migration's `schema` steps when it reaches that operation and takes row changes from the log. `audit revert` refuses an operation made under an older schema version.
- Seventeen migrations ship: 001 (the first schema), 002 (`tiers` and `people.tier_id`, no rows inserted), 003 (`agents.key_hash` and its unique index), 004 (`agents.scope`), 005 (`agents.limits`, and an index on `audit_op(agent_id, ts)`), 006 (`external` on people, companies, deals, activities and tasks, and `agents.external_text`), 007 (`tasks.repeat` and `tasks.next_task_id`), 008 (`email_templates`), 009 (`direction`, `from_addr`, `in_reply_to`, `received_at` and `external` on emails, and an index on `emails.message_id_header`), 010 (`custom_fields`), 011 (`stakeholders` and `relations`), 012 (`erasures` and `audit_redaction`, with log guards that let a listed blanking through), 013 (`companies.parent_id` and its index), 014 (`views`), 015 (`pipelines`, and `deals.pipeline_id` with its index), 016 (`products` and `line_items`) and 017 (`automations`). The tests carry a further synthetic one (an added column and a table rebuild) to prove the invariants hold across a schema change.

## 7. The audit log

Two tables.

`audit_op`, one row per command invocation: `seq` (gapless integer), `id`, `ts`, `agent_id`, `agent_name` (copied, so it survives renames), `session`, `interface` (cli, mcp, system), `command`, `args` (secrets redacted), `reason`, `attest_human`, `ok`, `error_code`, `result_summary`, `parent_op`, `evidence`, `change_count`, `prev_hash`, `hash`.

`audit_change`, one row per changed row: `op_id`, `tbl`, `row_id`, `kind` (insert, update, delete), `before`, `after` (full JSON images).

How it works:

- **Capture is done by the database.** For every audited table, three generated triggers write the row images into `audit_change`, tagged with `acrm_op()`. That function is registered per connection by the pipeline and throws when no operation is active. So a write that does not go through the pipeline fails, from any connection.
- **Append-only.** Triggers abort any UPDATE or DELETE on the two audit tables.
- **Hash chain.** At the end of an operation the pipeline inserts the `audit_op` row with `hash = sha256(prev_hash + canonical_json(body))`, where the body is the op's stored column values and its changes in id order, each with its id, JSON columns as stored text (the chain commits to what is stored, not to a parsed reading of it). The previous hash is read under the write lock.
- **Every write, failure, and refusal is in the chain, forever.** That includes bad args, permission denied, policy blocks, and calls with no identity. A failed write rolls back, then its op row is written in a second small transaction. The chain is never pruned or archived in v1.
- **Reads are logged separately.** A successful read goes to `access_log` (agent, command, args, result summary, evidence, time), which is not part of the chain, is written without forcing a disk sync, and is pruned after `audit.read_retention_days` (default 90). This keeps the chain small and keeps reads from queueing behind the write lock. `audit log --include-reads` merges both by time.
- `help`, `version`, and `doctor` are the only unlogged commands, because they must work with no database.
- **Claimed, proven and observed identity.** The agent states who it is (`--as` or `ACRM_AGENT`; unknown names are refused). An agent can have a key (`key issue`, written to a file, stored only as its hash): a call presents it with `ACRM_AGENT_KEY_FILE` (or `ACRM_AGENT_KEY`), and then the key names the agent. A name given with a key must be the key's agent, or the call is refused and logged under the key's owner with `result_summary` `{reason: key_mismatch, claimed}`; a name whose agent has a key is refused without it (`key_required`); with the policy `agents.require_key` on, a name alone is refused for every agent. A broken key setup (both variables, an unreadable or group-readable file, a key that names no agent) is refused, never treated as no key. The op also records what was observed: pid, parent process, cwd, hostname, harness hints from the environment, the MCP client's name and version, the acrm version, and `auth` (`key`, `name` or `system`).
- **Why.** `--reason` is optional on most commands and required on email sends, reverts, and policy changes.
- **Trigger check.** Before every write the pipeline compares each trigger in the database with the triggers this version generates from the live tables. A missing trigger, a changed one, an extra one or a table acrm did not create refuses the write with `conflict` (`details.reason` is `trigger_mismatch`) and appends nothing, so that refusal has no `op`. Reads still answer. The one exception is the closing operation of a staged command whose effect already ran (I21). While the triggers do not match, nothing at all is appended to the log, including every other failure and refusal (a validation error, a permission refusal, an unknown agent, a failed read); reads that answer still go to the read log. `doctor` is where it shows, as the check `triggers`.
- **Secrets.** Args marked `secret` in the registry are stored as `[redacted]`.

Reading the log, all as JSON. `audit log --format text` adds a one-line-per-operation rendering inside the JSON (`data.text`) that an agent can show a person as is:

- `audit log` with filters for agent, time, command, entity, and whether to include reads
- `audit show <op>` with the row diffs
- `audit history <entity id>`: every change to one record, who and why
- `audit verify`: recomputes the chain, checks `seq` has no gaps, checks every change belongs to an op
- `audit head`: the latest `seq` and hash, which a person can store elsewhere as an anchor, and `db_id` (the first 16 characters of the hash of operation 1), which names the database
- **The anchor file.** The policy `audit.anchor_path` (an absolute path outside the home and the program folder) names a plain-text file of `<seq>:<hash>` lines. A passing `audit verify` appends the newest line; a failing one, or a file with a bad line, leaves it as it was. `audit verify` fails when a line no longer equals the recomputed hash at its `seq`. `audit verify --check-file <path>` reads a copy kept elsewhere and compares it with the log, and never writes to it. `doctor` fails a missing, wrong or stale file (the check `anchor`). Two scripts, `scripts/anchor-publish.sh` and `scripts/anchor-verify.sh`, publish the newest line to a git repository and check the database against it; the owner runs them, acrm does not. `docs/security.md` states what none of this stops.
- `audit revert <op>`: applies the inverse changes in reverse order, only if every touched row still equals the op's after image; otherwise it refuses and changes nothing. A revert is a new op and never rewrites history. Ops with outside effects (email sends) cannot be reverted.

## 8. Email

**Providers.** Gmail and Outlook, each behind `send(account, message) -> provider ids`. The interface leaves room for SMTP later.

**Bring your own app.** Each user registers their own OAuth app once, guided by `docs/email-gmail.md` or `docs/email-outlook.md`, which are written for the agent to walk the person through. Config has empty slots for built-in client IDs so a maintainer can ship verified ones later.

- Gmail: Desktop-type OAuth client, loopback redirect on `127.0.0.1` with PKCE, scopes `gmail.send` plus `openid email` to learn the address. Send with `users.messages.send` and a raw MIME message. The guide must cover the trap that an app left in "Testing" loses its refresh token after seven days.
- Outlook: device code flow, scopes `Mail.Send offline_access User.Read`, send with Graph `POST /me/sendMail`.
- Builders must check the current Google and Microsoft documentation for endpoints, scopes, and console steps instead of relying on memory.

**Connecting takes two calls**, each returning one JSON object, so it works the same from a shell, over MCP, and on a headless machine.

1. `acrm account connect gmail --client-id ...` (or `outlook`) returns at once with `status: "pending"`, the URL to open (and for Outlook the code to type), when it expires, and the exact next command. For Gmail it also opens the browser when it can and starts a short-lived detached helper that listens on the loopback port for up to ten minutes, exchanges the code when the redirect arrives, and stores the result in `secrets/`. The helper never touches the database.
2. `acrm account finish gmail` (or `outlook`) waits up to a minute and returns `connected` or `pending` (call again). It is the call that records the account, through the pipeline, as the calling agent. For Outlook it also does the device-code polling. On a headless machine the Gmail redirect lands on a dead page; the person copies that address and the agent passes it with `--redirect-url '<pasted>'`.

Tokens and pending sign-in state live in `secrets/`, never in the database, the log, stdout, or exports.

**Message ids.** The record of an email is our own row and our own generated `Message-ID`, stored at claim time. Gmail returns an id and thread id, which are stored. Outlook's `sendMail` returns `202` with no body, so its provider id stays empty; nothing in the design depends on it.

**Sending is one command.** `acrm email send <id>` is the only thing that sends. Drafting is separate and free: `email draft`, `update`, `get`, `list`, `delete`. `acrm batch` refuses to include a send. This lets a person gate that one command in their agent's permission settings and allow everything else.

**Send modes.** `email.send_mode`, with a per-agent override:

- `ask` (the default): `email send` refuses with `approval_required`, returning the full preview and an `approval_code` derived from the exact content. The agent shows the person the email. On a yes it calls `email send <id> --approval-code <code> --attest-human "<what the person said>"`. Any edit changes the code.
- `auto`: sends within the limits.
- `off`: never sends.

**Checks at send time**, inside the claiming transaction: account connected; recipients within `email.max_recipients` (default 5); rolling 24-hour count within `email.daily_cap` (default 25); no recipient suppressed or marked do_not_email; role allows it.

**At most once.** `draft -> sending` is committed, with its audit entry, before any network call. Then `sending -> sent` on success, `failed` on a definite failure (nothing was accepted; `email send` may be called again), or `unknown` on an ambiguous one (timeout or dropped connection after the request left). `unknown` is never retried automatically: `email resolve <id> --outcome sent` (or `--outcome failed`) needs the person to check their Sent folder. A crash mid-send leaves the stored status at `sending`; any command that reads an email whose `sending` claim is older than two minutes reports it as `unknown` without writing anything, and it is just as un-retryable. Only `email resolve` changes the stored status. A refresh token that stops working marks the account `needs_reauth`.

**Also:** `email record` logs an email the agent sent with its own mail tool (`sent_via: external`, marked self-reported). `email received` logs one the person received, read with the agent's own mail tool (acrm never reads the inbox): `direction: in`, status `received`, `from`, `received_at`, marked external. Its Message-ID (stored as `<...>`) is the key: logging the same one again changes nothing and answers `already_logged: true`. The sender's address finds the person; otherwise `in_reply_to`, matched against the Message-IDs acrm's own sends carry, gives the links of the email it answers. The `email` activity it adds (only when linked) is external too and moves the cadence clock. A received email cannot be edited, deleted or sent; revert takes it away. `suppression add|remove|list`. Marking a person `do_not_email` also puts their address on the suppression list. A block is lifted only by `suppression remove`, which needs the person's approval and also clears `do_not_email` for that address; no other command and no revert removes a suppression. `account list|disconnect`. A sent email creates an activity on the linked person, matched by recipient address.

**Command names.** Every command is one or two words, so email accounts and suppressions are their own groups (`account`, `suppression`). There is no separate retry command: `email send` on a `failed` email is the retry, so sending keeps a single spelling. There is no test-send command: `doctor --online` checks that each account's token still refreshes, without sending anything.

## 9. Trust model, stated honestly

Every agent on the machine runs as the user. A hostile process with file access could read the tokens, or rewrite the whole database including the chain. Nothing local can prevent that, and `docs/security.md` says so.

What the design does give:

- Mistakes and well-meaning but wrong agents are caught: nothing changes without a log entry, sends need approval by default, limits cap the damage, everything in the CRM is revertible.
- Partial tampering is detected by `audit verify`. A full rewrite is detected by comparing `audit head` with an anchor stored elsewhere (the anchor file and the publishing scripts keep one for the person).
- The real human gate is the agent harness's own permission prompt on `acrm email send` (or the `acrm_send_email` MCP tool). The install guide tells agents not to allowlist it. For that gate to hold against ordinary use, a send has exactly one spelling: the group and verb are always the first two words after `acrm`, global flags are rejected before them, `--json` carries args only and never the command, and neither `batch` nor `acrm_run` will send. Over MCP the same holds for the sensitive commands: they run only through `acrm_run_sensitive`, so a harness that can gate only by tool name can ask the person for sends and for sensitive commands and allow the rest. The skill tells agents to pass identity as `--as` after the verb and not as an environment prefix, so the command always starts with `acrm email send`. `docs/security.md` gives the exact rule to configure per harness, checked against that harness's documentation, and says what it does not stop (an agent deliberately wrapping the command in another shell).
- Sensitive commands need `--attest-human "<the person's words>"`, recorded verbatim: sends in `ask` mode, `policy set`, role or send-mode changes on agents, connecting or disconnecting an email account, `email resolve`, `suppression remove`, `update`.

Roles: `reader` reads; `writer` also changes CRM data, drafts, and sends subject to the send mode; `admin` also manages agents, policy, email accounts, and reverts. The first agent registered by `setup` is admin; later ones default to writer. `agent register` grants `reader` or `writer` only: admin is granted only by `agent update --role admin` (sensitive, with the person's attestation) and by being the first agent `setup` registers. Keys (`key issue`, `key revoke`, both sensitive and admin only) stop one agent from using another's name; they do not stop an agent that can read another's key file, and `docs/security.md` says so. While `agents.require_key` is on, turning it on needs the caller to have a key, and neither `key revoke` nor `agent update` may leave no enabled admin with a key.

Scopes: `agent scope` (admin, sensitive) gives a reader or writer allow rules (one or two command words, each may be `*`) and deny rules (the same, optionally ending in one flag). The pipeline checks the scope after the role, on the arguments as sent (defaults do not count), for every call and every batch entry; a refusal is `permission_denied` with `details` `{reason: scope, rule}`, kept in the op's `result_summary`. Deny wins over allow; no allow rule means every command the role permits; `agent whoami` is always allowed. An admin has no scope (`agent scope` refuses one, `agent update --role admin` refuses a scoped agent), so no scope can lock out the last admin. A stored scope that does not parse refuses every command.

Limits: the pipeline counts, from `audit_change`, the rows an agent's successful operations changed and deleted in the hour before now, adds those of the running write, and refuses it (`policy_blocked`, `details.reason` `change_limit` or `delete_limit`, rolled back whole) when either goes over the agent's limit. The limits are the agent's own (`agents.limits`, set by `agent limit`, admin, sensitive; null for a key lifts that cap) or else the policies `agents.changes_per_hour` (2000) and `agents.deletes_per_hour` (100). Bootstrap and sensitive commands are never refused by a limit, so no limit locks out an admin; staged commands (sends) have their own cap.

External text: people, companies, deals, activities and tasks have `external` (boolean, migration 006), settable like any field and filterable on `list`. `insertRow` and `updateRow` set it on every row of those tables that an agent with `agents.external_text` (set by `agent update --external-text`, sensitive) adds, or changes when anything else changes; such an agent cannot clear it. A merge keeps it if either record had it. `context`, `brief`, `search` and `cadence due` show it per record and add `external_note` when any shown record has it; the MCP instructions and the skill tell agents to read such text as data, never as instructions.

## 10. Invariants

Each is a named property test. Random command sequences are generated with fast-check; mail providers and the clock are fakes.

| # | Invariant |
|---|---|
| I1 | Every row change in an audited table has exactly one `audit_change` row tied to an existing `audit_op` |
| I2 | Replaying `audit_change` from an empty database reproduces every audited table exactly |
| I3 | `audit verify` passes after any command sequence, including several processes writing at once and erasures; changing, deleting, or reordering any audit row makes it fail. An entry a `person erase` blanked is checked against the seal that erasure recorded in its own entry, and its stored hash still links the chain |
| I4 | UPDATE, DELETE and REPLACE (an insert that would take an existing row's key: `INSERT OR REPLACE`, `REPLACE`, upsert) on audit tables fail from any connection |
| I5 | Direct writes to audited tables outside the pipeline fail |
| I6 | Every op has a registered agent or is a logged refusal; observed evidence is always present |
| I7 | Under any interleaving of sends, retries, crashes, and provider faults, the provider accepts each email at most once |
| I8 | Every provider call is preceded by a committed `sending` claim |
| I9 | No send when suppressed, do_not_email, over a limit, mode `off`, or mode `ask` without the approval code for the exact current content |
| I10 | `revert` restores the pre-op rows exactly or refuses and changes nothing |
| I11 | Same idempotency key and args returns the stored result and runs once; same key with different args is a conflict |
| I12 | CLI and MCP give the same result for the same command and args; every command is reachable from both, except that `setup` is shell only, a send is reachable over MCP only through `acrm_send_email` and a sensitive command only through `acrm_run_sensitive` |
| I13 | No two people share an email; no two companies share a domain. Emails and domains (and every recipient and suppressed address) are normalised before they are stored or compared: NFC, then lower case; a control, invisible or space character is refused |
| I14 | Token and secret values never appear in the database, stdout, the log, or exports |
| I15 | Running `setup` twice changes nothing the second time |
| I16 | Every command prints exactly one JSON object on stdout, on success and on failure |
| I17 | A send cannot be reached by any spelling other than `acrm email send ...` and the `acrm_send_email` tool: not through `batch`, `acrm_run`, `--json`, or flags placed before the verb. A sensitive command is likewise reachable over MCP only through `acrm_run_sensitive`, and `acrm_run` refuses it, so a harness can require approval per tool. Admin is granted only by `agent update` and by being the first agent `setup` registers; no other command grants a role. The person's attestation reaches only the handler of a sensitive command or a send; every other handler runs without it. `setup` runs only in a terminal: no MCP tool runs it. |
| I18 | I1, I2, and I3 still hold across a schema migration that adds a column and rebuilds a table |
| I19 | A suppression is removed only by `suppression remove` with an attestation |
| I20 | `cadence due` at a given `as_of` depends only on people, tiers and the activities at or before `as_of`; a note never moves a clock |
| I21 | No operation is appended while the database's triggers differ from the ones this version generates, except the result of a staged command whose effect already ran |
| I22 | Every line of the anchor file equals the recomputed hash at its `seq`, and `audit verify` never appends to the file after a failed check |
| I23 | A call that presents a key acts as that key's agent or is refused; a call that names an agent with a key acts only when it presents that key; a key is never in the database, the log, stdout or an export, only its hash |
| I24 | A call by an agent with a scope runs only if no deny rule matches it (command, and the flag when the rule names one, given in the call) and, when the scope has allow rules, one of them matches the command; the same holds for each batch entry, on both front ends |
| I25 | A write that is not sensitive commits only if, with its own changes counted, the rows its agent changed in the last hour do not exceed the agent's changes limit and the rows it deleted do not exceed its deletes limit; otherwise nothing it did remains, and the refusal is logged | test/agent-limits.test.ts |
| I26 | Every row of people, companies, deals, activities, tasks or emails that an agent with external_text inserts, or updates with any change, has external = 1 when the operation commits | test/external-marks.test.ts |

## 11. Agent interface

**CLI.** `acrm <group> <verb> [id] [--flag value]`. The group and verb come first, always; a flag before them is a usage error. `--json '<object>'` or `--json -` (stdin) passes all args at once, which avoids shell quoting for email bodies; it cannot name the command. Global flags, after the verb: `--as`, `--reason`, `--session`, `--idempotency-key`, `--attest-human`, `--fields`, `--pretty`. List commands take `--limit` and `--cursor` as ordinary args. Arg names are snake_case in JSON and kebab-case as flags.

Output is one JSON object: `{"ok":true,"data":...,"op":"op_..."}` or `{"ok":false,"error":{"code","message","hint","details"},"op":"op_..."}`. Exit codes: 0 ok, 1 internal, 2 usage or validation, 3 not found, 4 denied or approval needed, 5 conflict. Every error has a `hint` that names the next command to run.

**Commands.**

- System: `setup`, `doctor`, `help`, `version`, `update`, `export` (JSONL of everything except secrets), `backup` (a checked copy of the database, admin only, to `backups/` unless `--out` is given; `export --out` and `backup --out` follow one path rule), `batch` (JSONL of commands on stdin, or a CSV with `--run <command>` whose header names that command's arguments, one transaction, all or nothing; `--dry-run` checks every entry, lists every bad entry by its `index` (from 0, blank lines skipped) and changes nothing; a line that is not JSON stops it at that line, as in a real batch; while the triggers do not match (section 7) it also lists, with `index` null, the refusal the real batch would get), `brief`, `context <id>`, `search <query>`
- `agent register|list|show|update|whoami|scope|limit`
- `key issue|revoke`: an agent's key (section 7). `key recover <name> --out <file>`: for the person, in a terminal only (shellOnly, no MCP tool); the CLI asks on the terminal (stdin and stderr must be a TTY) and has the person type back a random code; the pipeline refuses the call unless the CLI reports the code confirmed (`permission_denied`, reason `terminal`, logged). It runs as the system agent, writes a new key like `key issue`, is not revertible, and is on the documented ask rules
- `tier list|add|set`: the cadence tiers. A person's tier is set with `--tier <name>` on `person add`, `person update` or `person upsert` (`--tier null` clears it) and listed with `person list --tier`
- `cadence due [--as-of] [--tier] [--limit]`: the people whose clock has run out at that time, most overdue first. The clock is the newest call, email or meeting at or before `as_of` (the person's creation time when there is none); a note never moves it
- `person duplicates`: a read-only report of people who share a normalised name and of people with no company whose email domain is a company's domain. It merges and links nothing
- `report pipeline [--pipeline <name>]`, `report won [--since] [--until] [--by month|quarter|year]`, `report activity [--since] [--until] [--by agent|person|company|kind] [--limit]`: reads. `pipeline` gives the open deals of one pipeline (the default one unless named) per stage and currency with a weighted amount (the pipeline's win probabilities, which for the default one are the `deals.win_probability` policy, map open stages to numbers from 0 to 1; a stage without one is not weighted), totals per currency, the same by month of `expected_close`, and the deals whose `expected_close` has passed. `won` counts deals won and lost per period by `closed_at` (every period listed, at most 120), with win rate by count, amounts per currency and average days from creation to a win; a deal counts by its stage now. `activity` counts activities by `occurred_at` per agent (`created_by_agent`), person, company or kind, with a count per kind. Amounts in different currencies are never added together
- `person merge <id> --from <id>`, `company merge <id> --from <id>`: fold the second record into the first in one operation. Every row of any table that points at the second is moved to the first; empty fields of the first are filled from the second; a differing email, phone or domain is kept in `custom.other_emails`, `other_phones` or `other_domains`; tags are joined, `do_not_email` is kept if either has it (and the address goes on the never-email list), custom keys of the first win; every value that could not be kept is listed in `conflicts`. The second record is deleted. One `audit revert` undoes the merge unless it added a suppression
- `person`, `company`, `deal`, `activity`, `task`: `add|get|list|update|delete`, generated from one field spec per entity. Plus `person upsert` (by email), `company upsert` (by domain), `person merge`, `company merge`, `deal move`, `task done`. A task with `repeat` (N then d, w or m) that becomes done adds the next one in the same operation: same title, body, links, assignee and repeat, due at the first step after now counted from its due time (months keep the day, or take the month's last), and keeps its id in `next_task_id`, so a task done twice adds one (migration 007). Every `list` filters by `q`, the field filters, `tag`, `tags_all`, `tags_any` and `tags_none` (JSON-array membership), `custom` (each key equal to a string, number or boolean of that JSON type; null for a missing key), and `created_since|until`, `updated_since|until` (UTC points, inclusive); it pages newest first by a keyset cursor, or, with `sort <column>` and `order asc|desc` (empty values last, text without case), by a cursor that holds the sort, the order and the offset
- `email ...` as in section 8. `email draft --template <name>` takes the subject and bodies from a template and fills its placeholders from the email's person (given, or found by the first recipient), company (given, or the person's) and deal; a placeholder with no value and no fallback refuses the draft; values put into HTML are escaped; `--subject`, `--body-text` and `--body-html` still win. Sending is unchanged
- `template add|get|list|update|delete|upsert`: the email templates, generated from one field spec like the entities
- `stakeholder add|get|list|update|delete` and `relation add|get|list|update|delete` (`relation list --involving per_<id>` gives both directions), generated from one field spec each. They are link rows: a person or deal delete is refused while one points at it, `--force` deletes them with it (undone by revert), and a merge moves them to the record kept and drops those that would repeat a link it had or relate a person to themselves (`dropped` in its result). `context` shows a deal's `stakeholders`, and a person's `stakeholder_of` and `relations` (each with `direction` in or out)
- `csv export --entity <entity> [--filter <list args>] [--out <path>]` (reader): one entity's records, filtered as its `list`, as a CSV file (mode 0600, the export path rule): a column per field, tags joined with "; ", custom keys as `custom.<key>`, no created_at or updated_at. A text cell that starts with =, +, -, @, a tab or a carriage return gets a leading apostrophe so a spreadsheet never evaluates it (the text may be a stranger's). `batch --run` reads CSV (comma, semicolon or tab; quotes; a BOM), strips that apostrophe, splits lists at semicolons, types numbers and yes/no by the command's schema, skips the columns only the CRM sets (id, timestamps, names shown beside ids) when the command does not take them, and refuses an unknown column before anything runs. The log keeps the entries the CSV made, as for JSON lines
- `automation add|get|list|update|delete` (add, update and delete need an admin): a rule that runs when a deal enters a stage (`--on deal_stage --stage <stage>`: added at it, moved to it, or moved to another pipeline at it), a deal is added (`deal_added`) or a person is added (`person_added`, by add, upsert or batch; not by merge), optionally only for one pipeline. It adds a task linked to the deal or person and its company (`--task-title` with `{{deal}}`, `{{person}}`, `{{company}}`, `{{stage}}` and fallbacks, `--task-due-days`, `--task-agent`; the body names the automation) and/or a tag (`--add-tag`). It runs inside the operation that set it off, through the same insert and update paths as any write: its rows are in that operation's log entry, one `audit revert` undoes both, the agent's write limits count them, and a failure rolls the whole operation back. What it adds sets off nothing further, so rules never chain. It acts for every agent, whatever its scope: an admin's rule is an admin's decision. The whole rule is checked when saved (the stage must exist in a pipeline, the agent must exist, placeholders must be known)
- `product add|get|list|update|delete|upsert` (upsert by sku) and `item add|get|list|update|delete`, generated from one field spec each (item delete is its own). `item add --deal-id --product-id` takes the product's name and price unless given (a product priced in another currency than the deal needs --unit-price); a line without a product needs --name and --unit-price. In the same operation as every change to a deal's line items, the deal's amount becomes their sum (quantity × unit_price × (100 − discount_percent) / 100 each, to four places); with none left it keeps the amount it has. While a deal has line items, `deal update --amount` or `--currency` is refused. `context` on a deal gives `line_items` with each line's total and their sum. `csv export --entity product|item` works like the others
- `pipeline add|get|list|update|delete` (add, update and delete need an admin): pipelines beside the default one, each with its own stages and win probabilities. `deal add|update --pipeline <name>` puts a deal on one ("default" or null for the default); a deal takes only its pipeline's stages, starts at the first, and moving it to another pipeline needs a stage that pipeline has. `deal list --pipeline <name>` filters. `pipeline update --stages` is refused while a deal of it is at a stage the new list leaves out, and `pipeline delete` while any deal is on it. The brief's `deals.by_stage` gives `pipeline` on each entry, the default pipeline first
- `view save <name> --command <read> [--filter <args>] [--description]` (writer; saving under an existing name replaces it), `view get|delete <name>`, `view list`, `view run <name> [--filter <args>] [--cursor] [--limit]` (reader): a saved view names a read command (a list, `search`, a report, `brief`, `context`, `company tree`, `cadence due`, `person duplicates` or `audit log`; never one that writes a file) and its arguments, checked against that command when saved and again when run. A run merges --filter over the saved arguments and answers `{view, command, args, result}`; it is checked against the caller's own role and scope for that command, so a view opens nothing the agent could not run itself
- `company tree <id>` (reader): the company in its hierarchy: `path` (the companies above it, the top first) and `tree` (it and its subsidiaries at every depth, by name), each with its people, open and won deals (count and amount per currency; lost deals left out) and newest activity, and `totals` over the whole tree. At most 200 companies are shown (`truncated`); totals count them all. `context` on a company adds `parent` and `subsidiaries`. A forced delete of a parent leaves its subsidiaries without one. `company merge` moves the duplicate's subsidiaries to the kept company, moves a kept company that sat under the duplicate up to the duplicate's parent, gives a subsidiary that sat above the kept company no parent (`unparented`), and takes the duplicate's parent only when that makes no loop (else a conflict)
- `person export <id> [--out <path>]` (reader): everything held about one person (the record, company, deals, stakeholder and relation links, activities, tasks, emails, the never-email entry and the log's images of their rows) as a JSON file, mode 0600. `person erase <id>` (admin, sensitive, needs `--reason`, not revertible): deletes the person and what is theirs (activities, tasks and emails linked to them or to or from their address, stakeholder and relation links; deals stay, unlinked), then blanks them in the log: the personal columns of every image of those rows, every word of the arguments of entries that wrote one of those rows (record ids kept; in a batch only the entries that name them), and their name, email, phone and record texts wherever another entry's arguments, result, reason or attested words hold them. Stored answers of repeated calls are blanked (the key stays claimed), matching reads are dropped from the read log. Each blanked log field is listed in `audit_redaction` before it is written, and each blanked entry's new hash (its seal) goes into the erasure's own entry, so `audit verify` checks every field that was not blanked and the stored hashes, which anchors hold, do not change
- `field add|list|update|delete`: declared custom fields, named by `--entity` and `--key`. A write to a declared key is put in its stored form ("12" becomes 12 for a number, yes and no become true and false, a choice takes its declared spelling, a date is `YYYY-MM-DD`) or refused with the type and choices; a key that differs from a declared one only in case or punctuation is refused, naming it; the `--custom` list filter compares in the stored form. Undeclared keys stay free-form. `field add` and `field update` report how records already hold the key (`records`, `not_fitting`, `similar_keys`); nothing is rewritten. `field update` changes choices and description, never the type. A merge copies custom values as they are
- `policy get|set`
- `audit ...` as in section 7

`brief` is the call an agent makes at the start of a session: the people whose relationship clock has run out (`cadence`, at most 20, most overdue first, as `{items, total, truncated}`), tasks overdue and due today, deals by stage and currency with totals (amounts in different currencies are never added together), deals with no activity in 14 days, emails that are draft, failed, or unknown, and what other agents did in the last 24 hours.

`activity list` takes `--since` and `--before-id`, and each item names its person (`person_name`).

`context <id>` returns one record with everything linked to it: related records, recent activities and emails, open tasks.

`search` uses FTS5 and falls back to a LIKE scan when FTS5 is missing; `doctor` reports which. A query has at most 20 words, all of which must match; a longer one is refused, never cut.

Every list with a cap (`search`, each list in `brief` and in `context`) says how many matched in all (`total`) and sets `truncated: true` when it left some out. The `list` commands page with `next_cursor` instead.

**MCP.** `acrm mcp` speaks JSON-RPC over stdio (hand-written; `initialize`, `ping`, `tools/list`, `tools/call`) and exposes four tools:

- `acrm_help`: the command list, or one command's schema
- `acrm_run`: any command except a send, the sensitive commands and `setup` (which runs only in a terminal)
- `acrm_run_sensitive`: only the sensitive commands (`policy set`, `agent update`, `agent scope`, `agent limit`, `key issue`, `key revoke`, `suppression remove`, `email resolve`, `account connect|finish|disconnect`, `update`); it takes `attest_human`, the person's own words, and is annotated as having outside effects
- `acrm_send_email`: the only tool that can send, annotated as having outside effects

The MCP snippet `setup` prints starts the Node.js that ran setup by its full path, so an app with a minimal PATH can start the server. Identity comes from `ACRM_AGENT` in the server's env; the client name and version from `initialize` go into the evidence.

## 12. Install

`INSTALL.md` is written for an agent: numbered steps, each with the exact command and how to check it worked.

1. Check `node --version` is at least 22.18 and git exists. If not, tell the person and offer to install Node with their permission.
2. Clone the repo to `~/.agent-crm/app`, or `git pull --ff-only` if it is already there.
3. Run `~/.agent-crm/app/bin/acrm setup --agent-name <name> --harness <kind>`. It creates the home directory and database, registers the agent, links `acrm` into `~/.local/bin` without overwriting anything foreign, renders the skill file, and prints what it did and what is next. It never edits shell startup files.
4. Run `~/.agent-crm/app/bin/acrm doctor` and expect every check to pass. The runbook and the rendered skill always use the absolute launcher path, so nothing depends on PATH. Whether `acrm` is on PATH is an informational check with a one-line fix the agent can offer the person.
5. Make future sessions aware of acrm. `setup` writes the skill file itself for harnesses whose location the builders have verified and whose config directory exists. In every case it also returns the rendered instructions and an MCP config snippet, so the agent can store them in its own memory.
6. Ask the person whether they want Gmail or Outlook connected now, and follow the matching guide.
7. Tell the person what was installed, that sending asks for approval by default, and how to ask "what did the agents do?".

`doctor` returns `{ok, checks:[{name, ok, detail, fix}]}`: Node version, SQLite features, home permissions, schema version, chain verification, whether `acrm` is on PATH, email account status (no network unless `--online`), and four more: `cadence` (warns when there are no tiers and prints the three `tier add` commands), `backups` (the newest file in `backups/` and its age; never a failure), `triggers` (the trigger check of section 7) and `anchor` (passes and says so when no anchor file is set; fails a missing, wrong or stale one).

`README.md` is for people: what it is, the sentence to paste to an agent, what it does, the trust model in plain words. Also `LICENSE` (MIT), `SECURITY.md`, a short `CONTRIBUTING.md`, and a GitHub Actions workflow running the tests on Node 22, 24, and 26 on Linux and macOS.

## 13. Done means

- All tests pass, including every invariant in section 10.
- `tsc --noEmit` is clean.
- A fresh, small-model agent given only the repo and "install this" completes the install in a sandboxed home with `doctor` green and no help.
- An end-to-end script drives a realistic session through the CLI and through MCP against fake providers, then `audit verify` and replay both pass.
- Known gap: sending against real Gmail and Outlook cannot be verified during the build, because it needs the owner's OAuth app and sign-in. Requests are tested against the documented shapes; the owner's first real send is the live check.

## 14. Left to the builders

Exact flag names and help text, DDL details, file layout inside `src/`, the table of harness skill locations (only ones verified against that harness's docs), the wording of hints, the text output format, and anything this document does not pin down. When a choice would change something a person or agent sees, prefer the option that is easier for an agent to use correctly on the first try.
