import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { line } from './hint.ts';
import { stmt } from './stmt.ts';
import { getPolicy } from '../commands/policy.ts';

/** The two limits, as an agent's own setting and as policy keys (agents.<key>). */
export const LIMIT_KEYS = ['changes_per_hour', 'deletes_per_hour'] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];
/** An agent's own limits: a key that is present overrides the policy, and null there means no cap for that agent. */
export type Limits = Partial<Record<LimitKey, number | null>>;
export const MAX_LIMIT = 1_000_000;
const HOUR_MS = 3_600_000;

const isLimit = (v: unknown): v is number | null => v === null || (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_LIMIT);

/** An agent's stored limits, or null for none. A stored value that does not parse limits every change to zero, so a damaged row fails closed. */
export function readLimits(text: string | null): Limits | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      && Object.entries(parsed).every(([k, v]) => (LIMIT_KEYS as readonly string[]).includes(k) && isLimit(v))) return parsed as Limits;
  } catch { /* falls through to the closed limits */ }
  return { changes_per_hour: 0, deletes_per_hour: 0 };
}

export interface Effective { limit: number | null; source: 'agent' | 'policy' }
/** The limits that apply to an agent: its own where set, the policy's otherwise. */
export function effectiveLimits(db: DatabaseSync, own: Limits | null): Record<LimitKey, Effective> {
  const pick = (key: LimitKey): Effective => (own !== null && Object.hasOwn(own, key)
    ? { limit: own[key]!, source: 'agent' }
    : { limit: getPolicy<number | null>(db, `agents.${key}`), source: 'policy' });
  return { changes_per_hour: pick('changes_per_hour'), deletes_per_hour: pick('deletes_per_hour') };
}

/**
 * Rows the agent's successful operations changed and deleted in the hour before `now`, plus those of the operation `opId` that is still
 * open (its changes are written, its log entry is not yet).
 */
export function recentChanges(db: DatabaseSync, agentId: string, now: string, opId: string | null): { changes: number; deletes: number } {
  const since = new Date(Date.parse(now) - HOUR_MS).toISOString();
  const row = stmt(db, `SELECT COUNT(*) AS changes, COALESCE(SUM(kind = 'delete'), 0) AS deletes FROM audit_change
    WHERE op_id IN (SELECT id FROM audit_op WHERE agent_id = ? AND ok = 1 AND change_count > 0 AND ts > ?) OR op_id = ?`).get(agentId, since, opId ?? '') as { changes: number; deletes: number };
  return { changes: row.changes, deletes: row.deletes };
}

/** Built-in commands that never DELETE rows from audited tables, so they never need audit_change scanned for deletes. */
const NON_DELETING_COMMANDS: ReadonlySet<string> = new Set([
  'person add', 'person update', 'person upsert',
  'company add', 'company update', 'company upsert',
  'deal add', 'deal update', 'deal move',
  'activity add', 'activity update',
  'task add', 'task update', 'task done',
  'email draft', 'email update', 'email record', 'email received', 'email send', 'email resolve',
  'template add', 'template update', 'template upsert',
  'tier add', 'tier set',
  'field add', 'field update',
  'pipeline add', 'pipeline update',
  'product add', 'product update', 'product upsert',
  'item add', 'item update',
  'automation add', 'automation update',
  'stakeholder add', 'stakeholder update',
  'relation add', 'relation update',
  'view save', 'suppression add',
  'agent register', 'agent update', 'agent scope', 'agent limit', 'policy set',
]);

const deleteCountCache = new WeakMap<DatabaseSync, Map<string, number>>();
const MAX_CACHED_OPS = 4096;

function deletesByOps(db: DatabaseSync, ops: { id: string; command: string }[]): number {
  if (ops.length === 0) return 0;
  let map = deleteCountCache.get(db);
  if (map === undefined) { map = new Map(); deleteCountCache.set(db, map); }
  let total = 0;
  const missing: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (NON_DELETING_COMMANDS.has(op.command)) continue;
    const hit = map.get(op.id);
    if (hit !== undefined) total += hit;
    else missing.push(op.id);
  }
  if (missing.length > 0) {
    // Query missing committed ops in chunks of 500; audit_change.kind for committed ops is append-only/immutable.
    for (let i = 0; i < missing.length; i += 500) {
      const chunk = missing.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      const found = new Map<string, number>();
      for (const r of db.prepare(`SELECT op_id, COUNT(*) AS n FROM audit_change WHERE op_id IN (${placeholders}) AND kind = 'delete' GROUP BY op_id`).all(...chunk) as { op_id: string; n: number }[]) {
        found.set(r.op_id, r.n);
      }
      if (map.size + chunk.length > MAX_CACHED_OPS) map.clear();
      for (let j = 0; j < chunk.length; j++) {
        const id = chunk[j]!;
        const n = found.get(id) ?? 0;
        map.set(id, n);
        total += n;
      }
    }
  }
  return total;
}

/**
 * Refuses the operation `opId`, whose changes are made but not committed, when it takes the agent over a limit: every row it changed
 * in the last hour counts, this operation's included. The caller rolls the whole operation back.
 */
export function checkLimits(db: DatabaseSync, agent: { id: string; name: string; limits: string | null }, now: string, opId: string): void {
  const limits = effectiveLimits(db, readLimits(agent.limits));
  const changeLimit = limits.changes_per_hour.limit;
  const deleteLimit = limits.deletes_per_hour.limit;
  if (changeLimit === null && deleteLimit === null) return;

  // Fast path: check total changes via audit_op's index and cache immutable delete counts per committed op.
  const since = new Date(Date.parse(now) - HOUR_MS).toISOString();
  const recentOps = stmt(db, 'SELECT id, command, change_count FROM audit_op WHERE agent_id = ? AND ok = 1 AND change_count > 0 AND ts > ?').all(agent.id, since) as { id: string; command: string; change_count: number }[];
  let prevChanges = 0;
  for (let i = 0; i < recentOps.length; i++) prevChanges += recentOps[i]!.change_count;
  const own = stmt(db, "SELECT COUNT(*) AS changes, COALESCE(SUM(kind = 'delete'), 0) AS deletes FROM audit_change WHERE op_id = ?").get(opId) as { changes: number; deletes: number };
  const totalChanges = prevChanges + own.changes;
  if ((changeLimit === null || totalChanges <= changeLimit) && (deleteLimit === null || totalChanges <= deleteLimit)) return;

  const totalDeletes = deleteLimit === null
    ? 0
    : own.deletes + deletesByOps(db, recentOps);
  if ((deleteLimit === null || totalDeletes <= deleteLimit) && (changeLimit === null || totalChanges <= changeLimit)) return;
  for (const [key, used, mine, what] of [['deletes_per_hour', totalDeletes, own.deletes, 'deleted'], ['changes_per_hour', totalChanges, own.changes, 'changed']] as const) {
    const { limit, source } = limits[key];
    if (limit === null || used <= limit) continue;
    const raise = source === 'agent'
      ? line('agent limit', `${agent.name} --${key.replaceAll('_', '-')} <number>`)
      : line('policy set', `agents.${key} <number>`);
    throw new AcrmError('policy_blocked',
      `this would make ${used} rows ${what} by "${agent.name}" in the last hour (${mine} by this command); the limit is ${limit} (${source === 'agent' ? 'its own' : `the policy agents.${key}`})`,
      `nothing was changed. Stop and tell the person what you were doing: a limit stops an agent that runs away. Go on once earlier changes are more than an hour old; if the person approves more now, an admin raises the limit with \`${raise}\``,
      { reason: key === 'deletes_per_hour' ? 'delete_limit' : 'change_limit', limit, source, in_last_hour: used, this_command: mine });
  }
}
