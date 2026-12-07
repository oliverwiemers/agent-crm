---
name: verify-agent-crm
description: "Drive the ./crm CLI in agent-crm against an isolated temp copy or temp AGENT_CRM_DB, assert JSON output and side effects, and preserve evidence transcripts. Use before shipping changes to crm, demo.json, or CLI behavior."
---

# Verify agent-crm

Use this skill to prove user-facing behavior of the `./crm` CLI in this repository. Every command is a short-lived Python 3 process that reads and writes one SQLite file and prints one JSON object to `stdout`.

Cursor-only features such as `.cursor/skills/` registration and IDE-only hooks are skipped because this skill lives under `.agents/skills/verify-agent-crm/`.

## Launch

`agent-crm` has no background server or build step. Launch prepares an isolated copy of the repository files and initializes a fresh database from `demo.json`. Never run verification against `data/crm.db` in the working tree.

Create a temp workspace, copy `crm` and `demo.json` into it, and initialize the database:

```sh
	RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
	WORK_DIR="$(mktemp -d "/tmp/verify-agent-crm-work.${RUN_ID}.XXXXXX")"
	EVIDENCE_DIR="${VERIFY_EVIDENCE_DIR:-$(mktemp -d "/tmp/verify-agent-crm-evidence.${RUN_ID}.XXXXXX")}"
	cp crm demo.json "$WORK_DIR/"
	chmod +x "$WORK_DIR/crm"
	unset AGENT_CRM_DB AGENT_CRM_ACTOR
	(cd "$WORK_DIR" && ./crm init)
```

Alternatively, point `AGENT_CRM_DB` at a fresh file under `/tmp` when testing from the repo root:

```sh
	export AGENT_CRM_DB="$(mktemp -u "/tmp/agent-crm-verify.XXXXXX.db")"
	./crm init
```

The instance is ready when `./crm init` exits `0` and prints JSON with `"ok": true`, `"created": true`, `"contacts": 4`, `"notes": 3`, `"followups": 4`, `"audit_entries": 0`, and a `db_path` inside `$WORK_DIR` or `/tmp`.

## Doctor

Run this read-only check before driving features or whenever a command behaves unexpectedly:

```sh
	python3 -c '
	import json, os, sqlite3, subprocess, sys
	assert sys.version_info >= (3, 9), f"Need Python 3.9+, got {sys.version}"
	work = os.environ["WORK_DIR"]
	crm = os.path.join(work, "crm")
	assert os.access(crm, os.X_OK), f"Not executable: {crm}"
	db_path = os.path.realpath(os.environ.get("AGENT_CRM_DB") or os.path.join(work, "data", "crm.db"))
	repo_db = os.path.realpath(os.path.join(os.getcwd(), "data", "crm.db"))
	assert db_path != repo_db, f"Refusing to drive working tree DB: {db_path}"
	proc = subprocess.run([crm, "contact", "list", "--limit", "1"], cwd=work, capture_output=True, text=True)
	assert proc.returncode == 0, f"Doctor query failed ({proc.returncode}): {proc.stdout} {proc.stderr}"
	payload = json.loads(proc.stdout)
	assert payload.get("ok") is True and payload.get("command") == "contact.list", payload
	print(f"doctor ok: python={sys.version.split()[0]} db={db_path}")
	'
```

Export `WORK_DIR` before running the check. If `doctor` fails, stop and fix isolation or initialization before running feature recipes.

## Drive

Run every command from `$WORK_DIR` with `./crm` and parse `stdout` with `python3`. Do not depend on `jq`.

- Write commands (`contact add`, `note add`, `followup add`, `followup close`, `reset`) require `AGENT_CRM_ACTOR` or `--actor <name>` after the subcommand.
- Read commands (`contact list`, `contact show`, `followup due`, `audit`) and `init` reject `--actor` and ignore `AGENT_CRM_ACTOR`.
- Flags must use exact full names separated by spaces. Abbreviated flags and `--flag=value` syntax fail with `invalid_args`.
- Capture both exit code and raw `stdout` on every call. Assert that `stdout` contains exactly one JSON object and nothing else, except `--help` and `-h`.
- Follow the per-feature recipes in [`features/README.md`](features/README.md) to cover all six mapped feature areas: contacts, notes, follow-ups, audit trail, init and reset safety, and error envelopes.

## Evidence

Store proof artifacts in `$EVIDENCE_DIR` under `/tmp` (for example `/tmp/verify-agent-crm-evidence.<id>`). Every verification run saves a transcript (`transcript.log`) and a machine-readable summary (`summary.json`) inside `$EVIDENCE_DIR`.

Follow these proof rules for every check:

- Run the real `./crm` binary against SQLite and `demo.json`, not Python imports or mocks.
- Record the exact command, exit code, `stdout`, and `stderr` for both the action and its read-back verification.
- Confirm side effects through a second user-facing read command (`contact show`, `contact list`, `followup due`, or `audit`) rather than trusting a write response alone.
- Verify error cases by asserting both the exit code (`1` or `2`) and `error.code`, and confirm failed writes append zero audit entries.
- Confirm the working tree has no new `data/crm.db` after the run.

## Cleanup

Remove only the temporary workspace or temporary `AGENT_CRM_DB` file created for the run. Never delete `$EVIDENCE_DIR`.

```sh
	rm -rf "$WORK_DIR"
	test -f "$EVIDENCE_DIR/transcript.log"
```

If you used `AGENT_CRM_DB` instead of `$WORK_DIR`, remove that temp file and its `-journal` or `-wal` sidecars if present:

```sh
	rm -f "$AGENT_CRM_DB" "${AGENT_CRM_DB}-journal" "${AGENT_CRM_DB}-wal" "${AGENT_CRM_DB}-shm"
```

After cleanup, verify that `$EVIDENCE_DIR/transcript.log` still exists and is non-empty.

## Helpers

This skill ships one executable helper script that runs the full `README.md` CRM loop on a fresh temp copy of `crm` and `demo.json`, asserts all JSON contracts and read-back states with `python3`, cleans up the temp copy, and preserves the transcript.

Invoke it from the repository root:

```sh
	.agents/skills/verify-agent-crm/scripts/verify-loop.sh
```

To verify an alternate directory such as a scratch copy or another checkout, pass its path as the first argument:

```sh
	.agents/skills/verify-agent-crm/scripts/verify-loop.sh /path/to/repo-copy
```

Set `VERIFY_EVIDENCE_DIR=/tmp/my-evidence-dir` to control where the transcript and summary are written. The script prints the evidence directory path on both success and failure, exits `0` when every assertion passes, and exits non-zero on any failed command or assertion.

## Maintenance

Keep `features/` synchronized with `README.md` and `crm` whenever commands, flags, defaults, or error codes change. Run `/maintain-verification-skill` after CLI contract changes to audit and update the feature map.
