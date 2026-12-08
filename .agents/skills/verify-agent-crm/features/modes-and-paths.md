# Modes and paths

I create `real` databases outside the repository with strict file permissions and rely on path guards to block in-repo, relative, symlinked, hardlinked, or cross-mode access on every command except `status`.

## Tasks
| Task | An agent wants to | Command | Expected envelope | Proof step |
| --- | --- | --- | --- | --- |
| `modes.init_real` | initialize an empty `real` database outside the repo and run the CRM loop | `./crm init --mode real` | exit 0; `ok: true`, `command: "init"`, `mode: "real"`, `data{db_path,created:true,contacts:0,notes:0,followups:0,audit_entries:0}` | `real.loop` |
| `modes.real_permissions` | create a `real` database with `0600` file mode and `0700` new parent dirs | `./crm init --mode real` | exit 0; `ok: true`, `command: "init"`, `mode: "real"`, `data{db_path,created:true}` | `real.file_mode` |
| `modes.missing_or_relative_env` | refuse `real` DB creation or reads when `AGENT_CRM_DB` is unset or relative | `./crm init --mode real` | exit 1; `ok: false`, `error.code: "refused"` | `real.missing_or_relative_env_refused` |
| `modes.zero_byte_refused` | refuse `init --mode real` on an existing zero-byte file | `./crm init --mode real` | exit 1; `ok: false`, `command: "init"`, `error.code: "refused"` | `real.zero_byte_refused` |
| `modes.mode_switch_refused` | refuse switching mode on an existing database via `init --mode` | `./crm init --mode real` | exit 1; `ok: false`, `command: "init"`, `error.code: "refused"` | `real.init_over_demo_refused` |
| `modes.in_repo_refused` | refuse `real` DB paths inside the checkout running `crm` or copied into `data/` | `./crm init --mode real` | exit 1; `ok: false`, `error.code: "refused"` | `real.in_repo_path_refused`, `real.copied_into_data_refused` |
| `modes.symlink_and_hardlink_refused` | refuse `real` DB access via in-repo/into-repo symlinks or hardlinks (`st_nlink > 1`) | `./crm contact list` | exit 1; `ok: false`, `error.code: "refused"` | `real.in_repo_symlink_refused`, `real.hardlink_refused` |
| `modes.anchor_in_repo_refused` | refuse `verify-audit --anchor-file` inside the repo for a `real` database | `./crm verify-audit --anchor-file <path> --anchor-new` | exit 1; `ok: false`, `command: "verify-audit"`, `error.code: "refused"` | `real.anchor_in_repo_refused` |
| `modes.case_variant_refused` | refuse case-variant in-repo paths for a `real` database on case-insensitive volumes | `./crm init --mode real` | exit 1; `ok: false`, `error.code: "refused"` (platform-skipped on case-sensitive volumes) | `real.case_variant_refused` |
| `modes.volfs_path_refused` | refuse macOS `/.vol` in-repo DB and anchor paths for a `real` database | `./crm init --mode real` | exit 1; `ok: false`, `error.code: "refused"` (platform-skipped without `/.vol`) | `real.volfs_path_refused` |

## Gotchas
- `init --mode real` refuses an existing zero-byte file with a hint to remove it, whereas `demo` `init` treats a zero-byte file as absent and seeds it.
- "Inside the repo" means inside the checkout running `crm`; another clone or worktree counts as outside.
- `real.case_variant_refused` is skipped on case-sensitive filesystems, and `real.volfs_path_refused` is skipped where macOS `/.vol` is unavailable.
- A concurrent same-user process swapping path components during check-to-open (TOCTOU) can still win; the guard targets mistakes, not a local adversary.
