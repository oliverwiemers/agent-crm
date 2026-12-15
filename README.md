<img src="assets/icon.svg" width="64" height="64" alt="">

# agent-crm

agent-crm is a small CRM (a place to keep your contacts, companies, deals, tasks and notes) with no screen at all. It is used only by AI agents, through a command called `acrm`. You tell your agent what you want in plain words, such as "add Ada Lovelace from Analytical Engines and remind me to send her a quote on Friday", and the agent does it. Everything lives in one file on your own computer, and everything an agent does is written to a log you can read. It is free, open source and has no accounts, servers or tracking.

## Install

Paste this to your AI coding agent (Claude Code, Codex, Gemini CLI, Hermes and similar):

> Install https://github.com/oliverwiemers/agent-crm and set it up for me. Follow INSTALL.md in the repository.

The agent reads [INSTALL.md](INSTALL.md), installs everything under `~/.agent-crm`, checks that it works, and tells you what it did. It asks you only two things: whether you want to connect an email account, and, if Node.js or git is missing on your computer, whether it may install them.

## What your agents can do with it

- Keep people, companies, deals, tasks (repeating ones too) and notes, and find them again by name, tags, custom fields, dates or words in a note, sorted any way you like. Declare a custom field (text, number, date, choice, yes/no) and every agent writes it the same way. Put several people on a deal with their part in it (champion, signer, ...), and note who reports to or introduced whom. Put subsidiaries under their parent company and see people and deal sums over the whole group.
- Save a question you ask often ("open deals that went quiet") as a view and run it by name.
- Start each session with a short brief: which people are due a call, email or meeting (you give each person a tier, such as every 3, 7 or 30 days), what is overdue, which deals have gone quiet, which emails need attention, what the other agents did.
- Import a list of contacts from a spreadsheet's CSV in one step, all or nothing, and export people, companies, deals or tasks to a CSV that opens in a spreadsheet.
- Set simple rules, such as "when a deal enters proposal, add a follow-up task in 3 days"; they run inside the change that set them off and are logged and undone with it.
- Keep a price list and put products on a deal as line items, with quantity and discount; the deal's value is their sum.
- Run more than one pipeline (sales, partnerships, hiring), each with its own stages. Report on a pipeline (open value per stage, weighted by the win odds you set), on deals won and lost per month, and on calls, emails and meetings per agent or person.
- Draft emails for you, from your own templates with names and companies filled in if you like, and send them from your own Gmail or Outlook address once you have connected it (see below). Replies an agent reads in your inbox can be logged too, each once, so they count as contact.
- Report people who look like duplicates, merge two records into one (a merge can be undone), and make a checked copy of the database when you ask.
- Answer privacy requests: give a person everything stored about them as a file, or erase them, from the records and from the log, while the log still checks out.
- Tell you what happened: who changed what, when and why.
- Undo most changes they made (not a sent email, a policy or permission change, or an address added to the never-email list).

## How sending email works

Connecting Gmail or Outlook is optional. Your agent walks you through it with [the Gmail guide](docs/email-gmail.md) or [the Outlook guide](docs/email-outlook.md); it takes about ten to fifteen minutes because you create your own small app in Google's or Microsoft's console. acrm asks only for permission to send. It cannot read your mailbox.

By default, no email goes out without you. The agent drafts it, shows you the recipients, subject and text, and sends only after you say yes. If a single word of the email changes after you said yes, the approval no longer counts. By default it sends at most 25 emails in any 24 hours and at most 5 recipients per email (you can change both), and anyone you mark as "do not email" can never be emailed. If the connection drops while an email is going out, acrm marks it as unknown instead of trying again, so nobody gets it twice, and asks you to look in your Sent folder.

Important: also set your agent's own permission prompt so that it asks you before every send. [docs/security.md](docs/security.md) has the exact rules for Claude Code.

## How to check what the agents did

Ask your agent: "What did the agents do in the CRM in the last day?" It runs `acrm audit log` and tells you. For one record, ask "who changed Ada's phone number?". To check that nobody tampered with the log, ask it to run `acrm audit verify`. To undo something, ask it to revert that operation.

## Can you trust it?

1. Every agent that uses acrm runs as you, so a hostile program on your computer could read your files and your email sign-in, and acrm cannot prevent that.
2. What acrm does is make honest mistakes and overreaching agents visible and reversible: nothing changes without a log entry that names the agent, and most changes can be undone; the exceptions are a sent email, policy and permission changes, and a few more (see the security page).
3. The log is chained with fingerprints, so editing or deleting anything in the middle is detected; cutting off the end or rewriting everything is detected only if you keep a copy of the latest fingerprint somewhere the agents cannot write. To help with that, acrm can save these fingerprints for you in a file outside its own folder each time the log is checked and found good; that guards against forgetting, but a program running as you can still change that file. One small script can also publish them to a git repository that you keep elsewhere, and a second checks that published copy. [docs/security.md](docs/security.md) says what each of these catches and what it does not.
4. Each agent can be given its own key and a scope. An agent with a key cannot be talked into acting under another agent's name, for example by an email it reads, and a scope limits which commands it may run at all (no deletes, no email, no deals); both are refused and logged. A limit on how many records each agent may change and delete in an hour stops one that runs away. Records written from an email or a web page are marked as text from outside, so the next agent that reads them knows a stranger wrote it. A key does not stop an agent that can read another agent's key file, so the security page says where to keep them.
5. The words an agent records as "what you said" are only a record, not proof; an agent that lies is caught by you reading the log, not by the software.
6. Your email sign-in is stored in a folder only your user can read, never in the database or the log, and acrm contacts nobody except Google or Microsoft when you use email or run `doctor --online` (which checks the email sign-in), and, when you ask it to update, whatever repository the app folder's git `origin` remote points at (normally the one it was installed from).

Read [docs/security.md](docs/security.md) for the full list of what acrm does and does not stop.

## Known limitation

Sending through real Gmail and Outlook is covered by tests against simulated providers. It has not yet been confirmed against the live services, so treat your first real send as the final test. [docs/first-live-send.md](docs/first-live-send.md) is the checklist for it.

## Requirements

- macOS or Linux (on Windows, use WSL).
- Node.js 22.18 or newer, and git. Nothing else: no packages to install, nothing to build.
- An AI agent that can run shell commands. A chat app without a shell can use the CRM through its built-in server, described in INSTALL.md.

## Documentation

- [INSTALL.md](INSTALL.md): the steps your agent follows to install and set up acrm.
- [docs/security.md](docs/security.md): what acrm protects, what it cannot stop, and the permission rules to set in your agent.
- [docs/email-gmail.md](docs/email-gmail.md): connecting a Gmail address.
- [docs/email-outlook.md](docs/email-outlook.md): connecting an Outlook address.
- [docs/first-live-send.md](docs/first-live-send.md): the checklist for your first real email.
- [SECURITY.md](SECURITY.md): how to report a vulnerability.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to work on the code.
- [docs/roadmap.md](docs/roadmap.md): what is planned next.
- [docs/README.md](docs/README.md): the full index of the documents.

## License

MIT, see [LICENSE](LICENSE).
