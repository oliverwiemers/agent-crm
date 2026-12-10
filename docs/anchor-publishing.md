# Publishing anchors

`scripts/anchor-publish.sh` copies the anchor line of a `real` agent-crm database (`db_id:N:H:B:R`, see [Audit trail](../README.md#audit-trail)) into `anchors/<db_id>.log` in a separate git repository and pushes it. `scripts/anchor-verify.sh` re-checks that repository from a fresh clone. `crm` itself stays network-free; the scripts use only `git`, `./crm`, and POSIX tools. It implements part (c) of the audit-hardening design as decided on 2026-12-10: a private anchors repository (option C), every 15 minutes, alarms only on detected rewrites or rollbacks, no OS isolation.

Nothing in this repository creates the anchors repository, stores credentials, or installs a scheduled job. The steps under [Setup](#setup-later-by-oliver) are for Oliver to do later, after a separate go-ahead.

## What it detects

Each run checks, in this order, and publishes nothing when a check fails:

| Check | Detects | Exit |
| --- | --- | --- |
| `crm status` reports the pinned `EXPECT_DB_ID` | a different database at the configured path (fresh file swapped in, file deleted) | `4` |
| `git fetch`; the last remote sha this publisher saw is an ancestor of the remote branch | the published history was force-pushed or the branch deleted | `3` |
| every commit since that sha (since the root in `anchor-verify.sh`) only appended bytes to `anchors/<db_id>.log`; the history is linear and the log is a regular file | a normal (fast-forward) commit that changed, removed, or replaced earlier lines, even if a later commit restored them | `7` |
| the log exists (unless `--first`) | the published log was never created, or the branch has no log | `5` |
| `crm verify-audit --anchor-file <log>` (`--anchor-readonly` in `anchor-verify.sh`): the hash chain, every published line, and reconcile for `real` databases | a chain rewritten and re-linked (`anchor_mismatch`), entries deleted from the tail or an older copy restored (`anchor_beyond_tail`), rows changed around the triggers (`reconcile_mismatch`), new breaks (`new_break`) | `2` |

Then the publisher commits the line `crm` appended and pushes it with a plain `git push` (never `--force`). An unchanged head prints `unchanged: <db_id>` and exits `0` without a commit.

## What it does not detect

These limits follow from the chosen setup (option C: a **private** repository under `oliverwiemers`, no OS isolation). Read them before relying on an anchor.

- **A deliberate attacker with a push credential.** The Mac's `gh` token has `repo` and `delete_repo` scope, and a free private repository has no branch protection or rulesets. Anyone who holds that token, or any other credential that can push to the anchors repository (an SSH key, a deploy key), can force-push a rewritten history, edit the log, or delete the repository, and can rewrite the database to match. **The published anchor detects accidents and non-adversarial tampering only, not a deliberate attacker who holds such a credential.**
- **Anything an agent does to the publisher.** There is no OS isolation: the publisher runs as the normal user, and the scripts, the clone (`ANCHOR_CLONE`), the state directory (`ANCHOR_STATE`, including `last_remote_sha`), `EXPECT_DB_ID`, and any scheduler entry are writable by every agent on the Mac. An agent can stop or unload the job, edit the scripts, change the pinned `db_id`, or delete the saved sha. After the saved sha is deleted, a force-pushed rewrite is no longer detected by this publisher (it re-checks the history from the root instead, which a full rewrite passes); another clone that kept the old sha, or an old copy of the log, still shows it.
- **The window.** A rewrite of audit entries that were never published is accepted and then published. The window is the time since the last successful publish, not 15 minutes: a sleeping Mac (launchd's `StartInterval` does not fire during sleep), a network or GitHub outage, a failed push (exit `6`), or a stopped job extends it. There is no staleness alarm (decided 2026-12-10: staleness would only add noise, and the same `gh` token could disable any GitHub-side check).
- **A deleted or unreachable repository.** Fetch failures are exit `6` (`RETRY:`), never an alarm, so a deleted repository looks like an outage until someone looks.
- **Times.** The commit time and the `claimed-time:` line in each commit message are written by the publisher on the Mac: a claim, not proof of when a line was pushed. GitHub's push time is not used: the Events API needs a token for a private repository (design 8.1), and that token is the one an attacker would hold.
- **What the audit trail itself does not cover.** Self-declared actors, entries that are correctly hashed but false, `demo` databases (never reconciled), and the other points in [README Limits](../README.md#limits).
- **Alarm noise.** Any `verify-audit` failure is exit `2`, including a busy database (SQLite timeout) or a misconfigured `AGENT_CRM_EXPECT_MODE`. The `ALARM:` line names the reason and `ANCHOR_STATE/last_verify.json` keeps the envelope.

The repository is private, but its content still tells anyone who can read it the `db_id`, how many audit entries exist, and when they grew; never contact data.

## Exit codes

| Exit | Meaning | stderr | Alarm? |
| --- | --- | --- | --- |
| `0` | published a new line, or unchanged | nothing | no |
| `2` | `crm verify-audit` failed (`anchor_mismatch`, `anchor_beyond_tail`, `reconcile_mismatch`, `new_break`, ...); nothing published | `ALARM: verify-audit failed (<reason>) ...` | **yes** |
| `3` | published history rewritten: the last seen sha is not an ancestor of the remote branch, or the branch is gone | `ALARM: published history was rewritten ...` | **yes** |
| `4` | database lineage changed: `db_id` is not `EXPECT_DB_ID`, or `crm status` failed | `ALARM: database lineage ...` | **yes** |
| `5` | no published log and `--first` not given | `ALARM: no published log ...` | **yes** |
| `6` | fetch, push, or another operational failure; the saved sha is unchanged and the next run retries | `RETRY: ...` | no |
| `7` | published log edited: a commit changed or removed earlier bytes, a merge commit, or the log is not a regular file | `ALARM: published log edited: commit <sha> ...` | **yes** |
| `64` | usage or configuration error (unknown flag, missing or invalid variable, `ANCHOR_CLONE` not a clone, unreadable saved sha) | `anchor-publish.sh: ...` | no, but nothing runs until it is fixed |

`anchor-verify.sh` uses the same codes (`2`, `4`, `5`, `7`, `6` for a failed clone, `64`); it has no saved sha, so it has no exit `3`.

## What to do on an alarm

Nothing is published while an alarm stands, so the evidence stays as it was. Do not pass `--first`, start a new anchor file, or delete `ANCHOR_STATE/last_remote_sha` until the cause is known.

- **Exit 2.** Read `ANCHOR_STATE/last_verify.json` (`error.details.reason`, `line`, `anchor_entries`, `problems`). `anchor_beyond_tail` usually means an older backup was restored or entries were deleted: compare `./crm status` (`audit_entries`) with the newest published `n`. `anchor_mismatch` means the chain differs from what was published: compare `./crm audit` with the backup taken closest to the published line. `reconcile_mismatch` lists the rows that differ from the audit entries. Restore from a verified backup if needed (README [Backup and restore](../README.md#backup-and-restore)); after a legitimate redaction or restore, a new log file is the documented recovery, and the old one stays in git history. A busy-timeout `db_error` is safe to re-run.
- **Exit 3.** Someone rewrote or deleted the published branch. Fetch into a separate clone and compare with `git log <last_remote_sha>` in `ANCHOR_CLONE` (the old commits are still in the local clone). Check GitHub's security log and the repository's settings, and rotate the `gh` token if the rewrite was not yours.
- **Exit 4.** A different database sits at `AGENT_CRM_DB` (or it is gone). Check `./crm status` and the path; restore the right file. Change `EXPECT_DB_ID` only for a deliberate new database, and give it its own log with `--first`.
- **Exit 5.** The log was never published (run once with `--first` if this is a new setup) or the branch has no log while it should; check the repository history.
- **Exit 7.** Look at the commit the alarm names (`git show <sha>` in `ANCHOR_CLONE`) and who pushed it. The publisher never edits earlier lines, so treat it as tampering or a mistaken manual edit; check the GitHub security log and rotate credentials if needed. Run `scripts/anchor-verify.sh` against the remote to see the whole history checked from the root.
- **Exit 6.** Nothing to do unless it persists: a long run of `RETRY:` lines means nothing is being published (the window grows), or the repository was deleted.

## Setup (later, by Oliver)

None of this has been done. It needs a separate go-ahead; agents do not create the repository or install the job.

1. Create a **private** repository under `oliverwiemers`, for example `agent-crm-anchors`, with one initial commit (a README) on `main`, so the branch exists before the first publish. With GitHub's web UI or `gh repo create oliverwiemers/agent-crm-anchors --private --add-readme`.
2. Clone it outside the agent-crm checkout and make a state directory next to it:

   ```sh
   mkdir -p /path/outside/repo/anchors-publisher/state
   git clone git@github.com:oliverwiemers/agent-crm-anchors.git /path/outside/repo/anchors-publisher/clone
   ```

3. Read the database's `db_id` with `./crm status` (`data.db_id`, with `AGENT_CRM_DB` and `AGENT_CRM_EXPECT_MODE=real` set as in [Using real data](../README.md#using-real-data)). That value is `EXPECT_DB_ID`.
4. First publish, once:

   ```sh
   export AGENT_CRM_DB="/path/outside/repo/crm.db" AGENT_CRM_EXPECT_MODE=real
   export ANCHOR_CLONE="/path/outside/repo/anchors-publisher/clone"
   export ANCHOR_STATE="/path/outside/repo/anchors-publisher/state"
   export EXPECT_DB_ID="<32-hex db_id from step 3>"
   scripts/anchor-publish.sh --first
   ```

   Later runs drop `--first`. Optional variables: `CRM` (path of the `crm` executable; default the checkout's `./crm`; to pin an interpreter, point it at a small wrapper script that runs `exec /path/to/python3 /path/to/crm "$@"`) and `ANCHOR_BRANCH` (default `main`).
5. Optional schedule every 15 minutes. **Not installed; example text only.** A wrapper that alerts only on the alarm exit codes:

   ```sh
   #!/bin/sh
   # /path/outside/repo/anchors-publisher/run.sh (example, not installed)
   export AGENT_CRM_DB="/path/outside/repo/crm.db" AGENT_CRM_EXPECT_MODE=real
   export ANCHOR_CLONE="/path/outside/repo/anchors-publisher/clone"
   export ANCHOR_STATE="/path/outside/repo/anchors-publisher/state"
   export EXPECT_DB_ID="<32-hex db_id>"
   /path/to/agent-crm/scripts/anchor-publish.sh
   rc=$?
   case "$rc" in
       2|3|4|5|7) osascript -e "display notification \"anchor-publish exit $rc: see the log\" with title \"agent-crm ALARM\"" ;;
   esac
   exit "$rc"
   ```

   launchd (`~/Library/LaunchAgents/com.example.agent-crm-anchor.plist`, example, not installed):

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key><string>com.example.agent-crm-anchor</string>
     <key>ProgramArguments</key>
     <array><string>/path/outside/repo/anchors-publisher/run.sh</string></array>
     <key>StartInterval</key><integer>900</integer>
     <key>StandardOutPath</key><string>/path/outside/repo/anchors-publisher/publish.log</string>
     <key>StandardErrorPath</key><string>/path/outside/repo/anchors-publisher/publish.log</string>
   </dict>
   </plist>
   ```

   Or cron (example, not installed): `*/15 * * * * /path/outside/repo/anchors-publisher/run.sh >> /path/outside/repo/anchors-publisher/publish.log 2>&1`

   Either way the job runs as the normal user, so every agent can unload it, edit `run.sh`, or change its variables (see [What it does not detect](#what-it-does-not-detect)).
6. Now and then, and after any alarm, re-check from a fresh clone (it needs read access to the private repository):

   ```sh
   AGENT_CRM_DB="/path/outside/repo/crm.db" AGENT_CRM_EXPECT_MODE=real EXPECT_DB_ID="<db_id>" \
     scripts/anchor-verify.sh git@github.com:oliverwiemers/agent-crm-anchors.git
   ```

   It prints the number of commits walked from the root, the number of published lines, the newest anchored `n`, and the database's current entry count. Running it from another machine that kept its own clone also catches a rewrite the Mac's publisher can no longer see.

## Files and variables

| Name | Used by | Meaning |
| --- | --- | --- |
| `ANCHOR_CLONE` | publish | local clone of the anchors repository (remote `origin`); the publisher resets it to the remote branch on every run, so keep nothing else there |
| `ANCHOR_STATE` | publish | directory for `last_remote_sha` (written only after a successful run) and `last_verify.json` (the last `verify-audit` envelope); must not be inside `ANCHOR_CLONE` |
| `EXPECT_DB_ID` | publish (required), verify (optional) | pinned `db_id` of the database |
| `CRM` | both | path of the `crm` executable (may contain spaces); default the checkout's `./crm` |
| `ANCHOR_BRANCH` | both | branch of the anchors repository; default `main` |
| `AGENT_CRM_DB`, `AGENT_CRM_EXPECT_MODE` | both | passed through to `crm` unchanged |

The publisher writes only inside `ANCHOR_CLONE` and `ANCHOR_STATE` (its temporary files live in `ANCHOR_STATE` and are removed on exit). It runs git with hooks disabled, never signs, and never passes `--force`. `anchor-verify.sh` writes only to its own temporary directory under `TMPDIR` and removes it.

Tests: `tests/test_anchor_publish.py` runs every scenario above against a local bare repository; the verify loop's `anchor.*` steps ([feature map](../.agents/skills/verify-agent-crm/features/anchor-publish.md)) do the same and are guarded by mutants in `mutation-check.sh`.
