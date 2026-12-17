// Several pipelines: the default one is the deals.stages and deals.win_probability policies, as it always was; `pipeline add`
// makes another (hiring, partnerships) with its own stages, which always hold won and lost, and its own win probabilities.
// A deal names its pipeline by name (`--pipeline hiring`); one that names none is on the default pipeline.
import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { line } from '../core/hint.ts';
import { cutText } from '../core/validate.ts';
import { stmt } from '../core/stmt.ts';
import { deleteRow, insertRow, updateRow } from './entities.ts';
import { getPolicy, soundness, STAGE } from './policy.ts';

type Row = Record<string, unknown>;

export const DEFAULT_PIPELINE = 'default';
const NAME_PATTERN = '^[a-z0-9][a-z0-9-]{0,39}$';
const NAME = { type: 'string', minLength: 1, maxLength: 40, pattern: NAME_PATTERN, description: 'the pipeline\'s name: lower-case letters, digits and hyphens; "default" is the one the deals.stages policy describes' } as const;
const STAGES = { type: 'array', minItems: 3, maxItems: 50, items: { type: 'string', pattern: STAGE }, description: 'the stages in order, each once, with "won" and "lost", such as ["sourced","interview","offer","won","lost"]; a new deal starts at the first' } as const;
const PROBABILITIES = { type: 'object', description: 'open stage names to a number from 0 to 1, such as {"offer":0.7}; `report pipeline` weights open deals by it' } as const;

/** A pipeline named by a deal: the default one is no row (null). */
export function pipelineByName(db: DatabaseSync, name: string): { id: string | null } {
  if (name === DEFAULT_PIPELINE) return { id: null };
  const row = stmt(db, 'SELECT id FROM pipelines WHERE name = ?').get(name) as { id: string } | undefined;
  if (row === undefined) throw new AcrmError('not_found', `no pipeline named "${cutText(name, 40)}"`, 'run `acrm pipeline list` to see the pipelines; "default" is the one every deal is on unless it names another');
  return { id: row.id };
}

export function pipelineName(db: DatabaseSync, id: unknown): string {
  if (typeof id !== 'string') return DEFAULT_PIPELINE;
  return (stmt(db, 'SELECT name FROM pipelines WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? DEFAULT_PIPELINE;
}

/** The stages and win probabilities of a pipeline (null: the default one, from the policies). */
export function pipelineOf(db: DatabaseSync, id: string | null): { name: string; stages: string[]; probabilities: Record<string, number> } {
  if (id === null) return { name: DEFAULT_PIPELINE, stages: getPolicy<string[]>(db, 'deals.stages'), probabilities: getPolicy<Record<string, number>>(db, 'deals.win_probability') };
  const row = stmt(db, 'SELECT name, stages, win_probability FROM pipelines WHERE id = ?').get(id) as { name: string; stages: string; win_probability: string };
  return { name: row.name, stages: JSON.parse(row.stages) as string[], probabilities: JSON.parse(row.win_probability) as Record<string, number> };
}

/** How an agent changes a pipeline's stages: the policy for the default one, `pipeline update` for the others. */
export function stagesHint(pipeline: { name: string; stages: string[] }, extra: string): string {
  const change = pipeline.name === DEFAULT_PIPELINE
    ? `\`${line('policy set', `deals.stages '${JSON.stringify([...pipeline.stages, extra])}'`)}\``
    : `\`${line('pipeline update', `${pipeline.name} --stages '${JSON.stringify([...pipeline.stages, extra])}'`)}\``;
  return `use one of: ${pipeline.stages.join(', ')} (the ${pipeline.name} pipeline); with the person's approval an admin can change them with ${change}`;
}

function checkStages(stages: string[]): void {
  const problem = soundness('deals.stages', stages);
  if (problem !== null) throw new AcrmError('validation', problem.replace('deals.stages', 'stages'), 'list each stage once, with "won" and "lost", such as ["sourced","interview","offer","won","lost"]');
}

function checkProbabilities(probabilities: Record<string, unknown>, stages: string[]): void {
  const problem = soundness('deals.win_probability', probabilities)
    ?? Object.keys(probabilities).filter((s) => !stages.includes(s)).map((s) => `win_probability names "${cutText(s, 40)}", which is not an open stage of this pipeline`)[0] ?? null;
  if (problem !== null) throw new AcrmError('validation', problem.replace('deals.win_probability', 'win_probability'), `map open stages (${stages.filter((s) => s !== 'won' && s !== 'lost').join(', ')}) to numbers from 0 to 1`);
}

function dealCounts(db: DatabaseSync, id: string | null): { open: number; total: number } {
  const r = db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(stage NOT IN ('won', 'lost')), 0) AS open FROM deals WHERE pipeline_id IS ?").get(id) as { total: number; open: number };
  return { open: Number(r.open), total: Number(r.total) };
}

function show(db: DatabaseSync, row: Row): Row {
  return {
    id: row.id, name: row.name, stages: JSON.parse(String(row.stages)) as unknown, win_probability: JSON.parse(String(row.win_probability)) as unknown,
    description: row.description, default: false, deals: dealCounts(db, String(row.id)), created_at: row.created_at, updated_at: row.updated_at,
  };
}

function showDefault(db: DatabaseSync): Row {
  const p = pipelineOf(db, null);
  return { id: null, name: DEFAULT_PIPELINE, stages: p.stages, win_probability: p.probabilities, description: 'the deals.stages and deals.win_probability policies', default: true, deals: dealCounts(db, null) };
}

const requirePipeline = (ctx: HandlerCtx, name: string): Row => {
  if (name === DEFAULT_PIPELINE) {
    throw new AcrmError('validation', 'the default pipeline is the deals.stages and deals.win_probability policies', `change it with \`${line('policy set', 'deals.stages \'[...]\'')}\`, with the person's approval`);
  }
  const row = ctx.db.prepare('SELECT * FROM pipelines WHERE name = ?').get(name) as Row | undefined;
  if (row === undefined) throw new AcrmError('not_found', `no pipeline named "${cutText(name, 40)}"`, 'run `acrm pipeline list` to see the pipelines');
  return { ...row };
};

const addCommand: CommandDef = {
  name: 'pipeline add', kind: 'write', role: 'admin', positional: ['name'],
  summary: 'Add a pipeline beside the default one, with its own stages (always with won and lost) and win probabilities, such as hiring or partnerships. A deal joins it with `deal add --pipeline <name>`',
  args: {
    type: 'object', additionalProperties: false, required: ['name', 'stages'],
    properties: { name: NAME, stages: STAGES, win_probability: PROBABILITIES, description: { type: ['string', 'null'], maxLength: 500, description: 'what the pipeline is for' } },
  },
  examples: [`acrm pipeline add hiring --stages '["sourced","interview","offer","won","lost"]' --win-probability '{"offer":0.7}' --as me`],
  handler(ctx, args) {
    if (args.name === DEFAULT_PIPELINE) throw new AcrmError('validation', '"default" is the name of the default pipeline', 'pick another name');
    if (ctx.db.prepare('SELECT 1 FROM pipelines WHERE name = ?').get(args.name) !== undefined) {
      throw new AcrmError('conflict', `a pipeline named "${args.name}" exists`, `change it with \`${line('pipeline update', `${args.name} --stages '[...]'`)}\`, or pick another name`);
    }
    checkStages(args.stages);
    const probabilities = (args.win_probability ?? {}) as Record<string, unknown>;
    checkProbabilities(probabilities, args.stages);
    return show(ctx.db, insertRow(ctx, 'pipelines', { name: args.name, stages: JSON.stringify(args.stages), win_probability: JSON.stringify(probabilities), description: args.description ?? null }));
  },
};

const updateCommand: CommandDef = {
  name: 'pipeline update', kind: 'write', role: 'admin', positional: ['name'],
  summary: 'Change a pipeline: its stages (refused while a deal of it is at a stage the new list leaves out), win probabilities, description, or its name (--rename). The default pipeline is changed with `policy set deals.stages`',
  args: {
    type: 'object', additionalProperties: false, required: ['name'],
    properties: {
      name: NAME, rename: { ...NAME, description: 'a new name' }, stages: STAGES, win_probability: PROBABILITIES,
      description: { type: ['string', 'null'], maxLength: 500, description: 'what the pipeline is for; null for none' },
    },
  },
  examples: [`acrm pipeline update hiring --stages '["sourced","screen","interview","offer","won","lost"]' --as me`, 'acrm pipeline update hiring --rename recruiting --as me'],
  handler(ctx, args) {
    const row = requirePipeline(ctx, args.name);
    const patch: Row = {};
    if (args.rename !== undefined && args.rename !== row.name) {
      if (args.rename === DEFAULT_PIPELINE || ctx.db.prepare('SELECT 1 FROM pipelines WHERE name = ?').get(args.rename) !== undefined) {
        throw new AcrmError('conflict', `the name "${args.rename}" is taken`, 'pick another name');
      }
      patch.name = args.rename;
    }
    const stages = (args.stages ?? JSON.parse(String(row.stages))) as string[];
    if (args.stages !== undefined) {
      checkStages(stages);
      const stranded = ctx.db.prepare('SELECT stage, COUNT(*) AS n FROM deals WHERE pipeline_id = ? AND stage NOT IN (SELECT value FROM json_each(?)) GROUP BY stage ORDER BY stage')
        .all(String(row.id), JSON.stringify(stages)) as { stage: string; n: number }[];
      if (stranded.length > 0) {
        throw new AcrmError('conflict', `deals of this pipeline are at stages the new list leaves out: ${stranded.map((s) => `${s.stage} (${s.n})`).join(', ')}`,
          `move them first, for example \`${line('deal list', `--pipeline ${String(row.name)} --stage ${stranded[0]!.stage}`)}\` then \`deal move\`, or keep those stages`, { stages: stranded.map((s) => ({ ...s })) });
      }
      patch.stages = JSON.stringify(stages);
    }
    const probabilities = (args.win_probability ?? JSON.parse(String(row.win_probability))) as Record<string, unknown>;
    checkProbabilities(probabilities, stages);
    if (args.win_probability !== undefined) patch.win_probability = JSON.stringify(probabilities);
    if (args.description !== undefined) patch.description = args.description;
    return show(ctx.db, updateRow(ctx, 'pipelines', String(row.id), patch));
  },
};

const deleteCommand: CommandDef = {
  name: 'pipeline delete', kind: 'write', role: 'admin', positional: ['name'],
  summary: 'Delete a pipeline that no deal is on (move its deals to another pipeline first, or delete them)',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: NAME } },
  examples: ['acrm pipeline delete hiring --as me'],
  handler(ctx, args) {
    const row = requirePipeline(ctx, args.name);
    const n = dealCounts(ctx.db, String(row.id)).total;
    if (n > 0) {
      throw new AcrmError('conflict', `${n} deal(s) are on the ${String(row.name)} pipeline`, `move them first, for example \`${line('deal update', `deal_<id> --pipeline default --stage lead`)}\` (\`${line('deal list', `--pipeline ${String(row.name)}`)}\` lists them)`);
    }
    deleteRow(ctx, 'pipelines', String(row.id), false);
    return { id: row.id, name: row.name, deleted: true };
  },
};

const getCommand: CommandDef = {
  name: 'pipeline get', kind: 'read', role: 'reader', positional: ['name'],
  summary: 'One pipeline by name, "default" included: its stages, win probabilities and how many deals are on it (open and all)',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: NAME } },
  examples: ['acrm pipeline get hiring --as me'],
  handler: (ctx, args) => (args.name === DEFAULT_PIPELINE ? showDefault(ctx.db) : show(ctx.db, requirePipeline(ctx, args.name))),
};

const listCommand: CommandDef = {
  name: 'pipeline list', kind: 'read', role: 'reader',
  summary: 'Every pipeline, the default one first: stages, win probabilities and deal counts',
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm pipeline list --as me'],
  handler(ctx) {
    const rows = (ctx.db.prepare('SELECT * FROM pipelines ORDER BY name').all() as Row[]).map((r) => show(ctx.db, { ...r }));
    return { items: [showDefault(ctx.db), ...rows] };
  },
};

export const pipelineCommands: CommandDef[] = [addCommand, getCommand, listCommand, updateCommand, deleteCommand];
