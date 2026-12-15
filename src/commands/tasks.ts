import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { crudCommands, EXTERNAL_FIELD, updateEntity } from './entities.ts';
import type { EntitySpec } from './entities.ts';
import { cutText } from '../core/validate.ts';

const STATUSES = ['open', 'done', 'cancelled'];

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
    EXTERNAL_FIELD,
  ],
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
  summary: 'Mark a task done and record when',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 100 } } },
  examples: ['acrm task done tsk_<id> --as me'],
  handler: (ctx, args) => updateEntity(ctx, taskSpec, args.id, { status: 'done' }),
};

export const taskCommands: CommandDef[] = [...crudCommands(taskSpec), done];
