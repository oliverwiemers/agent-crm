import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { getPolicy } from './policy.ts';
import { crudCommands, EXTERNAL_FIELD, updateEntity } from './entities.ts';
import type { EntitySpec } from './entities.ts';
import { line } from '../core/hint.ts';
import { DAY_MS } from '../core/clock.ts';
import { cutText } from '../core/validate.ts';

const CLOSED = ['won', 'lost'];

function checkStage(ctx: HandlerCtx, stage: unknown): string {
  const stages = getPolicy<string[]>(ctx.db, 'deals.stages');
  if (typeof stage !== 'string' || !stages.includes(stage)) {
    throw new AcrmError('validation', `"${cutText(String(stage), 100)}" is not a deal stage`, `use one of: ${stages.join(', ')}; with the person's approval an admin can change them with \`${line('policy set', `deals.stages '${JSON.stringify([...stages, '<new stage>'])}'`)}\``, { stages });
  }
  return stage;
}

export const dealSpec: EntitySpec = {
  name: 'deal', table: 'deals', idPrefix: 'deal', searchField: 'title',
  addExample: '--title "Pilot, 20 seats" --amount 12000 --company-id com_<id>',
  fields: [
    { name: 'title', type: 'string', required: true },
    { name: 'company_id', type: 'string', ref: 'companies', filter: true, maxLength: 100 },
    { name: 'person_id', type: 'string', ref: 'people', filter: true, maxLength: 100 },
    { name: 'stage', type: 'string', filter: true, maxLength: 40, description: 'one of the deals.stages policy; the first stage by default. Entering won or lost sets closed_at' },
    { name: 'amount', type: 'number', minimum: 0 },
    { name: 'currency', type: 'string', pattern: '^[A-Z]{3}$', description: 'three upper-case letters; the deals.default_currency policy by default' },
    { name: 'expected_close', type: 'string', format: 'date' },
    { name: 'closed_at', type: 'string', settable: false },
    { name: 'tags', type: 'tags' },
    { name: 'custom', type: 'custom' },
    EXTERNAL_FIELD,
  ],
  beforeWrite(ctx, existing, values) {
    const out = { ...values };
    if (!existing) {
      out.stage = out.stage === undefined ? getPolicy<string[]>(ctx.db, 'deals.stages')[0]! : checkStage(ctx, out.stage);
      if (out.currency === undefined) out.currency = getPolicy<string>(ctx.db, 'deals.default_currency');
    } else if (out.stage !== undefined) checkStage(ctx, out.stage);
    if (out.stage !== undefined) {
      const wasClosed = existing !== undefined && CLOSED.includes(existing.stage as string);
      const isClosed = CLOSED.includes(out.stage as string);
      if (isClosed && !wasClosed) out.closed_at = ctx.now;
      else if (!isClosed && wasClosed) out.closed_at = null;
    }
    return out;
  },
  extraFilters: {
    open: {
      schema: { type: 'boolean', description: 'true: only deals not won or lost; false: only won or lost' },
      clause: (_ctx, open: boolean) => ({ sql: `stage ${open ? 'NOT IN' : 'IN'} ('won', 'lost')`, params: [] }),
    },
    stale_days: {
      schema: { type: 'integer', minimum: 0, maximum: 36500, description: 'only deals with no linked activity and no update in the last N days' },
      clause(ctx, days: number) {
        const cutoff = new Date(Date.parse(ctx.now) - days * DAY_MS).toISOString();
        return { sql: 'updated_at < ? AND NOT EXISTS (SELECT 1 FROM activities a WHERE a.deal_id = deals.id AND a.occurred_at >= ?)', params: [cutoff, cutoff] };
      },
    },
  },
};

const move: CommandDef = {
  name: 'deal move', kind: 'write', role: 'writer', positional: ['id'],
  summary: 'Move a deal to another stage; entering won or lost sets closed_at, leaving them clears it',
  args: { type: 'object', additionalProperties: false, required: ['id', 'stage'], properties: { id: { type: 'string', minLength: 1, maxLength: 100 }, stage: { type: 'string', maxLength: 40 } } },
  examples: ['acrm deal move deal_<id> --stage negotiation --as me', 'acrm deal move deal_<id> --stage won --as me --reason "<why>"'],
  handler: (ctx, args) => updateEntity(ctx, dealSpec, args.id, { stage: args.stage }),
};

export const dealCommands: CommandDef[] = [...crudCommands(dealSpec), move];
