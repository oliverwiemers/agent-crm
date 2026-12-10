# Security model

This page is for a person deciding whether to trust acrm with their contacts and their mailbox. It says what acrm does to protect you and, just as plainly, what it cannot do. If you only read one part, read "What acrm cannot stop".

## The short version

acrm runs on your computer, as you. Every AI agent you let use it also runs as you. Nothing on one machine can reliably keep a program that runs as you from reading your files, so acrm does not pretend to. What it does is make sure that honest mistakes and agents that go too far leave a trail you can read, can be undone, and cannot send an email without you.

- Nothing in the CRM changes without a log entry that says which agent did it, when, and why.
- Emails are not sent until you approve the exact text, unless you turn that off.
- Anything an agent did to your data can be undone, except sending email.
- Your Gmail or Outlook sign-in stays in a folder only your user can read, never in the database or the log.
- Tampering with the log is detected, with one limit explained below: someone who rewrites the whole log and database cannot be caught by the software alone.

The real gate in front of "send an email" is your agent's own permission prompt, not acrm. That is the most important setting on this page.

## Agents, names and roles

Every command is run by an agent that has a name in the CRM, and the name is written next to everything it does. Each agent has one of three roles:

- reader: can look at everything and change nothing.
- writer: can also add, change and delete CRM records, write email drafts, record emails, add addresses to the never-email list, and send email subject to the sending mode below.
- admin: can also register and change agents, change policies and sending limits, connect and disconnect email accounts, undo operations, export all data, and update acrm.

The first agent registered on a machine is the admin. Any later agent that registers itself with `setup` becomes a writer.

Two things you should know about this:

- Any program on the machine that can run `acrm` can register itself with `setup`. There is no password or key. The role it gets is writer.
- An agent says who it is with `--as <name>`, and acrm believes it if the name exists. An agent can therefore claim another agent's name, including the admin's. acrm also records what it can observe (the process, the folder, the host, the harness) next to the claimed name, which helps you spot a mismatch afterwards, but it does not stop it.

So roles protect you from mistakes and from an agent wandering outside its job. They do not protect you from an agent that is trying to get around them. The commands that matter most (below) are guarded by your agent's permission prompt, not by roles.

## The audit log

Every command is logged, whether it worked or not: bad arguments, permission denied, refused sends and calls from unknown names all appear. The only commands not logged are `help`, `version` and `doctor`, because they must work before any database exists.

- Every change to a record is logged with the whole row before and after (a "before image" and an "after image"), written by the database itself, so a command cannot forget to log. A write to the CRM tables that does not go through acrm's own code fails.
- The log can only be added to. The database refuses to update or delete a log row.
- The log is chained: each entry stores a fingerprint (a SHA-256 hash) of itself and of the entry before it. The fingerprint covers the values as stored, so changing, deleting or reordering any entry in the middle breaks every fingerprint after it.
- The log is never pruned.
- Secrets passed as arguments (a client secret, for example) are stored as `[redacted]`.
- The person's words given with `--attest-human` are stored word for word.

`acrm audit verify` recomputes the whole chain, checks that no entry is missing, and rebuilds the data from the log alone in a scratch database to compare it with the live data. If anyone edited, deleted or reordered anything inside the log, or changed the data without a log entry, `audit verify` reports it.

What `audit verify` cannot detect on its own:

- Cutting off the end of the log: deleting the last operations together with their changes leaves a shorter log that is still a valid chain.
- Appending forged operations at the end, by someone who can compute the fingerprints.
- Rewriting the whole log and database consistently, from the first entry on.

The fix is an anchor: a copy of the newest fingerprint kept somewhere the agents cannot write. The newest fingerprint is what `audit head` prints, with its position in the log (`seq`). To make an anchor, run these two commands and note the `seq` and `hash` from the first and the `op` from the second:

```
~/.agent-crm/app/bin/acrm audit head --as <name>
~/.agent-crm/app/bin/acrm audit log --limit 1 --as <name>
```

Keep the three values outside the reach of your agents: in a notes app, on paper, in an email to yourself, or in a git repository that you push to from a different account. Later, run `acrm audit show <op>` for the same `op`. Its `hash` must be exactly the one you wrote down. If it differs, or the operation is gone, the log was rewritten after your anchor. Anchoring once a week is plenty. An anchor held in a file on the same machine, where an agent can write, gives no protection.

Reads are logged separately. A successful read (a `get`, `list`, `search`, `brief`) goes into a second table. It is not chained, so it can be cut short without breaking `audit verify`, and old reads are deleted after the number of days in the policy `audit.read_retention_days` (90 by default). Writes, failures and refusals stay for good. `audit log --include-reads` shows both.

## Email

Sending is one command, `acrm email send <id>`, and one MCP tool, `acrm_send_email`. Nothing else can send: not `batch`, not the general `acrm_run` tool, not `--json`, and a flag in front of the command is refused. That single spelling is what lets your agent's permission prompt guard it.

The sending mode is the policy `email.send_mode`, which an admin can override for one agent with `acrm agent update <name> --email-send <mode>`:

- `ask` (the default): the first `email send` does not send. It refuses with `approval_required` and returns a preview and an approval code. The agent must show you the email and, if you agree, call `email send` again with the code and your words in `--attest-human`. The code is computed from the exact content: the email id, the sending address and account, every recipient (to, cc and bcc), the subject, and the text and HTML bodies. Change any of them and the code changes, so an approval for one text cannot be used for another.
- `auto`: the email is sent at once, within the limits.
- `off`: nothing is sent.

Checked at the moment of sending, whatever the mode: the account is connected, the number of recipients is at most `email.max_recipients` (5 by default), the number of emails sent in the last 24 hours is at most `email.daily_cap` (25 by default), no recipient is on the never-email list or marked `do_not_email`, and the agent's role allows it. These limits are acrm's own; Gmail and Outlook apply their own on top.

At most once. Before anything leaves your computer, the email is marked `sending` and that is saved in the log. Then the provider is called. The result is `sent` (accepted), `failed` (the provider clearly refused, nothing went out, and `email send` may be called again), or `unknown` (the answer was lost: a timeout or a dropped connection after the request left, or acrm itself stopped). `unknown` means the email may or may not have been delivered. acrm never sends an `unknown` email again by itself and refuses to. You check your Sent folder, then tell acrm what you found with `acrm email resolve <id> --outcome sent` or `--outcome failed` and your words. An email whose send started more than two minutes ago and never finished is shown as `unknown` as well.

The never-email list. When someone asks not to be emailed, an agent adds the address with `suppression add`, or marks the person `do_not_email`, which also adds their address to the list. A listed address can never be a recipient. Only `suppression remove`, which needs a person's words in `--attest-human`, lifts it, and it clears `do_not_email` for that address too. No other command does, and undoing an operation cannot.

`email record` logs an email that an agent sent with some other tool, so the CRM knows about it. It is marked as self-reported and acrm cannot vouch for it: acrm did not send it.

## What "attested by a human" means

Some commands need `--attest-human "<the person's words>"`: sending in `ask` mode, `policy set`, changing an agent's role or sending mode (`agent update`), connecting, finishing and disconnecting an email account, `email resolve`, and `suppression remove`. acrm records those words verbatim in the log.

That is a record, not proof. It is whatever text the agent typed, and acrm cannot know whether a person said it. An agent that invents approval is not stopped by the software; it is caught by you reading the log, where the claimed words are next to the command. This is why the permission prompt of your agent matters: it is the only place where a person really has to click.

## Undo

`acrm audit revert <op>` undoes one operation by applying its inverse as a new operation. History is never rewritten: the undo is itself in the log. It works only if every row the operation touched still has the values the operation left, so a later change blocks it, and it then changes nothing.

It refuses to undo:

- email sends and anything else that had an effect outside acrm;
- policy changes and permission changes (`policy set`, `agent update`), because the person's attestation cannot be replayed;
- agent registration;
- any operation that added an address to the never-email list;
- failed operations, and operations made under an older database layout.

Deleting a record removes it from the tables but keeps its before image in the log, so a delete can be undone.

## Where secrets live

Your Gmail or Outlook sign-in tokens are kept in `~/.agent-crm/secrets/`. The folder is readable only by your user (mode 0700) and each file is mode 0600. They are never written to the database, the log, `export`, or any command's output. A few things are not secret and are stored in the database: the address, the provider and the client id.

Two honest limits. First, any program running as you can read that folder. Second, the home folder `~/.agent-crm`, the database `crm.db` with all your contacts and the `backups/` and `exports/` folders are created readable by your user only (modes 0700 and 0600). A folder or database that already existed with wider access, for example because it was created by `mkdir` without a mode before `setup` ran, is left as it is: `acrm doctor` warns about it and gives the `chmod 700` and `chmod 600` commands that fix it.

The environment variable `ACRM_DEV_ENDPOINTS` redirects the provider requests to a test server. It exists only for acrm's own tests. `acrm doctor` warns when it is set; if you did not set it, unset it.

acrm contacts the network only to talk to Google or Microsoft when you connect, refresh or use a mailbox, and to run `git pull` when you ask for `acrm update`. There is no telemetry.

## The permission rules to set in your agent

The rule that decides whether an email goes out is the approval in your agent's own permission system. Set it so that the commands below always stop and ask you, and so that nothing allows them. This section uses Claude Code's rule syntax, checked against its documentation ([permissions](https://code.claude.com/docs/en/permissions), [settings files](https://code.claude.com/docs/en/settings)) on 2026-12-10.

Facts from those pages that the rules rely on: rules are checked in the order deny, then ask, then allow, and the first match decides; a Bash rule `Bash(acrm email send *)` matches the command text starting `acrm email send` (the space before `*` matters, and the bare command matches too); a rule matches the text as written, so the same program called by another path needs its own rule; and leading variable assignments such as `ACRM_AGENT=x acrm ...` do not hide the command from an `ask` rule. For an MCP tool the rule is `mcp__<server>__<tool>`; setup registers the server under the name `acrm`, so the send tool is `mcp__acrm__acrm_send_email`.

Put this in `~/.claude/settings.json` (user settings; Claude Code reloads it without a restart). Settings files are strict JSON. Replace `/home/you` with the real home directory; the file shows the three ways an agent writes the launcher: `acrm` (when it is on PATH), `~/.agent-crm/app/bin/acrm` (as `INSTALL.md` writes it) and the full absolute path (as the installed skill writes it).

```json
{
  "permissions": {
    "ask": [
      "Bash(acrm email send *)",
      "Bash(acrm email resolve *)",
      "Bash(acrm suppression remove *)",
      "Bash(acrm policy set *)",
      "Bash(acrm agent update *)",
      "Bash(acrm account connect *)",
      "Bash(acrm account finish *)",
      "Bash(acrm account disconnect *)",
      "Bash(acrm audit revert *)",
      "Bash(~/.agent-crm/app/bin/acrm email send *)",
      "Bash(~/.agent-crm/app/bin/acrm email resolve *)",
      "Bash(~/.agent-crm/app/bin/acrm suppression remove *)",
      "Bash(~/.agent-crm/app/bin/acrm policy set *)",
      "Bash(~/.agent-crm/app/bin/acrm agent update *)",
      "Bash(~/.agent-crm/app/bin/acrm account connect *)",
      "Bash(~/.agent-crm/app/bin/acrm account finish *)",
      "Bash(~/.agent-crm/app/bin/acrm account disconnect *)",
      "Bash(~/.agent-crm/app/bin/acrm audit revert *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm email send *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm email resolve *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm suppression remove *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm policy set *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm agent update *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm account connect *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm account finish *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm account disconnect *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm audit revert *)",
      "mcp__acrm__acrm_send_email"
    ],
    "allow": [
      "Bash(acrm brief *)",
      "Bash(acrm context *)",
      "Bash(acrm search *)",
      "Bash(acrm person *)",
      "Bash(acrm company *)",
      "Bash(acrm deal *)",
      "Bash(acrm activity *)",
      "Bash(acrm task *)",
      "Bash(acrm email draft *)",
      "Bash(acrm email get *)",
      "Bash(acrm email list *)",
      "Bash(acrm email update *)",
      "Bash(acrm audit log *)",
      "Bash(acrm audit show *)",
      "Bash(acrm audit history *)",
      "Bash(acrm audit head *)",
      "Bash(acrm audit verify *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm brief *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm context *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm search *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm person *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm company *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm deal *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm activity *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm task *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm email draft *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm email get *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm email list *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm email update *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm audit log *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm audit show *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm audit history *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm audit head *)",
      "Bash(/home/you/.agent-crm/app/bin/acrm audit verify *)",
      "mcp__acrm__acrm_help",
      "mcp__acrm__acrm_run"
    ]
  }
}
```

How to read it:

- The `ask` list is the important half. It names every command that needs the person: sending, settling an unknown send, lifting a block on an address, changing policy or agent permissions, connecting or disconnecting a mailbox, and undoing an operation. It also names the send tool of the MCP server.
- The `allow` list is optional comfort: ordinary CRM work without a prompt each time. It is deliberately narrow, with each command group named. Do not replace it with `Bash(acrm *)` or `Bash(/home/you/.agent-crm/app/bin/acrm *)`. A blanket allow for acrm lets an agent run every command without asking, and it leaves the approval step standing only if the `ask` rules happen to match how the command was written. A different spelling (another path to the same launcher, a symbolic link such as `~/.local/bin/acrm`, a copy of the folder) would slip past them, and the email would go out with no prompt. With the narrow list, a command that matches no rule simply asks. A blanket allow for the MCP server (`mcp__acrm`) has the same flaw for `acrm_send_email`.
- Add `Bash(.../acrm update *)` or `export` to `ask` as well if you want to approve those yourself; they are not in the list above only to keep it short.

What these rules do not stop. Claude Code's documentation says that a Bash `ask` or `deny` rule covers the invocation the agent usually produces and is not a security boundary: it does not match the same program run in another form, for example inside `sh -c '...'` or `bash -c '...'`, or by a script the agent wrote first. An agent that is set on sending can also run `node ~/.agent-crm/app/src/cli.ts email send ...` directly, which no rule written for `acrm` matches, or call Gmail itself if it can read your sign-in. For protection that does not depend on the text of a command, Claude Code's documentation points to its [sandboxing](https://code.claude.com/docs/en/sandboxing). The rules guard against the normal case, an agent following its instructions. They do not guard against a hostile one.

Other agents. acrm's skill file tells every agent never to allowlist `email send` or the send tool. If your agent is not Claude Code, set the same thing in its permission system: a prompt on every command that starts `email send` (and on the other commands in the `ask` list), and on the MCP tool `acrm_send_email`. As an example, Codex has command rules ([documentation](https://learn.chatgpt.com/docs/agent-configuration/rules), checked on 2026-12-10, marked there as experimental) in `~/.codex/rules/default.rules`. A rule that matches the beginning of a command and makes Codex prompt looks like this, and the page says that when several rules match, the strictest decision wins:

```
prefix_rule(
    pattern = ["/home/you/.agent-crm/app/bin/acrm", "email", "send"],
    decision = "prompt",
    justification = "Sending email always needs the person's approval",
)
```

That page also says Codex splits simple shell lines such as `a && b` and checks each part, and treats complex scripts as one command. We have not run Codex to confirm this exact rule. After setting any rule, test it: ask the agent to send a draft email and check that the prompt appears before the approval code is used. If your agent has no way to prompt on one command, set the policy `email.send_mode` to `off` and send mail yourself.

## What acrm cannot stop

- A program running as you can read the sign-in tokens in `~/.agent-crm/secrets/` and use them to send mail directly through Gmail or Outlook, without acrm and without a log entry.
- A program running as you can rewrite the whole database, including the log, from the first entry on. If it also keeps its own fingerprints consistent, `audit verify` passes. Only an anchor you kept elsewhere (see "The audit log") exposes it, and only for what happened before the anchor was taken.
- An agent can claim any name, register itself as a new writer, and write whatever words it likes into `--attest-human`. The log shows it afterwards; the software does not prevent it.
- An agent can run the send command in a way your permission rules do not match (a wrapper shell, a script, a direct `node` call).
- Anyone who can read your files can read your contacts. The data is not encrypted.
- acrm cannot unsend an email, and cannot tell whether a provider that said "accepted" delivered it.
- Search uses SQLite's full-text index when the SQLite that comes with your Node.js has it. If it does not (`acrm doctor` reports this in the `sqlite` item), search falls back to plain substring matching, which still finds records but is less precise at ranking and matching word parts.
- Sending through real Gmail and Outlook is covered by tests against simulated providers. It has not yet been confirmed against the live services.

Report a vulnerability as described in [SECURITY.md](../SECURITY.md).
