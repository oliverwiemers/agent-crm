import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { crudCommands } from './entities.ts';
import type { EntitySpec } from './entities.ts';

const KINDS = ['note', 'call', 'meeting', 'email', 'other'];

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
  ],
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

export const activityCommands: CommandDef[] = crudCommands(activitySpec);
