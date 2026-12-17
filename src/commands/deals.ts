import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { getPolicy } from './policy.ts';
import { DEFAULT_PIPELINE, pipelineByName, pipelineName, pipelineOf, stagesHint } from './pipelines.ts';
import { stmt } from '../core/stmt.ts';
import { checkDealAgainstItems } from './products.ts';
import { runAutomations } from './automations.ts';
import { crudCommands, EXTERNAL_FIELD, updateEntity } from './entities.ts';
import type { EntitySpec } from './entities.ts';
import { DAY_MS } from '../core/clock.ts';
import { cutText } from '../core/validate.ts';

const CLOSED = ['won', 'lost'];

function checkStage(pipeline: { name: string; stages: string[] }, stage: unknown): string {
  if (typeof stage !== 'string' || !pipeline.stages.includes(stage)) {
    throw new AcrmError('validation', `"${cutText(String(stage), 100)}" is not a stage of the ${pipeline.name} pipeline`, stagesHint(pipeline, typeof stage === 'string' ? stage : 'new-stage'));
  }
  return stage;
}

/** A deal as an agent sees it: `pipeline` (its name, "default" for none) in place of `pipeline_id`. */
function showDeal(db: DatabaseSync, row: Record<string, unknown>, pipelineNames?: Map<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in row) {
    const value = row[key];
    if (key !== 'pipeline_id') { out[key] = value; continue; }
    if (typeof value !== 'string') out.pipeline = DEFAULT_PIPELINE;
    else if (pipelineNames !== undefined) out.pipeline = pipelineNames.get(value) ?? DEFAULT_PIPELINE;
    else out.pipeline = pipelineName(db, value);
  }
  return out;
}

function showDeals(db: DatabaseSync, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (rows.length === 0) return [];
  let hasPipeline = false;
  for (let i = 0; i < rows.length; i++) {
    if (typeof rows[i]!.pipeline_id === 'string') { hasPipeline = true; break; }
  }
  const names = new Map<string, string>();
  if (hasPipeline) {
    for (const p of stmt(db, 'SELECT id, name FROM pipelines').all() as { id: string; name: string }[]) names.set(p.id, p.name);
  }
  const out = new Array<Record<string, unknown>>(rows.length);
  for (let i = 0; i < rows.length; i++) out[i] = showDeal(db, rows[i]!, names);
  return out;
}

export const dealSpec: EntitySpec = {
  name: 'deal', table: 'deals', idPrefix: 'deal', searchField: 'title',
  addExample: '--title "Pilot, 20 seats" --amount 12000 --company-id com_<id>',
  fields: [
    { name: 'title', type: 'string', required: true },
    { name: 'company_id', type: 'string', ref: 'companies', filter: true, maxLength: 100 },
    { name: 'person_id', type: 'string', ref: 'people', filter: true, maxLength: 100 },
    { name: 'pipeline', type: 'string', maxLength: 40, pattern: '^[a-z0-9][a-z0-9-]{0,39}$', nullable: true, filter: true, byName: { column: 'pipeline_id', find: pipelineByName }, description: 'the pipeline the deal is on (see `pipeline list`); "default" (or null) for the default one, which is the deals.stages policy' },
    { name: 'stage', type: 'string', filter: true, maxLength: 40, description: 'one of its pipeline\'s stages (`pipeline list`); the first stage by default. Entering won or lost sets closed_at' },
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
    if (existing !== undefined) checkDealAgainstItems(ctx.db, existing, out);
    const moved = Object.hasOwn(out, 'pipeline_id') && (existing === undefined || out.pipeline_id !== existing.pipeline_id);
    const pipeline = pipelineOf(ctx.db, (Object.hasOwn(out, 'pipeline_id') ? out.pipeline_id : existing?.pipeline_id ?? null) as string | null);
    if (!existing) {
      out.stage = out.stage === undefined ? pipeline.stages[0]! : checkStage(pipeline, out.stage);
      if (out.currency === undefined) out.currency = getPolicy<string>(ctx.db, 'deals.default_currency');
    } else if (out.stage !== undefined) checkStage(pipeline, out.stage);
    else if (moved && !pipeline.stages.includes(existing.stage as string)) {
      throw new AcrmError('validation', `the deal is at stage "${cutText(String(existing.stage), 40)}", which the ${pipeline.name} pipeline does not have`, `give --stage too: one of ${pipeline.stages.join(', ')}`);
    }
    if (out.stage !== undefined) {
      const wasClosed = existing !== undefined && CLOSED.includes(existing.stage as string);
      const isClosed = CLOSED.includes(out.stage as string);
      if (isClosed && !wasClosed) out.closed_at = ctx.now;
      else if (!isClosed && wasClosed) out.closed_at = null;
    }
    return out;
  },
  show: showDeal,
  showMany: showDeals,
  /** A new deal, or one that enters a stage (or another pipeline), sets off the automations for it, in the same operation. */
  afterWrite(ctx, row, existing) {
    let changed = false;
    if (existing === undefined) changed = runAutomations(ctx, 'deal_added', 'deals', row) || changed;
    if (existing === undefined || row.stage !== existing.stage || row.pipeline_id !== existing.pipeline_id) changed = runAutomations(ctx, 'deal_stage', 'deals', row) || changed;
    return changed;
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
  summary: 'Move a deal to another stage of its pipeline; entering won or lost sets closed_at, leaving them clears it',
  args: { type: 'object', additionalProperties: false, required: ['id', 'stage'], properties: { id: { type: 'string', minLength: 1, maxLength: 100 }, stage: { type: 'string', maxLength: 40 } } },
  examples: ['acrm deal move deal_<id> --stage negotiation --as me', 'acrm deal move deal_<id> --stage won --as me --reason "<why>"'],
  handler: (ctx, args) => updateEntity(ctx, dealSpec, args.id, { stage: args.stage }),
};

export const dealCommands: CommandDef[] = [...crudCommands(dealSpec), move];
