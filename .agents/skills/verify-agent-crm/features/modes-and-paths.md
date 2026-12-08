# Modes and paths

Modes and paths enforces the boundary between `demo` and `real` databases: `init --mode real` creates an empty schema v3 database with `0600` file permissions and `0700` new parent directories only at an explicit absolute `AGENT_CRM_DB` path outside the checkout running `crm` with `st_nlink <= 1`, refuses existing zero-byte or `demo` files, blocks every command except `status` when a `real` database fails the path rule, and requires `verify-audit --anchor-file` for a `real` database to live outside the repository.

## Sub-features

- `real-mode-init-and-loop` creates an empty `real` database (zero seed rows) at an explicit outside-repo path, supports the full CRM loop (`contact add`, `note add`, `followup add`, `followup due`, `contact show`, `followup close`, `audit`, `verify-audit`) with top-level `mode: "real"`, refuses `init --mode real` over an existing zero-byte file (with a hint to remove it) or an existing `demo` database, and refuses `init --mode demo` over an existing `real` database.
- `real-mode-file-permissions` creates new parent directories for `init --mode real` with mode `0700` and pre-creates the database file with `O_CREAT|O_EXCL` and mode `0600`, leaving pre-existing parent directories untouched.
- `real-mode-path-guard` refuses `init --mode real` and every command other than `status` on a `real` database when `AGENT_CRM_DB` is unset or relative, inside the checkout running `crm` (including case-variant paths on case-insensitive volumes, in-repo symlinks, outside symlinks pointing to an in-repo real DB, and macOS `/.vol` paths into the repo), hardlinked (`st_nlink > 1`), or copied into `data/`, and refuses `verify-audit --anchor-file` inside the repository (including `/.vol` paths) for a `real` database, leaving file bytes unchanged while `status` answers with `path_ok: false`.

## How to get to it (user POV)

- Run `AGENT_CRM_DB=/tmp/outside/crm.db ./crm init --mode real` in a terminal.
- Run `AGENT_CRM_DB=/tmp/outside/crm.db ./crm status` in a terminal.
- Run `AGENT_CRM_DB=/tmp/outside/crm.db ./crm verify-audit --anchor-file /tmp/outside/crm.anchor --anchor-new` in a terminal.

## Driving it with ./crm

Preconditions:

- `$WORK_DIR` is the isolated temp workspace created by `verify-loop.sh`, holding a fresh copy of `crm` and `demo.json` (which acts as the checkout running `crm`).
- `$REAL_DIR` is a fresh temporary directory outside `$WORK_DIR` (for example under `/tmp`) so its paths satisfy the outside-repo rule.
- `AGENT_CRM_DB`, `AGENT_CRM_ACTOR`, and `AGENT_CRM_EXPECT_MODE` are unset unless passed explicitly on a command.

- **Initialize a `real` database and run the CRM loop.** Run `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm init --mode real`. Exit code is `0`, top-level `mode` is `"real"`, `data.created` is `true`, and all four table counts are `0`. Run `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm status`: `data.mode` is `"real"`, `data.kind` is `"current"`, and `data.path_ok` is `true`. Run `contact add`, `note add`, `followup add`, `followup due`, `contact show`, `followup close`, `audit`, and `verify-audit --anchor-file "$REAL_DIR/loop.anchor" --anchor-new`: every command exits `0` with top-level `mode: "real"`.
- **Check file and new directory permissions.** Under a permissive umask (`0022`), run `AGENT_CRM_DB="$REAL_DIR/new_parent/nested/perm.db" ./crm init --mode real`. Exit code is `0`, `perm.db` has mode `0600`, both `new_parent` and `new_parent/nested` have mode `0700`, and `$REAL_DIR`'s mode is unchanged.
- **Refuse `reset` on a `real` database.** Run `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm reset --yes --actor triage-agent`. Exit code is `1`, `error.code` is `"refused"`, and `loop.db` bytes are unchanged.
- **Refuse missing or relative `AGENT_CRM_DB`.** Run `./crm init --mode real` with `AGENT_CRM_DB` unset, and run `(cd "$REAL_DIR" && AGENT_CRM_DB="rel.db" "$WORK_DIR/crm" init --mode real)`. Both exit `1` with `error.code` equal to `"refused"` and create no file. Running `(cd "$REAL_DIR" && AGENT_CRM_DB="loop.db" "$WORK_DIR/crm" contact list)` exits `1` with `"refused"`, while `status` exits `0` with `data.path_ok: false`.
- **Refuse an existing zero-byte file on `init --mode real`.** Create an empty file `: > "$REAL_DIR/zero.db"` and run `AGENT_CRM_DB="$REAL_DIR/zero.db" ./crm init --mode real`. Exit code is `1`, `error.code` is `"refused"`, `error.message` includes a hint to remove the file, and `zero.db` stays `0` bytes.
- **Refuse paths inside the repo, case-variants, symlinks, and hardlinks.**
  - Run `AGENT_CRM_DB="$WORK_DIR/inside.db" ./crm init --mode real`: exits `1` with `"refused"` and creates no file.
  - On a case-insensitive volume (recorded as skipped on a case-sensitive volume), run `AGENT_CRM_DB="<case-variant-of-WORK_DIR>/case.db" ./crm init --mode real`: exits `1` with `"refused"` and creates no file.
  - Create a symlink `ln -s "$REAL_DIR/loop.db" "$WORK_DIR/link.db"` and an outside symlink pointing to an in-repo real DB copy `ln -s "$WORK_DIR/in_repo_sym_target.db" "$REAL_DIR/outside_to_in_repo.db"`: `contact list` and `init --mode real` exit `1` with `"refused"` leaving target bytes unchanged, while `status` exits `0` with `data.path_ok: false`.
  - On macOS when `/.vol` is available (recorded as skipped otherwise), address `$WORK_DIR/data` as `/.vol/<st_dev>/<st_ino>`: `init --mode real`, `contact list`, and `verify-audit --anchor-file` via that `/.vol` prefix all exit `1` with `"refused"` leaving bytes unchanged and creating no files, while `status` exits `0` with `data.path_ok: false`.
  - Hardlink a copy (`ln "$REAL_DIR/hl_a.db" "$REAL_DIR/hl_b.db"`): `contact list` and `init` exit `1` with `"refused"` leaving bytes unchanged, while `status` exits `0` with `data.path_ok: false`.
- **Refuse a `real` database copied into `data/`.** Copy `$REAL_DIR/loop.db` to `$WORK_DIR/data/crm.db`. With `AGENT_CRM_DB` unset, every command other than `status` exits `1` with `"refused"` and leaves bytes unchanged, while `./crm status` exits `0` with `mode: "real"`, `data.kind: "current"`, and `data.path_ok: false`.
- **Refuse mode switch on existing databases.** Run `AGENT_CRM_DB="$REAL_DIR/existing_demo.db" ./crm init --mode real` against a `demo` DB and `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm init --mode demo` against a `real` DB. Both exit `1` with `"refused"` and leave file bytes unchanged.
- **Refuse in-repo `--anchor-file` for a `real` database.** Run `AGENT_CRM_DB="$REAL_DIR/loop.db" ./crm verify-audit --anchor-file "$WORK_DIR/bad.anchor" --anchor-new` (and against an existing anchor file or in-repo symlink to `$REAL_DIR/loop.anchor`). All exit `1` with `error.code` equal to `"refused"`, no `error.details`, and no file created or modified.
- **Proof.** `verify-loop.sh` checks the behavior, and its `transcript.log` records all command outputs, permission checks, and byte-equality checks.

## Gotchas

- "Inside the repo" means inside the checkout running `crm` (in `verify-loop.sh`, `$WORK_DIR`). Another clone or temporary directory outside `$WORK_DIR` counts as outside.
- `init --mode real` on an existing zero-byte file is `refused` (with a hint to remove it), whereas `demo` `init` treats a zero-byte file as absent and seeds it.
- On a case-sensitive filesystem, the case-variant path check cannot apply and `verify-loop.sh` records it as skipped; similarly, `real.volfs_path_refused` is recorded as skipped when macOS `/.vol` paths are unavailable.
- A concurrent same-user process swapping path components during the check-to-open window (TOCTOU) can still win despite post-open re-checks; the guard targets mistakes, not an adversary with write access (who can edit the file anyway).
- `status` is exempt from both `AGENT_CRM_EXPECT_MODE` and real-mode path refusal so callers can inspect `data.path_ok` and `data.expect_mode_ok` directly.
