# agent-crm verification map

This directory is the maintained source for verifying the user-facing behavior of `./crm`. Read this index, then the matching feature file.

Run the recipes through `.agents/skills/verify-agent-crm/scripts/verify-loop.sh` (or `python3 -m unittest discover -s tests` for unit-test-only cases); `verify-loop.sh` creates the isolated temp workspace and writes the evidence transcript. Do not hand-run these recipes against a database: `verify-loop.sh` drives them, and a caller-exported `AGENT_CRM_DB` can point at a real database. The recipes describe the behavior to verify; `$WORK_DIR`, `$EVIDENCE_DIR`, `$REAL_DIR` and `$BAD_DB` in them are the loop's internal temp paths, not variables to set by hand. Steps marked as not driven by `verify-loop.sh` are covered by the unit tests or listed in the `SKILL.md` limits.

## Baseline preconditions

- Run `.agents/skills/verify-agent-crm/scripts/verify-loop.sh`, which creates an isolated temp workspace (`$WORK_DIR`) containing copies of `crm` and `demo.json` under `/tmp`.
- Never run verification against `data/crm.db` in the working tree.
- `verify-loop.sh` initializes the disposable database with `./crm init`, so it starts with the 4 demo contacts, 3 demo notes, 4 demo follow-ups, and 0 audit entries.
- Confirm Python 3.9 or newer with `sqlite3` is available (see [`../SKILL.md`](../SKILL.md) for running `verify-loop.sh` and `mutation-check.sh`).
- `verify-loop.sh` scrubs any caller-exported `AGENT_CRM_DB`, `AGENT_CRM_ACTOR` and `AGENT_CRM_EXPECT_MODE` and passes `--actor <name>` itself on write commands.

## Driving conventions

- `verify-loop.sh` starts every recipe from a freshly initialized disposable database unless its preconditions state otherwise.
- Treat every command and flag as literal. Keep full flag names and space-separated values unchanged.
- Parse `stdout` with `python3`. Do not depend on `jq`.
- Verify that every non-help command prints one JSON object to `stdout` and nothing else to `stdout`.
- `verify-loop.sh` deletes its temporary workspaces and temporary databases during cleanup while keeping evidence files (`transcript.log` and `summary.json`) under `/tmp` (or `VERIFY_EVIDENCE_DIR`).

## Proof and skip reporting

- The `verify-loop.sh` transcript records the command, exit code, `stdout` and `stderr` for each action and its read-back verification.
- Confirm every write command with a second user-facing read command (`contact show`, `contact list`, `followup due`, or `audit`).
- Confirm every error case with both the exit code (`1` or `2`) and `error.code`.
- Record the feature ID and entry point used alongside each transcript entry.
- Report an unreachable path with the exact command attempted and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with ./crm` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep internal code details out of the map. Name only CLI commands, flags, environment variables, exit codes, JSON fields, and observable files.

## Features

- [Contacts](./contacts.md) covers `contact add`, `contact list`, and `contact show`.
- [Notes](./notes.md) covers `note add` with explicit and default channels and contact validation.
- [Follow-ups](./followups.md) covers `followup add`, `followup due`, and `followup close`.
- [Audit trail](./audit-trail.md) covers `audit` ordering, actor filtering, limits, change payloads, `undecodable` handling, append-only triggers, and `verify-audit` hash-chain and `--anchor-file` verification.
- [Status](./status.md) covers `status` inspection across all file kinds (including `head_hash` for `current` databases and `path_ok`; never creating a database file; opening a WAL database may create SQLite `-wal`/`-shm` sidecars, and the `mode=rw` retry rolls back a hot journal) and `AGENT_CRM_EXPECT_MODE` / real-path exemption.
- [Init and reset safety](./init-reset-safety.md) covers idempotent `init` (`--mode demo|real`), `reset --yes`, legacy v1 rebuild, real-mode refusal, `crm_meta` and `audit_entries` triggers, `AGENT_CRM_EXPECT_MODE`, non-CRM file protection, and seed validation.
- [Modes and paths](./modes-and-paths.md) covers `init --mode real`, `0600`/`0700` file and directory permissions, zero-byte refusal, real-mode outside-repo and `st_nlink <= 1` path guards (including case-variants, symlinks, hardlinks, and `data/` copies), `status.path_ok`, and real-DB `--anchor-file` outside-repo enforcement.
- [Backup](./backup.md) covers `backup --out <path>`, `O_CREAT|O_EXCL` existing-file and dangling-symlink refusal, same-directory and existing destination sidecar refusal, real-DB outside-repo `--out` enforcement, `0400` read-only permissions, destination-read `head_hash` and `chain_ok` (including broken chains), and the restore-and-write recipe.
- [Error envelope](./error-envelope.md) covers JSON error shapes, exit codes `1` and `2`, flag rules, and error precedence.

For the real-data checklist, see [Using real data](../../../../README.md#using-real-data), backed by [Modes and paths](./modes-and-paths.md), [Audit trail](./audit-trail.md), and [Backup](./backup.md).
