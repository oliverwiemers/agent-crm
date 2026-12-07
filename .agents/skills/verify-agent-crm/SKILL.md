---
name: verify-agent-crm
description: "Drive the ./crm CLI in agent-crm against an isolated temp copy or temp AGENT_CRM_DB, assert JSON output and side effects, and preserve evidence transcripts. Use before shipping changes to crm, demo.json, or CLI behavior."
---

# Verify agent-crm

Use this skill to prove user-facing behavior of the `./crm` CLI in this repository. Every command is a short-lived Python 3 process that reads and writes one SQLite file and prints one JSON object to `stdout`.

## Launch

`agent-crm` has no background server or build step. Launch prepares an isolated copy of the repository files and initializes a fresh database from `demo.json`. Never run verification against `data/crm.db` in the working tree.

From the repository root, create a temp workspace, export `REPO_DIR`, `WORK_DIR`, `EVIDENCE_DIR`, and `VERIFY_EVIDENCE_DIR`, copy `crm` and `demo.json`, and initialize the database:

```sh
export REPO_DIR="$(pwd -P)"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
export WORK_DIR="$(cd "$(mktemp -d "/tmp/verify-agent-crm-work.${RUN_ID}.XXXXXX")" && pwd -P)"
export EVIDENCE_DIR="${VERIFY_EVIDENCE_DIR:-$(mktemp -d "/tmp/verify-agent-crm-evidence.${RUN_ID}.XXXXXX")}"
export VERIFY_EVIDENCE_DIR="$EVIDENCE_DIR"
cp crm demo.json "$WORK_DIR/"
chmod +x "$WORK_DIR/crm"
unset AGENT_CRM_DB AGENT_CRM_ACTOR
(cd "$WORK_DIR" && ./crm init)
```

Alternatively, point `AGENT_CRM_DB` at a fresh file under `/tmp` when testing directly from the repo root:

```sh
export REPO_DIR="$(pwd -P)"
unset WORK_DIR
export AGENT_CRM_DB="$(mktemp -u "/tmp/agent-crm-verify.XXXXXX.db")"
export EVIDENCE_DIR="${VERIFY_EVIDENCE_DIR:-$(mktemp -d "/tmp/verify-agent-crm-evidence.$(date -u +%Y%m%dT%H%M%SZ)-$$.XXXXXX")}"
export VERIFY_EVIDENCE_DIR="$EVIDENCE_DIR"
./crm init
```

The instance is ready when `./crm init` exits `0` and prints JSON with `"ok": true`, `"created": true`, `"contacts": 4`, `"notes": 3`, `"followups": 4`, `"audit_entries": 0`, and a `db_path` whose `realpath` is inside `$WORK_DIR` (or `/tmp` in `AGENT_CRM_DB` mode; on macOS `/tmp` resolves to `/private/tmp`).

## Doctor

Run this read-only check from any directory before driving features or whenever a command behaves unexpectedly. It requires `REPO_DIR` and either `WORK_DIR` or `AGENT_CRM_DB`:

```sh
python3 -c '
import json, os, sqlite3, subprocess, sys
assert sys.version_info >= (3, 9), f"Need Python 3.9+, got {sys.version}"
assert os.environ.get("REPO_DIR"), "Export REPO_DIR (repository root) before running Doctor"
repo = os.path.realpath(os.environ["REPO_DIR"])
work_env = os.environ.get("WORK_DIR")
env_db = os.environ.get("AGENT_CRM_DB")
assert work_env or env_db, "Export WORK_DIR or AGENT_CRM_DB before running Doctor"
work = os.path.realpath(work_env) if work_env else repo
crm = os.path.join(work, "crm")
assert os.access(crm, os.X_OK), f"Not executable: {crm}"
raw_db = os.path.join(work, env_db) if (env_db and not os.path.isabs(env_db)) else (env_db or os.path.join(work, "data", "crm.db"))
db_path = os.path.realpath(raw_db)
repo_db = os.path.realpath(os.path.join(repo, "data", "crm.db"))
assert db_path != repo_db, f"Refusing to drive working tree DB: {db_path}"
proc = subprocess.run([crm, "contact", "list", "--limit", "1"], cwd=work, capture_output=True, text=True, timeout=30)
assert proc.returncode == 0, f"Doctor query failed ({proc.returncode}): {proc.stdout} {proc.stderr}"
payload = json.loads(proc.stdout)
assert payload.get("ok") is True and payload.get("command") == "contact.list", payload
print(f"doctor ok: python={sys.version.split()[0]} db={db_path}")
'
```

If `doctor` fails, stop and fix isolation or initialization before running feature recipes.

## Drive

Run every command from `$WORK_DIR` with `./crm` and parse `stdout` with `python3`. Do not depend on `jq`.

- Write commands (`contact add`, `note add`, `followup add`, `followup close`, `reset`) require `AGENT_CRM_ACTOR` or `--actor <name>` after the subcommand.
- Read commands (`contact list`, `contact show`, `followup due`, `audit`) and `init` reject `--actor` and ignore `AGENT_CRM_ACTOR`.
- Flags must use exact full names separated by spaces. Abbreviated flags and `--flag=value` syntax fail with `invalid_args`.
- Capture both exit code and raw `stdout` on every call. Assert that `stdout` is one single-line JSON object ending in `\n` with no blank lines or surrounding text, except `--help` and `-h`.
- Follow the per-feature recipes in [`features/README.md`](features/README.md) to cover all six mapped feature areas: contacts, notes, follow-ups, audit trail, init and reset safety, and error envelopes.

## Evidence

Store proof artifacts in `$EVIDENCE_DIR` under `/tmp` (for example `/tmp/verify-agent-crm-evidence.<id>`). Every verification run saves a transcript (`transcript.log`) and a machine-readable summary (`summary.json`) inside `$EVIDENCE_DIR`.

For manual runs (when not using `scripts/verify-loop.sh`), record each command with a small shell wrapper so `transcript.log` and `summary.json` are populated:

```sh
log_cmd() {
  local feature_id="$1"; shift
  local out err rc
  out="$(mktemp)"; err="$(mktemp)"
  "$@" >"$out" 2>"$err"; rc=$?
  {
    printf '## [feature=%s] [entry=%s %s]\n' "$feature_id" "$1" "${2:-}"
    printf '$ %s\nexit_code=%d\nstdout=%s\n' "$*" "$rc" "$(cat "$out")"
    [ -s "$err" ] && printf 'stderr=%s\n' "$(cat "$err")"
    printf '\n'
  } >> "$EVIDENCE_DIR/transcript.log"
  cat "$out"
  rm -f "$out" "$err"
  return "$rc"
}
```

At the end of a manual run, write `$EVIDENCE_DIR/summary.json` (for example `printf '{"status":"PASS","passed":true}\n' > "$EVIDENCE_DIR/summary.json"`).

Follow these proof rules for every check:

- Run the real `./crm` binary against SQLite and `demo.json`, not Python imports or mocks.
- Record the exact command, exit code, `stdout`, and `stderr` for both the action and its read-back verification.
- Confirm side effects through a second user-facing read command (`contact show`, `contact list`, `followup due`, or `audit`) rather than trusting a write response alone.
- Verify error cases by asserting both the exit code (`1` or `2`) and `error.code`, and confirm failed writes append zero audit entries.
- Confirm `$REPO_DIR/data/crm.db` is unchanged (or still absent) after the run.

## Cleanup

Remove only the temporary workspace or temporary `AGENT_CRM_DB` file created for the run. Never delete `$EVIDENCE_DIR`.

```sh
rm -rf "$WORK_DIR"
test -s "$EVIDENCE_DIR/transcript.log"
```

If you used `AGENT_CRM_DB` instead of `$WORK_DIR`, remove that temp file and its `-journal`, `-wal`, or `-shm` sidecars if present:

```sh
rm -f "$AGENT_CRM_DB" "${AGENT_CRM_DB}-journal" "${AGENT_CRM_DB}-wal" "${AGENT_CRM_DB}-shm"
```

After cleanup, verify that `$EVIDENCE_DIR/transcript.log` still exists and is non-empty.

## Helpers

This skill ships two executable scripts under `scripts/`:

- `scripts/verify-loop.sh`: runs the README CRM loop plus pre-init guards, error envelopes and precedence, strict flag parsing, `contact list` filtering and limits, text trimming, duplicate contacts, two-note ascending order, UTC clock-checked and date-only `--as-of`, double-close rejection, exact `audit --by` and change payloads, `reset` guards and execution, `init` parent-dir creation, non-CRM and zero-table SQLite protection, and before/after working-tree DB stat isolation. It writes `INCOMPLETE` evidence before setup, flushes after every step, uses a 30s per-command timeout, creates a per-run subdirectory if `VERIFY_EVIDENCE_DIR` is non-empty, cleans up the temp copy, and preserves the transcript. Missing/corrupt `demo.json` rollback and the 5-second SQLite busy timeout are not driven by this helper; cover those via [`features/init-reset-safety.md`](features/init-reset-safety.md) and `tests/test_crm.py`.
- `scripts/mutation-check.sh`: applies 22 contract-breaking mutants to temporary copies of `crm` and proves `verify-loop.sh` exits non-zero on each while exiting `0` on the unmutated control copy.

Invoke `verify-loop.sh` from the repository root:

```sh
.agents/skills/verify-agent-crm/scripts/verify-loop.sh
```

To verify an alternate directory such as a scratch copy or another checkout, pass its path as the first argument:

```sh
.agents/skills/verify-agent-crm/scripts/verify-loop.sh /path/to/repo-copy
```

To prove mutant detection after changing `verify-loop.sh`:

```sh
.agents/skills/verify-agent-crm/scripts/mutation-check.sh
```

Set `VERIFY_EVIDENCE_DIR=/tmp/my-evidence-dir` to control where the transcript and summary are written (if that directory is already non-empty, the helper writes into a fresh `run.<timestamp>.XXXXXX` subdirectory inside it rather than overwriting earlier evidence). The script prints the evidence directory path on both success and failure, exits `0` when every assertion passes, and exits non-zero on any failed command or assertion.

## Maintenance

Keep `features/` and `scripts/verify-loop.sh` synchronized with `README.md` and `crm` whenever commands, flags, defaults, or error codes change:

1. Diff the CLI contract in `README.md` and `crm` against the sub-features and recipes in `features/*.md`.
2. Update affected feature files and `scripts/verify-loop.sh` assertions.
3. Run `.agents/skills/verify-agent-crm/scripts/verify-loop.sh` and `.agents/skills/verify-agent-crm/scripts/mutation-check.sh` to confirm the helper passes on clean `crm` and catches broken behavior.
