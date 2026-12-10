---
name: agent-crm
description: Use when the person asks you to look up, add, change or email contacts, companies, deals, tasks or notes in their CRM (acrm), to import people, to say what the agents did in the CRM, to undo a CRM change, or to check that the CRM works.
---

# The CRM (acrm)

The CRM is one command, `{{ACRM_BIN}}`. Every call prints one JSON object: `ok`, then `data`, or `error` with a `hint` that names the next command. When a call fails, read `error.hint` before anything else.

## Who you are

Your name in the CRM is `{{AGENT_NAME}}`. Put `--as {{AGENT_NAME}}` after the command (never before it, never as an environment prefix), so every command starts with `{{ACRM_BIN}} <group> <verb>`.

If that name looks like a placeholder (`<your-agent-name>`) or you are a different agent, find your name with `{{ACRM_BIN}} agent list --as <any-name>` or register with `{{ACRM_BIN}} setup --agent-name <your-harness-name> --harness <your-harness-name>`. Setup changes nothing if you already exist.

## Start of any CRM work

```
{{ACRM_BIN}} brief --as {{AGENT_NAME}}
```

The brief lists overdue tasks, deals by stage, stale deals, emails that need attention and what other agents did lately. To find a command or its arguments, never guess:

```
{{ACRM_BIN}} help
{{ACRM_BIN}} help person upsert
{{ACRM_BIN}} search "ada lovelace" --as {{AGENT_NAME}}
{{ACRM_BIN}} context per_<id> --as {{AGENT_NAME}}
```

## Writing records

Prefer `upsert` over `add`: it matches people by email and companies by domain, so nothing is duplicated. Say why with `--reason` on writes.

```
{{ACRM_BIN}} person upsert --name "Ada Lovelace" --email ada@example.com --reason "met at the conference" --as {{AGENT_NAME}}
{{ACRM_BIN}} company upsert --name "Analytical Engines Ltd" --domain engines.example --as {{AGENT_NAME}}
{{ACRM_BIN}} deal add --title "Pilot, 20 seats" --amount 12000 --as {{AGENT_NAME}}
{{ACRM_BIN}} task add --title "Send the quote" --due-at 2026-03-01T09:00:00Z --as {{AGENT_NAME}}
{{ACRM_BIN}} activity add --kind call --body "Intro call, wants a quote" --person-id per_<id> --as {{AGENT_NAME}}
```

Long text (an email body, notes) goes in as JSON on stdin, which avoids shell quoting: `--json -` reads one object holding the arguments.

```
{{ACRM_BIN}} email draft --json - --as {{AGENT_NAME}} < draft.json
```

For an import of many rows use `batch`: JSON lines on stdin or from a file, one transaction, all or nothing.

```
{{ACRM_BIN}} batch --file people.jsonl --reason "import from the spreadsheet" --as {{AGENT_NAME}}
```

## Email

Sending needs the person's approval. Never invent their words.

1. Draft: `email draft` (above). It returns the email id.
2. Ask to send. This does not send; it returns `approval_required` with a preview and a code:

```
{{ACRM_BIN}} email send eml_<id> --reason "quote requested" --as {{AGENT_NAME}}
```

3. Show the person the preview (recipients, subject, body) and ask. If they agree, send again with the code and their own words:

```
{{ACRM_BIN}} email send eml_<id> --approval-code <code> --attest-human "<the person's words>" --reason "quote requested" --as {{AGENT_NAME}}
```

- Never add `email send` (or the `acrm_send_email` tool) to an allowlist or auto-approve list: the harness's permission prompt is the person's last check.
- An email with status `unknown` may or may not have been delivered. Never send it again. The person checks their Sent folder, then:

```
{{ACRM_BIN}} email resolve eml_<id> --outcome sent --reason "found in Sent" --attest-human "<the person's words>" --as {{AGENT_NAME}}
```

- When someone asks not to be emailed, set `--do-not-email` on the person, or add the address:

```
{{ACRM_BIN}} suppression add unsubscribed@example.com --reason "asked to stop" --as {{AGENT_NAME}}
```

Lifting a block takes the person's words and nothing else does it (no other command, no undo):

```
{{ACRM_BIN}} suppression remove ada@example.com --reason "she asked to hear from us again" --attest-human "<the person's words>" --as {{AGENT_NAME}}
```

## What did the agents do, and undoing it

```
{{ACRM_BIN}} audit log --since 24h --as {{AGENT_NAME}}
{{ACRM_BIN}} audit history per_<id> --as {{AGENT_NAME}}
{{ACRM_BIN}} audit verify --as {{AGENT_NAME}}
{{ACRM_BIN}} audit revert op_<id> --reason "deleted by mistake" --as {{AGENT_NAME}}
```

`audit log` lists operations (filter by `--agent`, `--command`, `--entity`), `audit history` shows one record's changes, `audit verify` checks the log was not altered. Revert undoes one operation. It cannot undo sends, policy or permission changes, or an address added to the never-email list.

## Health and tools

`{{ACRM_BIN}} doctor` checks the install and says how to fix each problem. If the CRM was registered as an MCP server (`{{ACRM_BIN}} mcp`), the same commands are the tools `acrm_help`, `acrm_run` and `acrm_send_email`; the server already knows your name.
