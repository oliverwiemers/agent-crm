import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { crudCommands, EXTERNAL_FIELD, getRow, insertRow, present, updateEntity, updateRow } from './entities.ts';
import { DAY_MS } from '../core/clock.ts';
import type { HandlerCtx } from '../core/registry.ts';
import type { EntitySpec } from './entities.ts';
import { cutText } from '../core/validate.ts';

const STATUSES = ['open', 'done', 'cancelled'];
export const REPEAT_PATTERN = '^[1-9][0-9]{0,2}[dwm]$';
const MAX_STEPS = 100_000;

type Row = Record<string, unknown>;

/** `iso` plus `months` calendar months, the day of the month kept or, past the month's end, its last day. */
function addMonths(iso: string, months: number): string {
  const d = new Date(iso);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString();
}

/** The next due time of a repeating task: the first step after `now`, counted from its due time (or from now when it had none). */
export function nextDue(due: string | null, repeat: string, now: string): string {
  const n = Number(repeat.slice(0, -1));
  const unit = repeat.slice(-1);
  const anchor = due ?? now;
  const step = (k: number): string => (unit === 'm' ? addMonths(anchor, k * n) : new Date(Date.parse(anchor) + k * n * (unit === 'w' ? 7 : 1) * DAY_MS).toISOString());
  for (let k = 1; k <= MAX_STEPS; k++) {
    const at = step(k);
    if (at > now) return at;
  }
  return step(MAX_STEPS);
}

/** When a repeating task is done, adds the next one (once: `next_task_id` remembers it) and returns it. */
function rollOver(ctx: HandlerCtx, row: Row): Row | null {
  if (row.status !== 'done' || typeof row.repeat !== 'string' || !new RegExp(REPEAT_PATTERN).test(row.repeat)) return null;
  if (typeof row.next_task_id === 'string' && getRow(ctx.db, 'tasks', row.next_task_id)) return null;
  const next = insertRow(ctx, 'tasks', {
    title: row.title, body: row.body ?? null, due_at: nextDue(typeof row.due_at === 'string' ? row.due_at : null, row.repeat, ctx.now), status: 'open',
    person_id: row.person_id ?? null, company_id: row.company_id ?? null, deal_id: row.deal_id ?? null, assigned_agent: row.assigned_agent ?? null,
    repeat: row.repeat, external: row.external === true,
  });
  updateRow(ctx, 'tasks', row.id as string, { next_task_id: next.id });
  return next;
}

export const taskSpec: EntitySpec = {
  name: 'task', table: 'tasks', idPrefix: 'tsk', searchField: 'title',
  addExample: '--title "Send the quote" --due-at 2026-03-01T09:00:00Z --person-id per_<id>',
  fields: [
    { name: 'title', type: 'string', required: true },
    { name: 'body', type: 'string', maxLength: 20000 },
    { name: 'due_at', type: 'string', format: 'date-time' },
    { name: 'status', type: 'string', enum: STATUSES, description: 'open by default; done sets completed_at' },
    { name: 'person_id', type: 'string', ref: 'people', filter: true, maxLength: 100 },
    { name: 'company_id', type: 'string', ref: 'companies', filter: true, maxLength: 100 },
    { name: 'deal_id', type: 'string', ref: 'deals', filter: true, maxLength: 100 },
    { name: 'assigned_agent', type: 'string', ref: 'agents', filter: true, maxLength: 63, description: 'the name of a registered agent' },
    { name: 'completed_at', type: 'string', settable: false },
    { name: 'repeat', type: 'string', pattern: REPEAT_PATTERN, maxLength: 4, nullable: true, description: 'repeat every N days, weeks or months, such as 1d, 2w or 3m (N up to 999); when the task is done, the next one is added, due one step after its due time (and after now); null stops it' },
    { name: 'next_task_id', type: 'string', settable: false },
    EXTERNAL_FIELD,
  ],
  afterWrite(ctx, row, existing) {
    if (existing?.status !== 'done') rollOver(ctx, row);
  },
  beforeWrite(ctx, existing, values) {
    const out = { ...values };
    if (!existing) out.status ??= 'open';
    if (out.status !== undefined) {
      const wasDone = existing?.status === 'done';
      if (out.status === 'done' && !wasDone) out.completed_at = ctx.now;
      else if (out.status !== 'done' && wasDone) out.completed_at = null;
    }
    return out;
  },
  extraFilters: {
    status: {
      schema: { type: 'string', enum: [...STATUSES, 'all'], default: 'open', description: 'open by default; all lists every status' },
      clause: (_ctx, status: string) => (status === 'all' ? null : { sql: 'status = ?', params: [status] }),
    },
    due_before: {
      schema: { type: 'string', format: 'date-time', description: 'only tasks due before this time' },
      clause(_ctx, at: string) {
        const t = Date.parse(at);
        if (Number.isNaN(t)) throw new AcrmError('validation', `due_before "${cutText(at, 100)}" is not a real time`, 'give due_before as an ISO-8601 time such as 2026-03-01T09:00:00Z');
        return { sql: 'due_at < ?', params: [new Date(t).toISOString()] };
      },
    },
    overdue: {
      schema: { type: 'boolean', description: 'true: only open tasks whose due time has passed' },
      clause: (ctx, overdue: boolean) => (overdue ? { sql: "status = 'open' AND due_at < ?", params: [ctx.now] } : null),
    },
  },
};

const done: CommandDef = {
  name: 'task done', kind: 'write', role: 'writer', positional: ['id'],
  summary: 'Mark a task done and record when; a task with repeat gets its next one, returned as next',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 100 } } },
  examples: ['acrm task done tsk_<id> --as me'],
  handler(ctx, args) {
    const row = updateEntity(ctx, taskSpec, args.id, { status: 'done' });
    const next = typeof row.next_task_id === 'string' ? getRow(ctx.db, 'tasks', row.next_task_id) : undefined;
    return next ? { ...row, next: present(next) } : row;
  },
};

export const taskCommands: CommandDef[] = [...crudCommands(taskSpec), done];
