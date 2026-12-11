// The checks `doctor` runs that need the database, and the helpers every check uses.
import type { DatabaseSync } from 'node:sqlite';
import { shellWord } from '../core/shell.ts';
import type { Runtime } from '../core/types.ts';
import { cutText } from '../core/validate.ts';
import { launcherPath } from './install.ts';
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
  return pass('cadence', 'warn', `${tiers.length} tiers (${tiers.map((t) => `${t.name} every ${t.cadence_days} days`).join(', ')}); ${people} people on the cadence`);
}
