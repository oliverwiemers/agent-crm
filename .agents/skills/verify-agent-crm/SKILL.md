---
name: verify-agent-crm
description: "Drive the ./crm CLI in agent-crm against an isolated temp copy or temp AGENT_CRM_DB, assert JSON output and side effects, and preserve evidence transcripts. Use before shipping changes to crm, demo.json, or CLI behavior."
---

# Verify agent-crm

Use this skill to check user-facing behavior of the `./crm` CLI in this repository. Every command is a short-lived Python 3 process that reads and writes one SQLite file and prints one JSON object to `stdout`.

## Guarantees and limits

### Guarantees

`scripts/verify-loop.sh` drives and asserts these `README.md` behaviors on an isolated temp copy. This list is a summary of what the loop checks, not a full list of every assertion:

- **Loop commands:** `contact add`, `contact list` (`--name`, `--limit`), `contact show`, `note add`, `followup add`, `followup due` (default UTC `as_of`, date-only/full-timestamp `--as-of`, `due_at <= as_of`), `followup close` (including `already_closed`), `audit` (exact `--by`, `--limit`, `undecodable: false` on clean rows), `verify-audit` (`--anchor-file`, `--anchor-new`), `backup` (`--out`), and `status` (answers for every file kind it can open — `current`, `absent`, `legacy_v1`, `damaged` including lookalike `sqlite_` objects, and `foreign` — with `kind`, `head_hash` for `current` only and `null` otherwise, `expect_mode_ok`, and `path_ok`; a path that is not a readable regular file is `db_error`).
- **JSON envelope, exit codes, and error precedence:** single-line JSON on `stdout` (`--help`/`-h` plain-text exemption), top-level `mode` on every success response, `0`/`1`/`2` exit codes, optional `error.details` on `audit_broken` only, `command: null` on no args, bare groups, and unknown subcommand of a known group, and `invalid_args` > `missing_actor` > `db_error` > `refused` > `not_found` / `already_closed` / `audit_broken`.
- **Input validation:** exact flag names (no abbreviations, duplicates, or `--flag=value`), text trimming, actor rules (`missing_actor` on `contact add` and `reset`, `--actor` overrides `AGENT_CRM_ACTOR`, `--actor` rejected on reads including `status`, `verify-audit`, and `init`), invalid IDs rejected on the probed entry points (`contact show abc`/`0`/`-1`, `note add --contact 0`, `followup close abc`/`0`), `--limit` (`0` and `501` rejected on `contact list`, `501` on `audit`, default `20`), invalid `--kind`/`--channel` rejected (`robot`, `sms`) and `--channel email` and the default `note` accepted, and valid calendar dates (`2026-02-30` rejected).
- **Ordering rules:** `contact list` and notes by `id` ascending, follow-ups in `contact show` and `followup due` by `(due_at, id)` ascending, and `audit` by `id` descending.
- **`init` idempotency, schema v3 metadata, and non-CRM file protection:** creates parent dirs, resolves relative `AGENT_CRM_DB` from CWD, seeds absent or zero-byte DBs as schema v3 `demo` with `db_id`, `crm_meta` triggers (blocking `INSERT OR REPLACE`, updates to `mode`/`db_id`, and deletes), and append-only audit triggers, preserves existing CRM DBs (`created: false`, keeping existing mode), and rejects non-CRM/non-SQLite/damaged/legacy-v1 files untouched.
- **`reset` guards, legacy v1 rebuild, and real-mode protection:** requires `--yes` and an actor, the probe contact is still readable after rejected calls, refuses `real`-mode databases with `refused` leaving bytes unchanged, refuses damaged and foreign files with `db_error`, rebuilds `demo` and `legacy_v1` databases to schema v3 in one transaction with a fresh audit chain and append-only triggers, reloads every `demo.json` row, and logs one `reset` audit entry.
- **`AGENT_CRM_EXPECT_MODE` enforcement:** refuses mismatched or invalid `AGENT_CRM_EXPECT_MODE` values on reads, writes, and file-creating `init`/`reset` (creating no file), while `status` stays exempt and reports `expect_mode_ok`.
- **Audit entries and append-only hash chain:** each write appends one chained `audit_entry` with trimmed actor, entity ID, `changes` payload, UTC timestamp, and `prev_hash` linkage; failed writes append zero entries; SQLite triggers (`audit.append_only` after `init` and `audit.append_only.after_reset` after `reset`) block forged row 1 with a wrong `prev_hash` on an empty chain, `DELETE`, `UPDATE`, `INSERT OR REPLACE` over id 1, omitted IDs, ID gaps, and wrong `prev_hash` (covered by mutants `audit_triggers_not_created`, `audit_insert_trigger_missing`, `genesis_link_unchecked`, and `append_audit_skips_prev_hash`).
- **Chain verification and external anchors (`verify-audit`):** verifies empty (`db_id:0:<genesis>:0:0`) and populated chains matching `status.head_hash` (`audit.verify_clean`), catches edited rows and continues past breaks (`audit.verify_edit`), deleted middle rows (`audit.verify_delete_middle`), self-consistent forged rows via `prev_hash` linkage (`audit.verify_forged_row`), and duplicate-key JSON rewrites via raw stored `changes_hash` (`audit.verify_dupkey_rewrite`); with `--anchor-file`, checks prefix advancement after new writes (`audit.verify_anchor_prefix_ok`), hash mismatch and malformed line reporting (`audit.verify_anchor_mismatch`), truncated tails (`audit.verify_anchor_truncated`), missing or empty (0-byte / whitespace-only) anchor file without `--anchor-new` and bare `--anchor-new` (`audit.verify_anchor_missing_file`), foreign `db_id` refusal without `error.details` (`audit.verify_anchor_foreign_db`), `B > 0` baseline anchoring via `--anchor-new` with `new_break` freezing the anchor file (`audit.verify_anchor_known_bad_new_break`), prefix `B` enforcement (`audit.verify_anchor_known_bad_prefix`), tombstone `R` enforcement (`audit.verify_anchor_redacted`), and positional `N` baseline anchoring over chains with ID gaps (`audit.verify_anchor_gap_baseline`) — covered by the 12 R3 mutants in `scripts/mutation-check.sh`.
- **Real mode and outside-repo path guard (`init --mode real`, `status.path_ok`, real anchor guard):** creates an empty schema v3 `real` database (zero seed rows) at an explicit absolute `AGENT_CRM_DB` path outside the checkout running `crm` with `st_nlink <= 1` and runs the README CRM loop against it (`real.loop`), sets `0600` file permissions and `0700` on newly created parent directories (`real.file_mode`), and returns `refused` with file bytes unchanged on `reset` (`real.reset_refused`), missing or relative `AGENT_CRM_DB` (`real.missing_or_relative_env_refused`), an existing zero-byte file with a hint to remove it (`real.zero_byte_refused`), an in-repo path (`real.in_repo_path_refused`), a case-variant in-repo path on case-insensitive volumes (`real.case_variant_refused`, skipped on case-sensitive volumes), an in-repo symlink or an outside symlink pointing to an in-repo real DB (`real.in_repo_symlink_refused`), a hardlinked real DB (`real.hardlink_refused`), a real DB copied into `data/` across all commands except `status` (`real.copied_into_data_refused`, with `status` reporting `path_ok: false`), `init --mode real` on an existing `demo` DB (`real.init_over_demo_refused`), `verify-audit --anchor-file` inside the repo for a real DB (`real.anchor_in_repo_refused`), and macOS `/.vol` in-repo DB and anchor paths (`real.volfs_path_refused`, skipped if `/.vol` is unavailable) — covered by the 9 R4 mutants in `scripts/mutation-check.sh`.
- **Online backup and restore recipe (`backup --out`):** backs up `demo` databases (clean, broken audit chain reported with `chain_ok: false`, and concurrent WAL-mode writes with `wal_autocheckpoint=0` proving SQLite online backup API visibility and destination `head_hash` in `backup.demo`) and `real` databases outside the repository (`backup.real_outside`) returning `path`, `mode`, `db_id`, table counts, `head_hash`, and `chain_ok` read from the destination; refuses existing files (`backup.refuse_existing`), dangling symlinks (`backup.refuse_dangling_symlink`), `--out` in the same directory as the source database or its symlink target including sidecar-named source databases (`backup.refuse_same_dir`), and in-repo `--out` paths for `real` databases including case-variants, symlinks, and macOS `/.vol` paths (`backup.refuse_in_repo_real`) with `refused` leaving targets untouched; sets completed backups to mode `0400` blocking direct writes (`backup.readonly_mode`); and validates the README restore recipe (copy, `chmod 600`, `verify-audit` matching `head_hash`, `status` preserving `mode` and `db_id`, new anchor file, and `contact add` read back via `contact show` in `backup.restore_write`) — covered by the 6 R5 mutants in `scripts/mutation-check.sh`.

Harness property: `data/crm.db` in the source checkout is unchanged (or still absent) before and after the run.

### Does not guarantee

- Timestamp format strictness (offsets, lowercase `t`/`z`, fractional seconds; covered in `tests/test_crm.py`).
- `missing_actor` on `note add`, `followup add`, and `followup close`.
- Unknown top-level command (`command: null`; covered in `tests/test_crm.py`).
- Non-integer or negative `--limit` values, `--limit 1`, and `audit --limit 0` (covered in `tests/test_crm.py`).
- `db_error` > `already_closed` precedence (pre-init `followup close`).
- Missing or corrupt `demo.json` rollback (manual recipe in [`features/init-reset-safety.md`](features/init-reset-safety.md); covered in `tests/test_crm.py`).
- Invalid IDs on entry points other than the probes listed above, and empty IDs (covered in `tests/test_crm.py`).
- Acceptance of `--channel call` and `--channel meeting` (not tested anywhere).
- Non-CRM file protection on `reset` and other non-`init` commands, SQLite files with unrelated tables, and newer/unknown-mode/wrong-typed `crm_meta` fixtures (covered in `tests/test_crm.py`).
- `status` `mode=ro`-first open (not tested) and `mode=rw` retry on WAL or hot-journal regular files (hot journal, WAL, `//`-prefixed URI, directory, path under a regular file, and unreadable file covered in `tests/test_crm.py`).
- Empty `AGENT_CRM_EXPECT_MODE=` treated as unset and non-32-hex `db_id` classified as `damaged` (covered in `tests/test_crm.py`).
- Percent-encoded `status` URI paths containing `#`, `?`, `%`, or spaces (covered in `tests/test_crm.py`).
- `refused` precedence relative to `invalid_args`, `missing_actor`, `db_error`, and `not_found` (covered in `tests/test_crm.py`).
- Empty `--body`, `--summary`, `--by`, and `contact list --name` returning `invalid_args`.
- Read commands and `init` ignoring `AGENT_CRM_ACTOR`.
- `reset` on an absent DB creating missing parent directories (covered in `tests/test_crm.py`).
- Mid-transaction crash atomicity (mid-reset crash rollback covered in `tests/test_crm.py`).
- 5-second SQLite busy-timeout lock contention.
- Arbitrary filesystem or SQLite I/O failures.
- Invalid UTF-8 or `>64-bit` integer boundaries.
- 501-row max `--limit 500` saturation (not tested anywhere).
- `audit` `undecodable: true` reporting and `verify-audit` `type_error` on invalid UTF-8 / BLOB / corrupt JSON rows, full-rewrite anchor detection, ID-swap detection, `bad_ids`/`new_bad_ids` 100-item cap saturation, Round 6 repair-cannot-absorb-new-break, empty (0-byte or whitespace-only) anchor file fresh baseline overwrite with `--anchor-new`, bounded anchor integer fields (`>18` digits), single-snapshot read transaction during `verify-audit`, and unanchorable head-hash recovery hint (covered in `tests/test_crm.py`).
- B is a count of bad entries within the first N entries, not the set; tampering a known-bad row, or moving a break while keeping the count, is not detected by the prefix check.
- Detecting a truncated tail or full rewrite without an external anchor file, or detecting a tombstone added after the last anchor before the next anchor (shows only as a higher `redacted` count until anchored).
- Distinguishing a legitimate redaction from a tamper tombstone: anchors cannot tell them apart, so a legitimate redaction fails earlier lines' `R` check and requires starting a new anchor file (`--anchor-new`) while keeping the old one.
- Advancing an existing anchor file after a `new_break`: a `new_break` freezes the existing anchor file by design so new breaks are never absorbed into `B`, requiring a new anchor file (`--anchor-new`) after investigation while keeping the old one.
- Schema v2 `older` classification (demo resettable, real needs migration) and v1 `crm` reset rejection against v3 databases (covered in `tests/test_crm.py`).
- Preventing a user who has filesystem write access from dropping triggers (dropping a trigger without recreating it marks the file `damaged` so `crm` — including `verify-audit` — fails closed with `db_error`).
- Case-variant path checks on case-sensitive volumes, where `real.case_variant_refused` is recorded as skipped, and macOS `/.vol` volfs path checks where `/.vol` is unavailable, where `real.volfs_path_refused` is recorded as skipped.
- Defending the real-mode path check against a concurrent same-user process swapping path components during the check-to-open window (TOCTOU): post-open re-checks (`O_RDONLY` dev/ino, `st_nlink <= 1`, and `outside_repo`) and real-init concurrent cleanup guards narrow the window (covered in-process in `tests/test_crm.py`), but a concurrent same-user process swapping path components during the check-to-open window can still win; the guard targets mistakes, not an adversary with write access (who can edit the file anyway).
- Isolation between separate clones or worktrees: "inside the repo" means inside the checkout that runs `crm`, so another clone or worktree counts as outside.
- `init --mode real` without `demo.json` present, invalid `--mode` values, dangling symlinks outside the repo on `init --mode real`, double-slash in-repo paths, post-open TOCTOU re-checks, real-init concurrent cleanup guards, and `COMMANDS`-driven iteration over a real DB copied into `data/` (covered in `tests/test_crm.py`).
- 200x concurrent-write consistency stress on `backup` (deterministic via WAL + `wal_autocheckpoint=0` + `committed_before` in `tests/test_crm.py`; single-run WAL online-backup visibility is also guarded black-box in `backup.demo` via `backup_raw_file_copy`).
- Defending `backup --out` against a concurrent same-user process racing the by-name SQLite open (for example via a hardlink and symlink swap) to overwrite another file: keeping the `O_CREAT|O_EXCL` claim fd open for `os.fchmod(fd, 0o400)` and verifying `os.lstat(out_path)` `(st_dev, st_ino)` plus `fstat` size catches swaps without `chmod`ding or unlinking another file (covered in `tests/test_crm.py`), and `backup` then reports `db_error`, never false success, but `sqlite3.connect` still opens by pathname so a same-user process racing that open can overwrite another file.
- `backup` same-directory refusal with `-journal`/`-wal`/`-shm`/case/NFD/parent-symlink `--out` variants, existing destination SQLite sidecar refusal (`<out>-journal`, `<out>-wal`, `<out>-shm`), live rollback-journal preservation during refusal, subdirectory-of-source-dir backups succeeding, one-pass copy under a tight rollback-journal writer on a `>256`-page database, timeout bound (about 5 seconds to open plus about 5 seconds for the copy) under an exclusive source lock, partial-file unlink on mid-copy / `fchmod` / verification failure (including concurrent-inode cleanup guard), undecodable tail hash reporting (`head_hash: null, chain_ok: false`), WAL-mode source backup sidecar cleanliness, `--actor` rejection / `AGENT_CRM_ACTOR` ignoring / missing or empty `--out` / missing, non-directory, or unwritable parent directory (`Backup directory does not exist: <dir>`, `Backup directory is not a directory: <dir>`, `Permission denied creating backup: <path>`) / `AGENT_CRM_EXPECT_MODE` / absent-DB precedence on `backup`, and 10k-contact + 10k-audit backup performance (`< 1s`) (covered in `tests/test_crm.py`).
- Anything `README.md` does not promise.
- Mutants outside the 102 targeted mutants in `scripts/mutation-check.sh`.

## Launch

`agent-crm` has no background server or build step. Launch prepares an isolated copy of the repository files and initializes a fresh database from `demo.json`. Never run verification against `data/crm.db` in the working tree.

From the repository root, create a temp workspace and per-run evidence directory (failing closed before writing anything if `mktemp -d` fails), copy `crm` and `demo.json`, and initialize the database:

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
(cd "$WORK_DIR" && ./crm init)
```

Alternatively, point `AGENT_CRM_DB` inside a fresh temp directory under `/tmp` when testing directly from the repo root (use `mktemp -d` with trailing `XXXXXX` so macOS substitutes the template uniquely, and fail closed before `./crm init`):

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

The instance is ready when `./crm init` exits `0` and prints JSON with `"ok": true`, `"created": true`, `"contacts": 4`, `"notes": 3`, `"followups": 4`, `"audit_entries": 0`, and a `db_path` whose `realpath` is inside `$WORK_DIR` (or `$DB_DIR` under `/tmp` in `AGENT_CRM_DB` mode; on macOS `/tmp` resolves to `/private/tmp`).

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
- Read commands (`contact list`, `contact show`, `followup due`, `audit`, `verify-audit`, `status`, `backup`) and `init` reject `--actor` and ignore `AGENT_CRM_ACTOR`.
- Flags must use exact full names separated by spaces. Abbreviated flags, duplicate flags, and `--flag=value` syntax fail with `invalid_args`.
- Capture both exit code and raw `stdout` on every call. Assert that `stdout` is one single-line JSON object ending in `\n` with no blank lines or surrounding text, except `--help` and `-h`.
- Follow the per-feature recipes in [`features/README.md`](features/README.md) to cover all nine mapped feature areas: contacts, notes, follow-ups, audit trail, status, init and reset safety, modes and paths, backup, and error envelopes.

## Evidence

Store proof artifacts in a fresh per-run directory under `$EVIDENCE_DIR` (or under `/tmp/verify-agent-crm-evidence.<id>`). Every verification run saves a transcript (`transcript.log`) and a machine-readable summary (`summary.json`) inside its per-run directory.

For manual runs (when not using `scripts/verify-loop.sh`), record each command with a small shell wrapper that ensures `$EVIDENCE_DIR` exists and shell-quotes arguments with `printf '%q '` so every logged command is replayable:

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

At the end of a manual run, write `$EVIDENCE_DIR/summary.json` (for example `printf '{"status":"PASS","passed":true}\n' > "$EVIDENCE_DIR/summary.json"`).

Follow these proof rules for every check:

- Run the real `./crm` binary against SQLite and `demo.json`, not Python imports or mocks.
- Record the exact replayable command, exit code, `stdout`, and `stderr` for both the action and its read-back verification.
- Confirm side effects through a second user-facing read command (`contact show`, `contact list`, `followup due`, or `audit`) rather than trusting a write response alone.
- Verify error cases by asserting both the exit code (`1` or `2`) and `error.code`, and confirm failed writes append zero audit entries.
- Confirm `$REPO_DIR/data/crm.db` is unchanged (or still absent) after the run.

## Cleanup

Remove only the temporary workspace or temporary `$DB_DIR` created for the run, after verifying the path matches the expected temp-directory pattern. Never delete `$EVIDENCE_DIR`.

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

If you used `AGENT_CRM_DB` mode instead of `$WORK_DIR`, remove only `$DB_DIR` (which also removes `crm.db` and any `-journal`, `-wal`, or `-shm` sidecars inside it) after checking its pattern:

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

After cleanup, verify that this run's `transcript.log` (either `$EVIDENCE_DIR/transcript.log` for manual runs or the `Transcript file:` printed by `scripts/verify-loop.sh`) still exists and is non-empty.

## Helpers

This skill ships two executable scripts under `scripts/`:

- `scripts/verify-loop.sh`: runs the README CRM loop and black-box contract checks on an isolated temp copy, deriving expected seed IDs and rows from `demo.json`:
  - Pre-init guards, error envelopes, precedence, no-args (`./crm`) and bare-group (`./crm contact`, `./crm note`, `./crm followup`) `invalid_args` with `command: null`, and `--help` / `-h` / subcommand help plain-text exemptions.
  - `init` creation, zero-byte DB seeding, missing parent directory creation, relative `AGENT_CRM_DB` resolution from another working directory, non-SQLite and zero-table SQLite protection, and post-write `init` idempotency (verifying `created: false`, post-write counts, and persisted row read-back).
  - `contact add` trimming, duplicate organizations, full-list reads via `--limit 500`, LIKE wildcard decoy (`100x RealXCorp`) excluded by `--name "100% real_"`, mid-string non-prefix `--name` probes (`"lovelace"`, `"real_c"`), and seed-derived `--limit 2`.
  - Two notes ordered by `id` ascending and three follow-ups on the probe contact (one pair with id order matching `due_at` order, one pair with id order opposing `due_at` order, and a tie-break pair sharing `due_at`) verifying `(due_at, id)` ascending in both `contact show` and `followup due`, date-only and full-timestamp `--due` and `--as-of`, exact `due_at == as_of` boundary inclusion vs `-1s` exclusion, UTC clock-checked default `as_of`, clock-checked `created_at` and `closed_at >= created_at` on every write, close persistence, and double-close `already_closed`.
  - Input and actor guards: invalid `--kind`, blank/empty `--email`, non-integer/zero/negative IDs, extra positional arguments, invalid `--channel`, duplicate flags, invalid calendar date (`2026-02-30`), abbreviated flags, `--flag=value`, `--actor` rejected on all four read commands and `init`, `--limit` bounds (`0`, `501`), missing contact on `note add` and `followup add` (`not_found`), missing ID on `followup close` and `contact show` (`not_found`), whitespace-only `AGENT_CRM_ACTOR` and `--actor` (`missing_actor`), and trimmed actor attribution.
  - Full `audit` payload, clock-checked audit timestamps, and zero failed-write assertions, exact `--by`, default `--limit 20` verified with `>20` rows on both `contact list` and `audit`, `reset` guards, full-row `reset` read-back against every row in `demo.json` with clock-checked `reset` audit timestamp, R1 checks (`status.demo`, `legacy.refused`, `legacy.reset_rebuilds`, `reset.refuses_real`, `meta.insert_or_replace_blocked`, `expect_mode.mismatch`, `expect_mode.on_create`, `status.damaged_kind`, `status.lookalike_object`), R2 append-only checks (`audit.append_only` after `init`, `audit.append_only.after_reset` after `reset`, and `status.head_hash`), R3 `verify-audit` checks (`audit.verify_clean`, `audit.verify_edit`, `audit.verify_delete_middle`, `audit.verify_forged_row`, `audit.verify_dupkey_rewrite`, `audit.verify_anchor_prefix_ok`, `audit.verify_anchor_mismatch`, `audit.verify_anchor_truncated`, `audit.verify_anchor_missing_file`, `audit.verify_anchor_foreign_db`, `audit.verify_anchor_known_bad_new_break`, `audit.verify_anchor_known_bad_prefix`, `audit.verify_anchor_redacted`, `audit.verify_anchor_gap_baseline`), R4 real-mode and path-guard checks (`real.loop`, `real.file_mode`, `real.reset_refused`, `real.missing_or_relative_env_refused`, `real.zero_byte_refused`, `real.in_repo_path_refused`, `real.case_variant_refused`, `real.in_repo_symlink_refused`, `real.hardlink_refused`, `real.copied_into_data_refused`, `real.init_over_demo_refused`, `real.anchor_in_repo_refused`, `real.volfs_path_refused`), R5 backup and restore checks (`backup.demo`, `backup.real_outside`, `backup.refuse_existing`, `backup.refuse_dangling_symlink`, `backup.refuse_same_dir`, `backup.refuse_in_repo_real`, `backup.readonly_mode`, `backup.restore_write`), and before/after working-tree DB stat isolation.
  - Operational safety: fails closed if `mktemp -d` fails, guards `rm -rf` against unexpected paths (including `RAW_WORK_DIR` on early signals), always writes to a fresh per-run `run.<timestamp>.XXXXXX` subdirectory when `VERIFY_EVIDENCE_DIR` is set, flushes `INCOMPLETE` evidence before setup and after every step, enforces a 30s per-command timeout, and traps `INT`/`TERM` to terminate its Python driver and `./crm` child before cleanup.
  - Known gaps not driven black-box by `verify-loop.sh`: see [`### Does not guarantee`](#does-not-guarantee).
- `scripts/mutation-check.sh`: regression check applying 102 targeted contract-breaking mutants (22 round-1 + 21 round-2 + 22 round-3 + 6 R1 + 4 R2 + 12 R3 + 9 R4 + 6 R5) to temporary copies of `crm` and checking that `verify-loop.sh` exits non-zero on each at its expected failing step while exiting `0` on the unmutated control copy. The 102/102 score counts 102 targeted mutants, each caught by `verify-loop.sh` failing on its expected step; this is separate from the number of loop steps in `verify-loop.sh`. Passing 102/102 shows targeted regression detection, not exhaustive contract coverage.

Invoke `verify-loop.sh` from the repository root:

```sh
.agents/skills/verify-agent-crm/scripts/verify-loop.sh
```

To verify an alternate directory such as a scratch copy or another checkout, pass its path as the first argument:

```sh
.agents/skills/verify-agent-crm/scripts/verify-loop.sh /path/to/repo-copy
```

To check mutant detection after changing `verify-loop.sh`:

```sh
.agents/skills/verify-agent-crm/scripts/mutation-check.sh
```

Set `VERIFY_EVIDENCE_DIR=/tmp/my-evidence-dir` to control the parent directory for evidence; `verify-loop.sh` always writes each run into a fresh `run.<timestamp>.XXXXXX` subdirectory inside it so a later failing run never leaves a stale top-level `overall=PASS`. The script prints the exact evidence directory and transcript file paths on both success and failure, exits `0` when every assertion passes, and exits non-zero on any failed command or assertion.

## Maintenance

Keep `features/` and `scripts/verify-loop.sh` synchronized with `README.md` and `crm` whenever commands, flags, defaults, or error codes change:

1. Diff the CLI contract in `README.md` and `crm` against `### Guarantees` and the sub-features and recipes in `features/*.md`.
2. When `README.md` adds a promise to verify black-box, add it to `### Guarantees` (and affected `features/*.md`) first, then add the `scripts/verify-loop.sh` check and a mutant in `scripts/mutation-check.sh`. Every README behavior must be either driven by the loop or listed under `### Does not guarantee`. When a new mutant survives, either drive that behavior (and summarize it under `### Guarantees`) or list the behavior under `### Does not guarantee`; do not add loop steps for behaviors the README does not promise.
3. Run `.agents/skills/verify-agent-crm/scripts/verify-loop.sh` and `.agents/skills/verify-agent-crm/scripts/mutation-check.sh` to confirm the helper passes on clean `crm` and catches broken behavior on the expected step.
