// The checks `doctor` runs that need the database, and the helpers every check uses.
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { checkAnchorFile, checkAnchorPath } from '../core/anchor-file.ts';
import { MIGRATIONS } from '../core/migrations.ts';
import { line } from '../core/hint.ts';
import { launcherPath, pullCommand } from '../core/launcher.ts';
import { triggerProblems } from '../core/triggers.ts';
import { shellWord } from '../core/shell.ts';
import type { Runtime } from '../core/types.ts';
import { cutText } from '../core/validate.ts';
import { getPolicy } from './policy.ts';
import { SEED_TIERS } from './tiers.ts';

export interface Check { name: string; ok: boolean; level: 'error' | 'warn'; detail: string; fix: string | null }

export const pass = (name: string, level: Check['level'], detail: string): Check => ({ name, ok: true, level, detail, fix: null });
export const fail = (name: string, level: Check['level'], detail: string, fix: string): Check => ({ name, ok: false, level, detail, fix });
/** A command line for a doctor fix: the absolute launcher, shell-quoted, so nothing depends on PATH. */
export const cmd = (rt: Runtime, rest: string): string => `${shellWord(launcherPath(rt))} ${rest}`;
export const reason = (e: unknown): string => cutText(e instanceof Error ? e.message : String(e), 200);

/** Tiers are what makes `cadence due` say anything; a home with none is told the three commands that make the usual ones. */
export function cadenceCheck(rt: Runtime, raw: DatabaseSync): Check {
  const hasTable = raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tiers'").get() !== undefined;
  const tiers = hasTable ? raw.prepare('SELECT name, cadence_days FROM tiers ORDER BY cadence_days, name').all() as { name: string; cadence_days: number }[] : [];
  if (tiers.length === 0) {
    const fix = SEED_TIERS.map(([name, days]) => cmd(rt, `tier add --name ${name} --cadence-days ${days} --as <your-name>`)).join('; ');
    return fail('cadence', 'warn', 'no cadence tiers, so no one is ever due for a touch', fix);
  }
  const people = (raw.prepare('SELECT COUNT(*) AS n FROM people WHERE tier_id IS NOT NULL').get() as { n: number }).n;
  return pass('cadence', 'warn', `${tiers.length} ${tiers.length === 1 ? 'tier' : 'tiers'} (${tiers.map((t) => `${t.name} every ${t.cadence_days} ${t.cadence_days === 1 ? 'day' : 'days'}`).join(', ')}); ${people} ${people === 1 ? 'person' : 'people'} on the cadence`);
}

/** The newest `*.db` file in backups/ (whatever wrote it, `backup` or a migration) and its age; a warning level that is never a failure. */
export function backupsCheck(rt: Runtime): Check {
  let newest: { name: string; at: number } | null = null;
  try {
    for (const e of readdirSync(rt.paths.backupsDir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.db')) continue;
      const at = statSync(join(rt.paths.backupsDir, e.name)).mtimeMs;
      if (newest === null || at > newest.at) newest = { name: e.name, at };
    }
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') return fail('backups', 'warn', `the backups directory ${rt.paths.backupsDir} could not be read (${reason(e)})`, `chmod 700 ${shellWord(rt.paths.backupsDir)}`);
  }
  if (newest === null) return pass('backups', 'warn', `no backup yet; make one with ${cmd(rt, 'backup --as <your-name>')}`);
  const hours = Math.max(0, Math.floor((Date.parse(rt.deps.clock.now()) - newest.at) / 3_600_000));
  const age = hours < 48 ? `${hours} ${hours === 1 ? 'hour' : 'hours'}` : `${Math.floor(hours / 24)} days`;
  return pass('backups', 'warn', `newest backup: ${newest.name}, ${age} old`);
}

/** The triggers are what write the audit log; any difference from what this version generates means writes are refused. */
export function triggersCheck(rt: Runtime, raw: DatabaseSync, version: number): Check {
  const newest = Math.max(...MIGRATIONS.map((m) => m.version));
  if (version < newest) return pass('triggers', 'error', 'not compared: the next command migrates the database and regenerates the triggers');
  const problems = triggerProblems(raw);
  if (problems.length === 0) return pass('triggers', 'error', `${(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get() as { n: number }).n} triggers match this version`);
  return fail('triggers', 'error', `${problems.length} trigger problem(s), the first: ${problems.slice(0, 5).join('; ')}`,
    `the database triggers do not match this version of acrm; do not write; restore from backup or upgrade. Backups are in ${rt.paths.backupsDir}. Run ${cmd(rt, 'doctor')} on a restored copy before writing to it, and try an older backup if its triggers check also fails. `
    + `\`${line('update')}\` is refused as well; to upgrade, ${pullCommand(rt)}, then run \`${cmd(rt, 'doctor')}\` again`);
}

/** The anchor file is a copy of the log's checkpoints kept outside the agents' reach. Unset, the check passes and says that no anchor file is set; set, a missing, wrong or stale file is an error. */
export function anchorCheck(rt: Runtime, raw: DatabaseSync): Check {
  const path = getPolicy<string | null>(raw, 'audit.anchor_path');
  if (path === null) return pass('anchor', 'warn', 'no anchor file is set (policy audit.anchor_path)');
  const confirm = cmd(rt, 'audit verify --as <your-name>');
  const another = `set another path with ${cmd(rt, 'policy set audit.anchor_path <path> --as <your-name> --reason "<why>" --attest-human "<the person\'s words>"')}`;
  const problem = checkAnchorPath(rt, path);
  if (problem !== null) {
    const fix = problem.kind === 'unreadable' && problem.folder !== undefined
      ? `give your account access to that folder with chmod u+rx ${shellWord(problem.folder)}, then run ${confirm}; or ${another}`
      : another;
    return fail('anchor', 'error', `${path}: ${problem.detail}`, fix);
  }
  let ageMs: number | null = null;
  try { const st = statSync(path); if (st.isFile()) ageMs = Math.max(0, Date.parse(rt.deps.clock.now()) - st.mtimeMs); } catch { /* no age without a file */ }
  const hours = ageMs === null ? null : Math.floor(ageMs / 3_600_000);
  const age = hours === null ? 'never confirmed' : `last confirmed ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const checked = checkAnchorFile(raw, path);
  if (!checked.ok) {
    const state = `${age}; ${checked.checkpoints} ${checked.checkpoints === 1 ? 'checkpoint' : 'checkpoints'}`;
    const detail = `${checked.detail} (${state})`;
    const dir = dirname(path);
    const fixes: Record<string, string> = {
      missing: (() => { try { if (statSync(dir).isDirectory()) return `run ${confirm} to start the file`; } catch { /* no directory */ } return `plug in the drive or mount the folder that holds ${dir}, or create the directory, then run ${confirm}`; })(),
      unreadable: `make the file readable and writable by your account with chmod 600 ${shellWord(path)}, then run ${confirm}`,
      not_a_file: another,
      too_large: `keep the old file, and ${another}`,
      bad_line: 'compare the file with a backup of it; do not delete the anchor file, because a deleted file hides what was wrong with it. '
        + `Or, after a restore from a backup, this file describes the old log: keep it, set audit.anchor_path to a new file with ${cmd(rt, 'policy set audit.anchor_path <new-path> --as <your-name> --reason "<why>" --attest-human "<the person\'s words>"')}, then run ${confirm}`,
    };
    return fail('anchor', 'error', detail, fixes[checked.problem] ?? another);
  }
  const maxHours = getPolicy<number>(raw, 'audit.anchor_max_age_hours');
  const detail = `${path}: ${checked.detail}; ${age}`;
  if (ageMs !== null && ageMs > maxHours * 3_600_000) return fail('anchor', 'error', `${detail}; the limit is ${maxHours} ${maxHours === 1 ? 'hour' : 'hours'}`, `run ${confirm}`);
  return pass('anchor', 'error', detail);
}
