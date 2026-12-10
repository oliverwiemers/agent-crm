# agent-crm feature map

Each feature file lists what an agent wants to do with `./crm`, the command to run, the expected exit code and JSON envelope, and the `verify-loop.sh` step that proves it.
Every task ID `<feature>.<task>` is unique across this directory, and every proof step names a recorded step in [`scripts/verify-loop.sh`](../scripts/verify-loop.sh).
Running `verify-loop.sh` drives the real CLI in an isolated `/tmp` copy and writes `evidence.md` and `evidence.json` with verbatim commands, exit codes, and JSON envelopes.
The loop supplies the actor via `--actor` or the `AGENT_CRM_ACTOR` env var, so recorded commands in `evidence.md` may show either.
[`tests/test_feature_map.py`](../../../../tests/test_feature_map.py) checks mechanically that every task's proof steps exist in `verify-loop.sh`, every loop step is cited, every CLI command is mapped, and every feature file is linked below.
Behaviors not proven by `verify-loop.sh` are listed under each file's `Gotchas` instead of in the `Tasks` table.
Default demo seed counts are proven by the `init` step in [`init-reset-safety.md`](./init-reset-safety.md).

## Features

- [Contacts](./contacts.md): add people or organizations, search them by name, and inspect a contact's full history.
- [Notes](./notes.md): attach timestamped notes or email interactions to a contact, list notes across contacts newest first with paging, and catch missing contacts or bad channels.
- [Follow-ups](./followups.md): schedule due follow-ups, query what is due now or by a cutoff, and close completed items.
- [Cadence](./cadence.md): group contacts into relationship tiers with a cadence in days, change tiers and cadences with audit entries, and list who is due for outreach with `cadence due`.
- [Audit trail](./audit-trail.md): inspect write attribution newest first, filter by actor, and verify the hash chain and anchor files.
- [Status](./status.md): inspect any database path read-only for file kind, mode, schema version, `head_hash`, and guard checks.
- [Init and reset safety](./init-reset-safety.md): initialize or reset demo databases safely while protecting non-CRM, legacy, and real files.
- [Modes and paths](./modes-and-paths.md): create `real` databases outside the repo with strict permissions and path guards.
- [Backup](./backup.md): snapshot databases into read-only backups in a separate directory and follow the restore flow.
- [Migration](./migration.md): upgrade schema v3/v4 files to v5 in place with `crm migrate` after a verified backup, keeping the audit chain and earlier anchors valid.
- [Anchor publishing](./anchor-publish.md): check an anchor file read-only with `verify-audit --anchor-readonly`, publish anchor lines to a separate git repository with `scripts/anchor-publish.sh`, and re-check the published history from a fresh clone with `scripts/anchor-verify.sh`.
- [Error envelope](./error-envelope.md): rely on strict flag parsing, deterministic error precedence, exit codes, and plain-text `--help`.
