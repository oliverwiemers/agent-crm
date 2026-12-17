import type { SQLInputValue } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import { DAY_MS, UTC_POINT_FORMS, UTC_POINT_MAX_CHARS, dayIndex, utcPoint } from '../core/clock.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { cutText } from '../core/validate.ts';
import { tierByName } from './tiers.ts';
import { withExternalNote } from './entities.ts';

type Row = Record<string, unknown>;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
const BODY_CHARS = 500;
const TASK_CAP = 10;

interface Candidate { person: Row; tier: Row; lastInteraction: string | null; dueDay: number; overdue: number; cadence: number; id: string }

/**
 * The people whose relationship clock has run out at `asOf`, most overdue first. Only people with a tier are listed.
 * The clock is the time of the newest call, email or meeting at or before `asOf` (the person's creation time when there is none).
 * Days are whole UTC calendar days: a person is due on the day the clock's day plus the tier's days arrives.
 */
export function cadenceDue(ctx: HandlerCtx, opts: { asOf: string; tierId?: string; limit: number }): { due: Row[]; total: number; truncated: boolean } {
  const params: SQLInputValue[] = [];
  if (opts.tierId !== undefined) params.push(opts.tierId);
  const people = ctx.db.prepare(`SELECT p.id, p.name, p.email, p.company_id, p.external, p.created_at, t.id AS tier_id, t.name AS tier_name, t.cadence_days
    FROM people p JOIN tiers t ON t.id = p.tier_id${opts.tierId !== undefined ? ' WHERE t.id = ?' : ''}`).all(...params) as unknown as
    { id: string; name: string; email: string | null; company_id: string | null; external: number; created_at: string; tier_id: string; tier_name: string; cadence_days: number }[];
  const newest = new Map<string, string>();
  for (const r of ctx.db.prepare(`SELECT person_id, MAX(occurred_at) AS at FROM activities
    WHERE person_id IS NOT NULL AND kind IN ('call', 'email', 'meeting') AND occurred_at <= ? GROUP BY person_id`).all(opts.asOf) as unknown as { person_id: string; at: string }[]) newest.set(r.person_id, r.at);

  const today = dayIndex(opts.asOf);
  const found: Candidate[] = [];
  for (const p of people) {
    const lastInteraction = newest.get(p.id) ?? null;
    const dueDay = dayIndex(lastInteraction ?? p.created_at) + p.cadence_days;
    if (dueDay > today) continue;
    found.push({
      id: p.id, cadence: p.cadence_days, lastInteraction, dueDay, overdue: today - dueDay,
      person: { id: p.id, name: p.name, email: p.email, company_id: p.company_id, external: p.external === 1 },
      tier: { id: p.tier_id, name: p.tier_name, cadence_days: p.cadence_days },
    });
  }
  found.sort((a, b) => b.overdue - a.overdue || a.cadence - b.cadence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const page = found.slice(0, opts.limit);
  if (page.length === 0) return { due: [], total: found.length, truncated: false };

  // Batch last activity and open tasks for the whole page instead of 3 queries per person.
  const ids = page.map((c) => c.id);
  const placeholders = ids.map(() => '?').join(', ');

  const lastByPerson = new Map<string, { id: string; kind: string; occurred_at: string; body: string; external: number }>();
  for (const r of ctx.db.prepare(`SELECT person_id, id, kind, occurred_at, body, external FROM (
      SELECT person_id, id, kind, occurred_at, body, external,
             ROW_NUMBER() OVER (PARTITION BY person_id ORDER BY occurred_at DESC, id DESC) AS rn
      FROM activities WHERE person_id IN (${placeholders}) AND occurred_at <= ?
    ) WHERE rn = 1`).all(...ids, opts.asOf) as unknown as { person_id: string; id: string; kind: string; occurred_at: string; body: string; external: number }[]) {
    lastByPerson.set(r.person_id, r);
  }

  const tasksByPerson = new Map<string, { items: Row[]; total: number }>();
  for (const r of ctx.db.prepare(`SELECT person_id, id, title, due_at, external,
      COUNT(*) OVER (PARTITION BY person_id) AS total,
      ROW_NUMBER() OVER (PARTITION BY person_id ORDER BY due_at IS NULL, due_at, created_at, id) AS rn
    FROM tasks WHERE person_id IN (${placeholders}) AND status = 'open'`).all(...ids) as unknown as { person_id: string; id: string; title: string; due_at: string | null; external: number; total: number; rn: number }[]) {
    let entry = tasksByPerson.get(r.person_id);
    if (entry === undefined) { entry = { items: [], total: r.total }; tasksByPerson.set(r.person_id, entry); }
    if (r.rn <= TASK_CAP) entry.items.push({ id: r.id, title: r.title, due_at: r.due_at, external: r.external === 1 });
  }

  const due = page.map((c) => {
    const last = lastByPerson.get(c.id);
    const taskBucket = tasksByPerson.get(c.id);
    const tasks = taskBucket ? taskBucket.items : [];
    const taskTotal = taskBucket ? taskBucket.total : 0;
    const clippedBody = last ? cutText(last.body, BODY_CHARS) : '';
    return {
      person: c.person, tier: c.tier, last_interaction_at: c.lastInteraction,
      last_activity: last ? { id: last.id, kind: last.kind, occurred_at: last.occurred_at, body: clippedBody, body_truncated: clippedBody !== last.body, external: last.external === 1 } : null,
      due_at: new Date(c.dueDay * DAY_MS).toISOString(), overdue_days: c.overdue,
      open_tasks: { items: tasks, total: taskTotal, truncated: taskTotal > tasks.length },
    };
  });
  return { due, total: found.length, truncated: found.length > due.length };
}

const AS_OF_HINT = `give --as-of as ${UTC_POINT_FORMS}`;

const due: CommandDef = {
  name: 'cadence due', kind: 'read', role: 'reader',
  summary: 'List the people whose relationship clock has run out, most overdue first: each with tier, last call, email or meeting, last activity of any kind, days overdue and open tasks. A note does not move the clock. Only people with a tier are listed. Returns as_of, due, total and truncated',
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      as_of: { type: 'string', maxLength: UTC_POINT_MAX_CHARS, description: 'a UTC date (2026-03-01, meaning the end of that day), time (2026-03-01T09:00:00Z) or time with milliseconds (2026-03-01T09:00:00.000Z, as acrm prints times); now by default. Activities after it are ignored' },
      tier: { type: 'string', maxLength: 100, description: 'only people in this tier (a name from `tier list`)' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `default ${DEFAULT_LIMIT}` },
    },
  },
  argHints: { as_of: AS_OF_HINT },
  examples: ['acrm cadence due --as me', 'acrm cadence due --tier key --limit 50 --as me', 'acrm cadence due --as-of 2026-03-01 --as me'],
  handler(ctx, args) {
    let asOf = ctx.now;
    if (args.as_of !== undefined) {
      const point = utcPoint(args.as_of, 'end');
      if (point === null) throw new AcrmError('validation', `as_of "${cutText(String(args.as_of), 30)}" is not a UTC date or time in the accepted form`, AS_OF_HINT);
      asOf = point;
    }
    const tierId = args.tier === undefined ? undefined : tierByName(ctx.db, args.tier).id;
    return withExternalNote({ as_of: asOf, ...cadenceDue(ctx, { asOf, tierId, limit: args.limit ?? DEFAULT_LIMIT }) });
  },
};

export const cadenceCommands: CommandDef[] = [due];
