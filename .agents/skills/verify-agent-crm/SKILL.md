---
name: verify-agent-crm
description: "Drive the ./crm CLI in agent-crm against an isolated temp copy, assert JSON output and side effects, and preserve evidence transcripts. Use before shipping changes to crm, demo.json, or CLI behavior."
---

# Verify agent-crm

Run black-box verification of `./crm` against the CLI contract in [`README.md`](../../../README.md) before shipping changes to `crm`, `demo.json`, or CLI behavior. See [`features/README.md`](features/README.md) for the agent-facing feature map.

## Safety rule

Never run verification against `data/crm.db` in the working tree; use the helper scripts below (`verify-loop.sh`, `mutation-check.sh`) and the unit test suite (`python3 -m unittest discover -s tests`). `verify-loop.sh` creates temp directories with `mktemp -d` (and Python `tempfile.mkdtemp` for its real-mode temp directory) and `mutation-check.sh` uses Python `tempfile.mkdtemp`; both clean up only the temp directories they created (and `verify-loop.sh` never removes its evidence directory). `verify-loop.sh` copies `crm` and `demo.json` into a fresh `/tmp/verify-agent-crm-work.*` directory, scrubs `AGENT_CRM_DB`, `AGENT_CRM_ACTOR`, and `AGENT_CRM_EXPECT_MODE`, and checks that `data/crm.db` in the source checkout is unchanged (or still absent) afterward.

## Running verification

From the repository root, run the unit test suite first (Python 3.9+ required; also run under the newest Python you have):

```sh
python3 -m unittest discover -s tests
```

Then run the verification loop (optionally passing an alternate repo directory as the first argument):

```sh
.agents/skills/verify-agent-crm/scripts/verify-loop.sh
```

To verify mutant detection after changing `verify-loop.sh`, `crm`, or `scripts/anchor-publish.sh` (also accepts an optional `[SOURCE_DIR]` argument). Most mutants patch `crm`; the ones listed in `MUTANT_TARGETS` patch `scripts/anchor-publish.sh` instead and run the loop with the patched script next to unchanged copies of the other anchor scripts:

```sh
.agents/skills/verify-agent-crm/scripts/mutation-check.sh
```

### Environment variables

- `VERIFY_EVIDENCE_DIR` (`verify-loop.sh`): parent directory for evidence. When set, each run writes `transcript.log`, `summary.json`, `evidence.md`, and `evidence.json` into a fresh `run.<timestamp>.XXXXXX` subdirectory (otherwise `/tmp/verify-agent-crm-evidence.<timestamp>.XXXXXX`) and prints the exact paths on both pass and fail. `mutation-check.sh` sets this internally to a temp directory it removes on exit.
- `VERIFY_PYTHON` (`verify-loop.sh`, `mutation-check.sh`): Python 3.9+ executable for the driver scripts (default: `python3`).
- `MUTANT_SHARD` (`mutation-check.sh`): `k/n` (1-based, `1 <= k <= n`) runs only the mutants at index `i` with `i % n == k-1` in the script's fixed order, prints `shard k/n: X of Y mutants`, and the summary counts only that shard. The unmutated control run still runs in every shard. Unset or empty runs all mutants; an invalid value exits 2 before anything runs. CI's `mutants` job sets it from the `shard` matrix in `.github/workflows/verify.yml`.
- `MUTANT_LIST_ONLY` (`mutation-check.sh`): `1` prints the selected mutant names (one per line, respecting `MUTANT_SHARD`) and exits 0 without running the control or any mutant.
- `MUTANT_VERIFY_TIMEOUT` (`mutation-check.sh`): per-run timeout in seconds (positive integer, default 600) for each `verify-loop.sh` subprocess, control and mutants alike. On timeout the whole process group is killed; a timed-out control fails the script (exit 1) with a message naming the limit, and a timed-out mutant is reported as `[TIMEOUT]` and counted as not caught. An invalid value exits 2 before anything runs.

## Evidence

At the end of every run (pass or fail), `verify-loop.sh` generates `evidence.md` and `evidence.json` in the per-run evidence directory (`VERIFY_EVIDENCE_DIR` or `/tmp/verify-agent-crm-evidence.<timestamp>.XXXXXX`). `evidence.md` maps every task in [`features/README.md`](features/README.md) to its PASS/FAIL/SKIP/NOT RUN status alongside the verbatim commands, exit codes, and stdout JSON envelopes from `transcript.log`. To regenerate a report standalone from an existing evidence directory:

```sh
python3 .agents/skills/verify-agent-crm/scripts/evidence_report.py --evidence-dir <dir> [--features <dir>]
```

GitHub Actions (`.github/workflows/verify.yml`) runs the unit tests and `verify-loop.sh` on Python 3.9 and 3.15, uploads the evidence artifacts, and posts or updates one sticky PR comment with the per-task evidence table.

## Limits

- **Scope:** `verify-loop.sh` drives a subset of the `README.md` contract; `tests/test_crm.py` covers more. Known untested include: `--channel meeting` acceptance, `--limit 500` saturation at 501 rows, and `status` `mode=ro`-first open. `mutation-check.sh` provides targeted regression detection, not exhaustive contract coverage. When `README.md` adds a promise, add a loop step and a mutant, or list it here as a known limit. The mutant set only grows: never delete a mutant without a replacement.
- **Same-user path races (TOCTOU):** post-open re-checks on real-mode opens and `fchmod`/`lstat` checks on `backup --out` narrow the race window (`backup` reports `db_error`, never false success), but a concurrent same-user process swapping paths during check-to-open or racing SQLite's by-name open can still win. The guards target mistakes, not an adversary with write access.
- **Trigger removal:** anyone with write access can drop triggers; dropping one without recreating it, or recreating it with different SQL, marks the DB `damaged`, so every command except `status` (including `verify-audit`) returns `db_error`.
- **Triggers off per connection:** `audit.trigger_off_gap` shows that a client can switch the schema v5 data triggers off (`sqlite3 .dbconfig enable_trigger off`, Python `setconfig`) with no schema change; only reconcile on `real` databases detects it. The step uses the `sqlite3` CLI on `PATH`, falls back to `Connection.setconfig` (Python 3.12+), and is skipped when neither exists. Fixture edits that must go around the triggers drop and recreate them identically in one transaction.
- **White-box steps:** `audit.audited_write_one_row` loads `crm` as a module to call `audited_write` directly, because no CLI path makes a data statement change zero rows. `migrate.rollback_on_failure` loads `crm` as a module and replaces one migration helper with a fault (a consistent rewrite of the old head, a neutered `crm_meta` trigger, a raised error), because a correct migration never fails its own post-checks; the in-process runs are recorded in `transcript.log` like CLI runs, with a `# in-process` line naming the fault.
- **Migrate fixtures:** the `migrate.*` steps copy `tests/fixtures/v3-*.db` and `v4-*.db` (built by the released v3/v4 `crm` from git history with `tests/make_fixtures.py`) from `SOURCE_DIR/tests/fixtures`, or from this checkout when `SOURCE_DIR` has none (as in `mutation-check.sh`). `tests/test_crm.py` rebuilds them from git history and compares them logically; that test is skipped in a shallow clone.
- **Anchor-file integrity:** an anchor file detects truncated tails and full rewrites only if the user who can rewrite the DB cannot also rewrite or truncate the anchor file.
- **Anchor publishing:** the `anchor.*` steps run `scripts/anchor-publish.sh` and `scripts/anchor-verify.sh` (copied from `SOURCE_DIR/scripts`, or from this checkout when `SOURCE_DIR` has none) against local bare repositories in the loop's real-mode temp directory; no network service is contacted. `receive.denyNonFastForwards` stands in for branch protection, a `pre-receive` hook that refuses every push stands in for an unwritable remote, and a missing path for an unreachable one. What publishing does not detect (a deliberate attacker with a push credential, anything an agent does to the publisher without OS isolation, the window since the last publish) is in [`docs/anchor-publishing.md`](../../../docs/anchor-publishing.md#what-it-does-not-detect).
- **`B`-count semantics:** `B` counts bad entries in the first `N` entries, not their set. Tampering a known-bad row or moving a break while keeping the count is not detected by the prefix check.
- **Redaction vs. tamper and frozen anchors:** anchors cannot tell a legitimate redaction tombstone from a tamper tombstone (a new tombstone shows only as a higher `redacted` count until anchored, and redacting an anchored row fails earlier lines' `R` check by design). A `new_break` likewise freezes the anchor file so new breaks are never absorbed into `B`. Start a new anchor file (`--anchor-new`) and keep the old one.
- **Clone isolation:** "inside the repo" means the checkout running `crm`; another clone or worktree counts as outside.
- **Platform skips:** `real.case_variant_refused` is skipped on case-sensitive volumes, and `real.volfs_path_refused` is skipped where macOS `/.vol` is unavailable.
