// Simple automations: when a deal enters a stage, a deal is added or a person is added, add a task (linked to the record, due in N
// days, optionally assigned) and/or a tag. They run inside the operation that set them off, so their rows are in its log entry, one
// `audit revert` undoes both, and a failure rolls the whole operation back. An admin sets them up; they act for every agent.
import type { DatabaseSync } from 'node:sqlite';
import { DAY_MS } from '../core/clock.ts';
import { AcrmError } from '../core/errors.ts';
import { line } from '../core/hint.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { stmt } from '../core/stmt.ts';
import { cutText } from '../core/validate.ts';
import type { Schema } from '../core/validate.ts';
import { deleteRow, getRow, insertRow, updateRow } from './entities.ts';
import { pipelineByName, pipelineName, pipelineOf } from './pipelines.ts';

type Row = Record<string, unknown>;

export const EVENTS = ['deal_stage', 'deal_added', 'person_added'] as const;
type Event = (typeof EVENTS)[number];
const PLACEHOLDERS = ['deal', 'person', 'company', 'stage'];
const SLOT = /\{\{\s*([^}|\s]*)\s*(?:\|([^}]*))?\}\}/g;
const MAX_AUTOMATIONS = 100;
const MAX_TITLE = 500;

const NAME = { type: 'string', minLength: 1, maxLength: 63, pattern: '^[a-z0-9][a-z0-9_-]{0,62}$', description: 'the automation\'s name: lower-case letters, digits, hyphens and underscores' } as const;
const FIELDS: Record<string, Schema> = {
  on: { type: 'string', enum: [...EVENTS], description: 'deal_stage (a deal enters --stage, when added or moved), deal_added or person_added' },
  stage: { type: ['string', 'null'], maxLength: 40, description: 'for deal_stage: the stage entered' },
  pipeline: { type: ['string', 'null'], maxLength: 40, description: 'for deal events: only deals on this pipeline ("default" for the default one); all pipelines when left out' },
  task_title: { type: ['string', 'null'], minLength: 1, maxLength: MAX_TITLE, description: 'add a task with this title, linked to the deal or person (and its company); it may hold {{deal}}, {{person}}, {{company}} and {{stage}}, each with an optional fallback such as {{person|them}}' },
  task_due_days: { type: ['integer', 'null'], minimum: 0, maximum: 365, description: 'the task is due this many days later; no due date when left out' },
  task_agent: { type: ['string', 'null'], minLength: 1, maxLength: 63, description: 'the registered agent the task is assigned to' },
  add_tag: { type: ['string', 'null'], minLength: 1, maxLength: 100, description: 'add this tag to the deal or person' },
  description: { type: ['string', 'null'], maxLength: 500, description: 'what it is for, in a sentence' },
};
const COLUMNS = ['stage', 'pipeline', 'task_title', 'task_due_days', 'task_agent', 'add_tag', 'description'] as const;

/** The whole rule must make sense: what it listens for, at least one thing it does, and names that exist. */
function checkRule(db: DatabaseSync, rule: Row): void {
  const bad = (message: string, hint: string): never => { throw new AcrmError('validation', message, hint); };
  const event = rule.event as Event;
  if (event === 'deal_stage' && typeof rule.stage !== 'string') bad('deal_stage needs --stage', 'give the stage a deal enters, such as --stage proposal');
  if (event !== 'deal_stage' && rule.stage !== null) bad(`--stage goes with deal_stage, not ${event}`, 'leave out --stage, or use --on deal_stage');
  if (event === 'person_added' && rule.pipeline !== null) bad('--pipeline goes with deal events', 'leave out --pipeline');
  if (typeof rule.pipeline === 'string') pipelineByName(db, rule.pipeline);
  if (typeof rule.stage === 'string') {
    const pipelines = typeof rule.pipeline === 'string' ? [pipelineOf(db, pipelineByName(db, rule.pipeline).id)]
      : [pipelineOf(db, null), ...(db.prepare('SELECT id FROM pipelines').all() as { id: string }[]).map((p) => pipelineOf(db, p.id))];
    if (!pipelines.some((p) => p.stages.includes(String(rule.stage)))) {
      bad(`no pipeline has the stage "${cutText(String(rule.stage), 40)}"`, `use a stage from \`acrm pipeline list\`, such as ${pipelines[0]!.stages.slice(0, 3).join(', ')}`);
    }
  }
  if (rule.task_title === null && rule.add_tag === null) bad('an automation needs something to do', 'give --task-title "<title>" (with --task-due-days and --task-agent if you like), --add-tag <tag>, or both');
  if (rule.task_title === null && (rule.task_due_days !== null || rule.task_agent !== null)) bad('--task-due-days and --task-agent go with --task-title', 'add --task-title, or leave them out');
  if (typeof rule.task_title === 'string') {
    for (const m of rule.task_title.matchAll(SLOT)) {
      if (!PLACEHOLDERS.includes(m[1]!)) bad(`task_title names {{${cutText(m[1]!, 40)}}}, which is not a placeholder`, `use ${PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}; a fallback goes after a bar, such as {{person|them}}`);
    }
    if (event === 'person_added' && /\{\{\s*(deal|stage)\b/.test(rule.task_title)) bad('a person_added task has no deal or stage to name', 'use {{person}} or {{company}}');
  }
  if (typeof rule.task_agent === 'string' && db.prepare('SELECT 1 FROM agents WHERE name = ?').get(rule.task_agent) === undefined) {
    bad(`no agent named "${cutText(rule.task_agent, 63)}"`, 'run `acrm agent list` to see the agents');
  }
}

const show = (row: Row): Row => ({
  id: row.id, name: row.name, on: row.event, stage: row.stage, pipeline: row.pipeline,
  task: row.task_title === null ? null : { title: row.task_title, due_days: row.task_due_days, agent: row.task_agent },
  add_tag: row.add_tag, enabled: row.enabled === 1, description: row.description, created_at: row.created_at, updated_at: row.updated_at,
});

const requireAutomation = (ctx: HandlerCtx, name: string): Row => {
  const row = ctx.db.prepare('SELECT * FROM automations WHERE name = ?').get(name) as Row | undefined;
  if (row === undefined) throw new AcrmError('not_found', `no automation named "${cutText(name, 63)}"`, 'run `acrm automation list` to see them');
  return { ...row };
};

/** Fills {{deal}}, {{person}}, {{company}} and {{stage}}; an empty one takes its fallback, or nothing. */
function fill(title: string, values: Record<string, unknown>): string {
  const text = title.replace(SLOT, (_m, name: string, fallback: string | undefined) => {
    const v = values[name];
    return typeof v === 'string' && v.trim() !== '' ? v : (fallback ?? '');
  });
  return cutText(text.replace(/\s+/g, ' ').trim(), MAX_TITLE) || 'Follow up';
}

/**
 * Runs the enabled automations for one event on one record, inside the operation that caused it. A task or tag they add is an
 * ordinary insert or update (no automation runs on it), so an automation never sets off another. Returns true if the record itself was updated.
 */
export function runAutomations(ctx: HandlerCtx, event: Event, table: 'deals' | 'people', record: Row): boolean {
  const rules = stmt(ctx.db, 'SELECT * FROM automations WHERE enabled = 1 AND event = ? ORDER BY name').all(event) as Row[];
  if (rules.length === 0) return false;
  const deal = table === 'deals' ? record : undefined;
  const personId = table === 'people' ? record.id : record.person_id;
  const person = typeof personId === 'string' ? getRow(ctx.db, 'people', personId) : undefined;
  const companyId = record.company_id ?? person?.company_id ?? null;
  const company = typeof companyId === 'string' ? getRow(ctx.db, 'companies', companyId) : undefined;
  let updatedRecord = false;
  for (const rule of rules) {
    if (rule.stage !== null && rule.stage !== record.stage) continue;
    if (rule.pipeline !== null && pipelineName(ctx.db, record.pipeline_id) !== rule.pipeline) continue;
    if (typeof rule.task_title === 'string') {
      insertRow(ctx, 'tasks', {
        title: fill(rule.task_title, { deal: deal?.title, person: person?.name, company: company?.name, stage: deal?.stage }),
        body: `Added by the automation "${String(rule.name)}"`,
        due_at: rule.task_due_days === null ? null : new Date(Date.parse(ctx.now) + Number(rule.task_due_days) * DAY_MS).toISOString(),
        deal_id: deal?.id ?? null, person_id: person?.id ?? null, company_id: company?.id ?? null, assigned_agent: rule.task_agent,
      });
    }
    if (typeof rule.add_tag === 'string') {
      const now = getRow(ctx.db, table, String(record.id))!;
      const tags = JSON.parse(String(now.tags ?? '[]')) as string[];
      if (!tags.includes(rule.add_tag)) {
        updateRow(ctx, table, String(record.id), { tags: [...tags, rule.add_tag] }, now);
        updatedRecord = true;
      }
    }
  }
  return updatedRecord;
}

const addCommand: CommandDef = {
  name: 'automation add', kind: 'write', role: 'admin', positional: ['name'],
  summary: 'Add an automation: when a deal enters a stage (--on deal_stage --stage <stage>), a deal is added (deal_added) or a person is added (person_added), add a task linked to the record (--task-title, --task-due-days, --task-agent) and/or a tag (--add-tag). It runs inside the operation that set it off, for every agent, and is undone with it',
  args: { type: 'object', additionalProperties: false, required: ['name', 'on'], properties: { name: NAME, ...FIELDS } },
  examples: [
    'acrm automation add proposal-follow-up --on deal_stage --stage proposal --task-title "Follow up on {{deal}} with {{person|the buyer}}" --task-due-days 3 --as me',
    'acrm automation add new-lead --on person_added --add-tag new --as me',
  ],
  handler(ctx, args) {
    if (ctx.db.prepare('SELECT 1 FROM automations WHERE name = ?').get(args.name) !== undefined) {
      throw new AcrmError('conflict', `an automation named "${args.name}" exists`, `change it with \`${line('automation update', `${args.name} --task-title "<title>"`)}\`, or pick another name`);
    }
    const n = (ctx.db.prepare('SELECT COUNT(*) AS n FROM automations').get() as { n: number }).n;
    if (n >= MAX_AUTOMATIONS) throw new AcrmError('conflict', `there are already ${MAX_AUTOMATIONS} automations`, 'delete one you no longer need first');
    const rule: Row = { name: args.name, event: args.on, ...Object.fromEntries(COLUMNS.map((c) => [c, args[c] ?? null])) };
    checkRule(ctx.db, rule);
    return show(insertRow(ctx, 'automations', rule));
  },
};

const updateCommand: CommandDef = {
  name: 'automation update', kind: 'write', role: 'admin', positional: ['name'],
  summary: 'Change an automation: --no-enabled pauses it (--enabled runs it again), --rename renames it, and any other field replaces its value (null clears it); the whole rule is checked again',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: NAME, rename: { ...NAME, description: 'a new name' }, enabled: { type: 'boolean', description: 'false pauses it; true runs it again' }, ...FIELDS } },
  examples: ['acrm automation update proposal-follow-up --no-enabled --as me', 'acrm automation update proposal-follow-up --task-due-days 5 --as me'],
  handler(ctx, args) {
    const row = requireAutomation(ctx, args.name);
    const patch: Row = {};
    if (args.rename !== undefined && args.rename !== row.name) {
      if (ctx.db.prepare('SELECT 1 FROM automations WHERE name = ?').get(args.rename) !== undefined) throw new AcrmError('conflict', `the name "${args.rename}" is taken`, 'pick another name');
      patch.name = args.rename;
    }
    if (args.on !== undefined) patch.event = args.on;
    if (args.enabled !== undefined) patch.enabled = args.enabled;
    for (const c of COLUMNS) if (args[c] !== undefined) patch[c] = args[c];
    if (Object.keys(patch).length === 0) throw new AcrmError('validation', 'nothing to change', 'pass at least one field; `acrm help automation update` lists them');
    checkRule(ctx.db, { ...row, ...patch });
    return show(updateRow(ctx, 'automations', String(row.id), patch));
  },
};

const deleteCommand: CommandDef = {
  name: 'automation delete', kind: 'write', role: 'admin', positional: ['name'],
  summary: 'Delete an automation; what it already added stays',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: NAME } },
  examples: ['acrm automation delete proposal-follow-up --as me'],
  handler(ctx, args) {
    const row = requireAutomation(ctx, args.name);
    deleteRow(ctx, 'automations', String(row.id), false);
    return { id: row.id, name: row.name, deleted: true };
  },
};

const getCommand: CommandDef = {
  name: 'automation get', kind: 'read', role: 'reader', positional: ['name'],
  summary: 'One automation by name: what sets it off, what it does, and whether it is enabled',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: NAME } },
  examples: ['acrm automation get proposal-follow-up --as me'],
  handler: (ctx, args) => show(requireAutomation(ctx, args.name)),
};

const listCommand: CommandDef = {
  name: 'automation list', kind: 'read', role: 'reader',
  summary: `Every automation by name (at most ${MAX_AUTOMATIONS}): what sets it off, what it does, and whether it is enabled`,
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm automation list --as me'],
  handler: (ctx) => ({ items: (ctx.db.prepare('SELECT * FROM automations ORDER BY name').all() as Row[]).map((r) => show({ ...r })) }),
};

export const automationCommands: CommandDef[] = [addCommand, getCommand, listCommand, updateCommand, deleteCommand];
