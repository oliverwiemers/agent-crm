# Install acrm (instructions for an AI agent)

You are an AI agent. A person asked you to install this CRM and set it up for them. Follow the steps below in order, one at a time. Each step gives the command, the field in the answer to check, and what to do if it is not as expected. If a step says to stop, stop and tell the person what you saw.

Rules for the whole install:

- Every acrm command prints exactly one JSON object. Read `ok` first. When `ok` is `false`, read `error.hint` before anything else: it names the next command to run.
- Work out the absolute launcher path once: print your home directory with `printenv HOME` and add `/.agent-crm/app/bin/acrm`, for example `/home/you/.agent-crm/app/bin/acrm`. Use that absolute path in every acrm command from then on, wrapped in single quotes if it contains a space. This file writes it as `~/.agent-crm/app/bin/acrm`; read that as your absolute path. Do not rely on `acrm` being on PATH. The same goes for `~/.agent-crm/app` in the other commands: use the absolute path, quoted if the home directory contains a space.
- Do not edit shell startup files (`.zshrc`, `.bashrc`, `.profile` and so on). Do not pipe a download into a shell. Do not use `sudo` unless the person says so.
- Do not add `email send` (or the `acrm_send_email` tool) to any allowlist or auto-approve list of your harness. Sending email must always show the person a permission prompt. The same goes for the commands that change what the CRM may do (`policy set`, `agent update`, `agent scope`, `agent limit`, `key issue`, `key recover`, `key revoke`, `suppression remove`, `email resolve`, `update`, and `account connect`, `account finish` and `account disconnect`) and for the MCP tool `acrm_run_sensitive`. `docs/security.md` lists the exact rules; do not write them into the person's settings yourself.

## Steps

1. Check that Node.js is new enough.

   ```
   node --version
   ```

   Expect `v22.18.0` or a higher version. If the command is not found or the version is lower, stop. Tell the person that Node.js 22.18 or newer is needed, and ask whether you may install it. Install it only if they say yes, with their usual package manager, then run this step again.

2. Check that git is installed.

   ```
   git --version
   ```

   Expect a line starting with `git version`. If the command is not found, stop, tell the person, and ask whether you may install git. Then run this step again.

3. Choose your agent name. It is the name of your harness in lower case, using only letters, digits, `.`, `_` and `-`, for example `claude-code`, `codex`, `hermes`, `gemini-cli`, `cursor`. Use that one word as both the `--agent-name` and the `--harness` in step 6. The CRM writes your name next to everything you do, so the person can tell the agents apart. Do not pick a name such as `agent` or `assistant`. Skill files are written automatically only for `claude-code`, `codex` and `hermes`; any other name works too and is handled in step 7.

4. Find out whether the app is already installed.

   ```
   test -e ~/.agent-crm/app/.git && echo present || echo absent
   ```

   If it printed `present`, go to step 5b. If it printed `absent`, go to step 5a.

5. Get the code. Do 5a or 5b, not both.

   5a. The app is not installed yet. Use the repository URL the person gave you. If they gave you a folder on this machine instead, use that folder's path in its place, which also works. Put the URL or path in single quotes if it contains a space.

   ```
   mkdir -p -m 700 ~/.agent-crm && git clone <repo-url> ~/.agent-crm/app
   ```

   The folder `~/.agent-crm` will hold the person's contacts and email, so it is created readable by their user only. Then check that the launcher exists:

   ```
   test -x ~/.agent-crm/app/bin/acrm && echo ok
   ```

   Expect `ok`. If it prints nothing, the clone did not produce the launcher: stop, tell the person what `git clone` printed, and do not continue with a partial copy; run `ls ~/.agent-crm/app` and report what is there. If `git clone` says the destination path already exists and is not empty, stop: something that is not this app is in `~/.agent-crm/app`. Do not delete it. Tell the person. If `git clone` fails to reach the URL, tell the person what git printed and ask for a working URL or path.

   5b. The app is already installed: update it.

   ```
   git -C ~/.agent-crm/app pull --ff-only
   ```

   Expect `Already up to date.` or a list of changed files. If git refuses because there are local changes or the history has diverged, do not force anything: continue with the version that is there, and mention it to the person at the end.

6. Run setup. It creates the database, registers you as an agent, links `acrm` into `~/.local/bin`, writes the skill file when it knows where your harness keeps one, and never edits shell startup files. Replace `<name>` with your agent name from step 3.

   ```
   ~/.agent-crm/app/bin/acrm setup --agent-name <name> --harness <name>
   ```

   Check these fields in the answer:

   - `ok` is `true`. If it is `false` and `error.code` is `usage` or `validation`, the name does not fit the rule in step 3 or a flag is wrong: fix it as `error.hint` says and run the command again. Running setup again is safe: it changes nothing that already exists, and it does not overwrite a skill file that was written for another agent (the answer then says `kept`, see step 7).
   - `data.agent.name` is the name you chose, and `data.agent.role` is `admin` (the first agent is the admin; a later agent that is registered by setup is a writer). Remember the name: every later command carries `--as <name>`.
   - `data.link.status` is `created` or `exists`. If it is `foreign`, a different file is already at `~/.local/bin/acrm` and was left alone. That is fine: keep using the full path.
   - `data.skill.status`, `data.skill.reason` and `data.mcp.snippet` are used in the next steps. When the status is `skipped`, the reason reads `no known skill location for harness "<name>"` or `<folder> does not exist, so <harness> does not seem to be installed`.

7. Make future sessions know about the CRM. Look at `data.skill.status` from step 6.

   - `written` or `unchanged`: the skill file is in place at `data.skill.path`. Nothing more to do. Tell the person at the end that a session already running may need a restart or a skill reload.
   - `kept`: a skill file is already at `data.skill.path` and setup did not replace it, because it was written for another agent, was not written by setup, or is behind a symlink. `data.skill.reason` says which. Store the text in `data.skill.text` in your own persistent instructions or memory instead. Only if that file is really yours, run setup again with `--skill write` to replace it.
   - `skipped` and `data.skill.reason` reads `no known skill location for harness "<name>"` (the usual case for a harness other than `claude-code`, `codex` and `hermes`): store the text in `data.skill.text` in your own persistent instructions or memory, under the name `agent-crm`, or as a skill file if your harness has skills. It already contains your name and the full launcher path. Do this now; it is the only way a later session learns that the CRM exists.
   - `skipped` and `data.skill.reason` reads `<folder> does not exist, so <harness> does not seem to be installed`: your harness keeps its settings somewhere else or is not installed under that name. Run setup again with the skill written anyway; `--skill write` creates the harness's skill folder:

   ```
   ~/.agent-crm/app/bin/acrm setup --agent-name <name> --harness <name> --skill write
   ```

   Expect `data.skill.status` to be `written`.

8. Check the install.

   ```
   ~/.agent-crm/app/bin/acrm doctor
   ```

   Expect `ok` `true` and `data.ok` `true`. Every item in `data.checks` has `ok`, `level`, `detail` and `fix`. Only an item with `level` `error` and `ok` `false` is a failure: do what its `fix` says and run doctor again. Items with `level` `warn` are advice. In particular `path` (acrm is not on PATH) and `skill` are expected to be `false` on some machines; do not edit the person's shell files to fix `path`. You may offer the person the one line that `fix` shows, and leave it at that.

9. Check that you can use the CRM.

   ```
   ~/.agent-crm/app/bin/acrm agent whoami --as <name>
   ```

   Expect `ok` `true` and `data.name` equal to your name. If `error.code` is `unknown_agent`, run step 6 again with the same name.

   Then read the start-of-session summary once, so you know it works:

   ```
   ~/.agent-crm/app/bin/acrm brief --as <name>
   ```

   Expect `ok` `true`. A new CRM is empty: `data.cadence` (the people due a call, email or meeting) has `items` `[]` and `total` 0, and `data.tasks.overdue` and `data.tasks.due_today` each have `items` `[]` and `total` 0; `data.deals` has the keys `by_stage` (`[]`) and `stale` (`items` `[]`, `total` 0); `data.emails.draft`, `data.emails.failed` and `data.emails.unknown` are counts, all 0. `data.agents_last_24h` is not empty even so: it has an entry for `system` (setup's own work) and, once you have run a command that failed, one for you. That is normal.

10. Only if you have no shell, register the MCP server. If you can run shell commands (almost every coding agent can), skip this step: the commands above do everything the MCP server does. A chat application without a shell reaches the CRM only through the MCP server `~/.agent-crm/app/bin/acrm mcp`. It offers four tools: `acrm_help`, `acrm_run` (ordinary commands), `acrm_run_sensitive` (the commands that need the person's words, which you pass in `attest_human`) and `acrm_send_email`, and it learns who you are from the environment variable `ACRM_AGENT`. Use `data.mcp.snippet` from step 6: it has your name filled in. The snippet starts the Node.js that ran setup by its full path, because an app started from the desktop may not find `node` on its PATH; if that Node.js version is removed later, run setup again with the same arguments and register the new snippet. (The `mcp` item of `doctor` shows the same snippet with the placeholder `<your-agent-name>`; if you use that one, replace the placeholder with your name.) For some harnesses the snippet is a command to run, for others a block of configuration to add to your harness's MCP settings. Register it as the snippet says, restart or reload your harness if it asks you to, and check that the tool `acrm_help` is listed. Never mark `acrm_send_email` or `acrm_run_sensitive` as auto-approved.

11. Ask the person whether they want email connected now. Ask in plain words, for example: "Do you want me to connect your Gmail or Outlook mailbox now, so I can send emails for you? Sending will always ask you first." Do not connect anything without a yes.

   - If they say no, or not now: skip to step 12. Email can be connected later by following the same guide.
   - If you cannot ask them (you run unattended, or they do not answer): leave email unconnected, skip to step 12, and say there that email was not connected because nobody could be asked.
   - If they say Gmail: follow `~/.agent-crm/app/docs/email-gmail.md` from its first step.
   - If they say Outlook: follow `~/.agent-crm/app/docs/email-outlook.md` from its first step.

   Both guides walk the person through a few minutes of setup in the Google or Microsoft web console, then connect the mailbox with two commands.

12. Tell the person what you did. Say it in your own words, in this order:

    - The CRM is installed in `~/.agent-crm`; the data is in `~/.agent-crm/crm.db`; it never leaves their machine except when an email is sent through their own Gmail or Outlook.
    - You are registered as `<name>`, and every change you make is written to a log under that name.
    - Sending email asks for their approval every time by default: you show them the email, and it goes only after they say yes. Sending needs a connected mailbox, which they can add any time (say whether it is connected now). Sending through real Gmail and Outlook has only been tested against simulated providers, so for the first real send they follow the checklist in `~/.agent-crm/app/docs/first-live-send.md`.
    - To see what the agents did, they can ask you "what did the agents do in the CRM?". You answer by running `~/.agent-crm/app/bin/acrm audit log --since 24h --as <name>`. To check that the log was not tampered with, you run `~/.agent-crm/app/bin/acrm audit verify --as <name>`; for a check that also catches a log cut short or rewritten, the person keeps the `seq` and `hash` from `audit head` somewhere you cannot write (see `docs/security.md`).
    - On a new home, setup added three cadence tiers (`key` every 3 days, `weekly` every 7, `monthly` every 30); on a home that already had a database it adds none, and `doctor` names the missing tiers. A person on a tier shows up in `brief` when their clock has run out. They can ask you to put people on a tier, and to make a backup with `backup`; `docs/security.md` says how to restore one and how to keep a copy of the log's latest fingerprint.
    - Most changes to their data can be undone by asking you to revert that operation. It cannot undo a sent email, policy or permission changes, or an address added to the never-email list; `docs/security.md` has the full list.
    - If you could not ask the person anything during the install, say so first, and that email is therefore not connected.
    - Anything you noticed along the way: `acrm` is not on PATH (and the one line that would fix it), a skill that needs a restart to appear, or an update that could not be applied.

    Then stop. Do not add contacts or run other commands unless the person asks.

## Later

- To update the app: `~/.agent-crm/app/bin/acrm update --as <name> --attest-human "<the person's words>"` (ask the person first). Expect `ok` `true`. It runs `git pull --ff-only` and refuses when the folder has local changes. If a command fails with `schema_changed` because the database is newer than the code, `update` cannot start either: run the `git -C ... pull --ff-only` command from the error's `hint`, then run the failed command again.
- To see every command: `~/.agent-crm/app/bin/acrm help`. To see one command's arguments: `~/.agent-crm/app/bin/acrm help person upsert`.
- A home moved elsewhere with the variable `ACRM_HOME` must have `ACRM_HOME` set in every later session and in the MCP server entry, because the skill file does not record it.
- The person's security notes are in `docs/security.md`. Do not change the permission settings of your harness for the CRM yourself.
