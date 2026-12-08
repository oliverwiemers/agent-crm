---
name: verify-agent-crm
description: "Drive the ./crm CLI in agent-crm against an isolated temp copy or temp AGENT_CRM_DB, assert JSON output and side effects, and preserve evidence transcripts. Use before shipping changes to crm, demo.json, or CLI behavior."
---

# Verify agent-crm

Run black-box verification of `./crm` against the CLI contract in [`README.md`](../../../README.md) before shipping changes to `crm`, `demo.json`, or CLI behavior. See [`features/README.md`](features/README.md) for the feature map (recipes per feature).

## Safety rule

Never run verification against `data/crm.db` in the working tree. The helper scripts below are recommended; manual runs are allowed only in a temp directory created with `mktemp -d` under `/tmp` as defined in [Manual runs](#manual-runs). `verify-loop.sh` creates temp directories with `mktemp -d` (and Python `tempfile.mkdtemp` for its real-mode temp directory) and `mutation-check.sh` uses Python `tempfile.mkdtemp`; both clean up only the temp directories they created (and `verify-loop.sh` never removes its evidence directory). `verify-loop.sh` copies `crm` and `demo.json` into a fresh `/tmp/verify-agent-crm-work.*` directory, scrubs `AGENT_CRM_DB`, `AGENT_CRM_ACTOR`, and `AGENT_CRM_EXPECT_MODE`, and checks that `data/crm.db` in the source checkout is unchanged (or still absent) afterward.

## Running verification

From the repository root, run the unit test suite first (Python 3.9+ required; also run under the newest Python you have):

```sh
python3 -m unittest discover -s tests
```

Then run the verification loop (optionally passing an alternate repo directory as the first argument):

```sh
.agents/skills/verify-agent-crm/scripts/verify-loop.sh
.agents/skills/verify-agent-crm/scripts/verify-loop.sh /path/to/repo-copy
```

To verify mutant detection after changing `verify-loop.sh` or `crm` (also accepts an optional `[SOURCE_DIR]` argument):

```sh
.agents/skills/verify-agent-crm/scripts/mutation-check.sh
```

### Environment variables

- `VERIFY_EVIDENCE_DIR` (`verify-loop.sh`): parent directory for evidence. When set, each run writes `transcript.log` and `summary.json` into a fresh `run.<timestamp>.XXXXXX` subdirectory (otherwise `/tmp/verify-agent-crm-evidence.<timestamp>.XXXXXX`) and prints the exact paths on both pass and fail. `mutation-check.sh` sets this internally to a temp directory it removes on exit.
- `VERIFY_PYTHON` (`verify-loop.sh`, `mutation-check.sh`): Python 3.9+ executable for the driver scripts (default: `python3`).

## Manual runs

When driving recipes from [`features/README.md`](features/README.md) manually, isolate every run with `mktemp -d` under `/tmp` and fail closed before writing anything. Run `cd "$WORK_DIR"` (or `cd "$DB_DIR"` in `AGENT_CRM_DB` mode) before any recipe.

### Launch

From the repository root, create `$WORK_DIR` and `$EVIDENCE_DIR` (failing closed if `mktemp -d` fails or returns an unexpected path), copy `crm` and `demo.json`, and initialize the temp database:

```sh
export REPO_DIR="$(pwd -P)"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
RAW_WORK_DIR="$(mktemp -d "/tmp/verify-agent-crm-work.${RUN_ID}.XXXXXX")" || { return 1 2>/dev/null || exit 1; }
[ -d "$RAW_WORK_DIR" ] || { return 1 2>/dev/null || exit 1; }
export WORK_DIR="$(cd "$RAW_WORK_DIR" && pwd -P)"
case "$WORK_DIR" in
  */verify-agent-crm-work.*) ;;
  *) echo "Refusing unexpected WORK_DIR: $WORK_DIR" >&2; unset WORK_DIR; return 1 2>/dev/null || exit 1 ;;
esac
if [ -z "${VERIFY_EVIDENCE_DIR:-}" ]; then
  unset VERIFY_EVIDENCE_ROOT
elif [ "$VERIFY_EVIDENCE_DIR" != "${EVIDENCE_DIR:-}" ]; then
  export VERIFY_EVIDENCE_ROOT="$VERIFY_EVIDENCE_DIR"
fi
if [ -n "${VERIFY_EVIDENCE_ROOT:-}" ]; then
  mkdir -p "$VERIFY_EVIDENCE_ROOT" || { return 1 2>/dev/null || exit 1; }
  RAW_EVIDENCE_DIR="$(mktemp -d "$VERIFY_EVIDENCE_ROOT/run.${RUN_ID}.XXXXXX")" || { return 1 2>/dev/null || exit 1; }
else
  RAW_EVIDENCE_DIR="$(mktemp -d "/tmp/verify-agent-crm-evidence.${RUN_ID}.XXXXXX")" || { return 1 2>/dev/null || exit 1; }
fi
[ -d "$RAW_EVIDENCE_DIR" ] || { return 1 2>/dev/null || exit 1; }
export EVIDENCE_DIR="$(cd "$RAW_EVIDENCE_DIR" && pwd -P)"
export VERIFY_EVIDENCE_DIR="$EVIDENCE_DIR"
cp crm demo.json "$WORK_DIR/"
chmod +x "$WORK_DIR/crm"
unset AGENT_CRM_DB AGENT_CRM_ACTOR AGENT_CRM_EXPECT_MODE
cd "$WORK_DIR" || { return 1 2>/dev/null || exit 1; }
./crm init
```

Alternatively, point `AGENT_CRM_DB` inside a fresh `/tmp` directory created with `mktemp -d`:

```sh
export REPO_DIR="$(pwd -P)"
unset WORK_DIR
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
RAW_DB_DIR="$(mktemp -d "/tmp/agent-crm-verify.XXXXXX")" || { return 1 2>/dev/null || exit 1; }
[ -d "$RAW_DB_DIR" ] || { return 1 2>/dev/null || exit 1; }
export DB_DIR="$(cd "$RAW_DB_DIR" && pwd -P)"
case "$DB_DIR" in
  */agent-crm-verify.*) ;;
  *) echo "Refusing unexpected DB_DIR: $DB_DIR" >&2; unset DB_DIR AGENT_CRM_DB; return 1 2>/dev/null || exit 1 ;;
esac
export AGENT_CRM_DB="$DB_DIR/crm.db"
if [ -z "${VERIFY_EVIDENCE_DIR:-}" ]; then
  unset VERIFY_EVIDENCE_ROOT
elif [ "$VERIFY_EVIDENCE_DIR" != "${EVIDENCE_DIR:-}" ]; then
  export VERIFY_EVIDENCE_ROOT="$VERIFY_EVIDENCE_DIR"
fi
if [ -n "${VERIFY_EVIDENCE_ROOT:-}" ]; then
  mkdir -p "$VERIFY_EVIDENCE_ROOT" || { return 1 2>/dev/null || exit 1; }
  RAW_EVIDENCE_DIR="$(mktemp -d "$VERIFY_EVIDENCE_ROOT/run.${RUN_ID}.XXXXXX")" || { return 1 2>/dev/null || exit 1; }
else
  RAW_EVIDENCE_DIR="$(mktemp -d "/tmp/verify-agent-crm-evidence.${RUN_ID}.XXXXXX")" || { return 1 2>/dev/null || exit 1; }
fi
[ -d "$RAW_EVIDENCE_DIR" ] || { return 1 2>/dev/null || exit 1; }
export EVIDENCE_DIR="$(cd "$RAW_EVIDENCE_DIR" && pwd -P)"
export VERIFY_EVIDENCE_DIR="$EVIDENCE_DIR"
: "${AGENT_CRM_DB:?}"
./crm init
```

### Doctor

Run this read-only check before driving feature recipes to verify Python 3.9+ and refuse running from or targeting the working-tree `data/crm.db`; if Doctor fails, stop and fix isolation before running feature recipes:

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
cwd = os.path.realpath(os.getcwd())
assert cwd != repo and not cwd.startswith(repo + os.sep), f"Refusing to run from repo root: {cwd} (cd into $WORK_DIR or $DB_DIR first)"
proc = subprocess.run([crm, "contact", "list", "--limit", "1"], cwd=work, capture_output=True, text=True, timeout=30)
assert proc.returncode == 0, f"Doctor query failed ({proc.returncode}): {proc.stdout} {proc.stderr}"
payload = json.loads(proc.stdout)
assert payload.get("ok") is True and payload.get("command") == "contact.list", payload
print(f"doctor ok: python={sys.version.split()[0]} db={db_path}")
'
```

### Evidence

Record each manual command with `log_cmd` (which writes replayable shell-quoted entries to `$EVIDENCE_DIR/transcript.log`), then write `$EVIDENCE_DIR/summary.json` and confirm `$REPO_DIR/data/crm.db` is unchanged (or still absent):

```sh
log_cmd() {
  local feature_id="$1"; shift
  local out err rc cmd_str
  : "${EVIDENCE_DIR:?Export EVIDENCE_DIR before calling log_cmd}"
  mkdir -p "$EVIDENCE_DIR" || return 1
  out="$(mktemp)" || return 1
  err="$(mktemp)" || { rm -f "$out"; return 1; }
  "$@" >"$out" 2>"$err"; rc=$?
  cmd_str="$(printf '%q ' "$@")"
  {
    printf '## [feature=%s] [entry=%s %s]\n' "$feature_id" "$1" "${2:-}"
    printf '$ %s\nexit_code=%d\nstdout=%s\n' "${cmd_str% }" "$rc" "$(cat "$out")"
    [ -s "$err" ] && printf 'stderr=%s\n' "$(cat "$err")"
    printf '\n'
  } >> "$EVIDENCE_DIR/transcript.log" || { rm -f "$out" "$err"; return 1; }
  cat "$out"
  rm -f "$out" "$err"
  return "$rc"
}
```

### Cleanup

Remove only the temp directory you created after checking its path pattern; never delete `$EVIDENCE_DIR`:

```sh
case "${WORK_DIR:-}" in
  */verify-agent-crm-work.*)
    case "$(basename "$WORK_DIR")" in
      verify-agent-crm-work.*) rm -rf "$WORK_DIR" ;;
      *) echo "Refusing unexpected WORK_DIR: $WORK_DIR" >&2; return 1 2>/dev/null || exit 1 ;;
    esac
    ;;
  *) echo "Refusing unexpected WORK_DIR: ${WORK_DIR:-<empty>}" >&2; return 1 2>/dev/null || exit 1 ;;
esac
test -s "$EVIDENCE_DIR/transcript.log" || [ -n "$(find "$EVIDENCE_DIR" -maxdepth 2 -path "$EVIDENCE_DIR/run.*/transcript.log" -size +0c 2>/dev/null)" ]
```

In `AGENT_CRM_DB` mode, remove only `$DB_DIR` after checking its pattern:

```sh
case "${DB_DIR:-}" in
  */agent-crm-verify.*)
    case "$(basename "$DB_DIR")" in
      agent-crm-verify.*) rm -rf "$DB_DIR" ;;
      *) echo "Refusing unexpected DB_DIR: $DB_DIR" >&2; return 1 2>/dev/null || exit 1 ;;
    esac
    ;;
  *) echo "Refusing unexpected DB_DIR: ${DB_DIR:-<empty>}" >&2; return 1 2>/dev/null || exit 1 ;;
esac
test -s "$EVIDENCE_DIR/transcript.log" || [ -n "$(find "$EVIDENCE_DIR" -maxdepth 2 -path "$EVIDENCE_DIR/run.*/transcript.log" -size +0c 2>/dev/null)" ]
```

## Limits

- **Scope:** `verify-loop.sh` drives a subset of the `README.md` contract; `tests/test_crm.py` covers more. Known untested include: `--channel call` / `--channel meeting` acceptance, `--limit 500` saturation at 501 rows, and `status` `mode=ro`-first open. `mutation-check.sh` provides targeted regression detection, not exhaustive contract coverage. When `README.md` adds a promise, add a loop step and a mutant, or list it here as a known limit. The mutant set only grows: never delete a mutant without a replacement.
- **Same-user path races (TOCTOU):** post-open re-checks on real-mode opens and `fchmod`/`lstat` checks on `backup --out` narrow the race window (`backup` reports `db_error`, never false success), but a concurrent same-user process swapping paths during check-to-open or racing SQLite's by-name open can still win. The guards target mistakes, not an adversary with write access.
- **Trigger removal:** anyone with write access can drop triggers; dropping one without recreating it marks the DB `damaged`, so every command except `status` (including `verify-audit`) returns `db_error`.
- **Anchor-file integrity:** an anchor file detects truncated tails and full rewrites only if the user who can rewrite the DB cannot also rewrite or truncate the anchor file.
- **`B`-count semantics:** `B` counts bad entries in the first `N` entries, not their set. Tampering a known-bad row or moving a break while keeping the count is not detected by the prefix check.
- **Redaction vs. tamper and frozen anchors:** anchors cannot tell a legitimate redaction tombstone from a tamper tombstone (a new tombstone shows only as a higher `redacted` count until anchored, and redacting an anchored row fails earlier lines' `R` check by design). A `new_break` likewise freezes the anchor file so new breaks are never absorbed into `B`. Start a new anchor file (`--anchor-new`) and keep the old one.
- **Clone isolation:** "inside the repo" means the checkout running `crm`; another clone or worktree counts as outside.
- **Platform skips:** `real.case_variant_refused` is skipped on case-sensitive volumes, and `real.volfs_path_refused` is skipped where macOS `/.vol` is unavailable.
