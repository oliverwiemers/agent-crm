import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { UTC_POINT_FORMS, UTC_POINT_MAX_CHARS, utcPoint } from '../core/clock.ts';
import { cutText } from '../core/validate.ts';
import { crudCommands, encodeCursor, EXTERNAL_FIELD, getRow } from './entities.ts';
import type { EntitySpec } from './entities.ts';

export const KINDS = ['note', 'call', 'meeting', 'email', 'other'];
const SINCE_HINT = `give --since as ${UTC_POINT_FORMS}`;

export const activitySpec: EntitySpec = {
  name: 'activity', table: 'activities', idPrefix: 'act', searchField: 'body',
  addExample: '--kind call --body "Intro call, wants a quote" --person-id per_<id>',
  fields: [
    { name: 'kind', type: 'string', enum: KINDS, filter: true, description: 'note by default' },
    { name: 'body', type: 'string', required: true, maxLength: 20000 },
    { name: 'occurred_at', type: 'string', format: 'date-time', description: 'now by default' },
    { name: 'person_id', type: 'string', ref: 'people', filter: true, maxLength: 100 },
    { name: 'company_id', type: 'string', ref: 'companies', filter: true, maxLength: 100 },
    { name: 'deal_id', type: 'string', ref: 'deals', filter: true, maxLength: 100 },
    { name: 'email_id', type: 'string', settable: false },
    { name: 'created_by_agent', type: 'string', settable: false },
    EXTERNAL_FIELD,
  ],
  extraFilters: {
    since: {
      schema: { type: 'string', maxLength: UTC_POINT_MAX_CHARS, description: 'only activities that happened at or after this UTC date (2026-03-01), time (2026-03-01T09:00:00Z) or time with milliseconds (2026-03-01T09:00:00.000Z, as acrm prints times)' },
      clause(_ctx, value: string) {
        const point = utcPoint(value, 'start');
        if (point === null) throw new AcrmError('validation', `since "${cutText(value, 30)}" is not a UTC date or time in the accepted form`, SINCE_HINT);
        return { sql: 'occurred_at >= ?', params: [point] };
      },
    },
  },
  beforeWrite(ctx, existing, values) {
    const out = { ...values };
    if (!existing) {
      out.kind ??= 'note';
      out.occurred_at ??= ctx.now;
      out.created_by_agent = ctx.actor.name;
    }
    for (const link of ['person_id', 'company_id', 'deal_id']) {
      if (out[link] === undefined && existing) out[link] = existing[link];
    }
    if (out.person_id == null && out.company_id == null && out.deal_id == null) {
      throw new AcrmError('validation', 'an activity must link to a person, a company or a deal', 'pass at least one of --person-id, --company-id, --deal-id');
    }
    return out;
  },
};

/** `activity list` across everyone: each item names its person, and `before_id` continues after an activity in the list order. */
function scanList(base: CommandDef): CommandDef {
  return {
    ...base,
    summary: 'List activities across everyone (all people, companies and deals), most recently recorded first, 50 per page, unless a filter is given; each item has person_name; filter with q, kind, person_id, company_id, deal_id and since (the activity time, inclusive); page with next_cursor or before_id',
    args: {
      ...base.args,
      properties: {
        ...base.args.properties,
        before_id: { type: 'string', maxLength: 100, description: 'an activity id: only the activities after it in this list order (use the last id of the previous page); not together with cursor' },
      },
    },
    argHints: { ...base.argHints, since: SINCE_HINT },
    examples: ['acrm activity list --limit 50 --as me', 'acrm activity list --since 2026-03-01 --limit 50 --as me', 'acrm activity list --limit 50 --before-id act_<id> --as me'],
    handler(ctx, args) {
      const { before_id: beforeId, ...rest } = args;
      if (beforeId !== undefined) {
        if (rest.cursor !== undefined) throw new AcrmError('validation', 'before_id and cursor both say where to continue', 'pass only one of them: before_id <the last id of the page>, or cursor <next_cursor>');
        if (rest.sort !== undefined || rest.order !== undefined) throw new AcrmError('validation', 'before_id continues the newest-first order, not a sorted list', 'page a sorted list with --cursor <next_cursor>, or leave out --sort and --order');
        const at = getRow(ctx.db, 'activities', beforeId);
        if (!at) throw new AcrmError('not_found', `no activity with id "${cutText(beforeId, 100)}" to continue after`, 'start again without --before-id: run `acrm activity list --limit 50`');
        rest.cursor = encodeCursor(at);
      }
      const page = base.handler!(ctx, rest) as { items: Record<string, unknown>[]; next_cursor: string | null };
      const names = new Map<string, string>();
      const ids = [...new Set(page.items.map((a) => a.person_id).filter((id): id is string => typeof id === 'string'))];
      if (ids.length > 0) {
        for (const r of ctx.db.prepare(`SELECT id, name FROM people WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as unknown as { id: string; name: string }[]) names.set(r.id, r.name);
      }
      return { ...page, items: page.items.map((a) => ({ ...a, person_name: typeof a.person_id === 'string' ? names.get(a.person_id) ?? null : null })) };
    },
  };
}

export const activityCommands: CommandDef[] = crudCommands(activitySpec).map((c) => (c.name === 'activity list' ? scanList(c) : c));
