// Saved views: a named read (a list with its filters, a search, a report) that any agent can run again by name, so a
// recurring question ("open deals over 10k that went quiet") is asked the same way every time.
import { AcrmError } from '../core/errors.ts';
import { validationError } from '../core/pipeline.ts';
import { ROLE_RANK } from '../core/registry.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { scopeError, scopeRefusal } from '../core/scope.ts';
import { nearest } from '../core/suggest.ts';
import { cutText, validate } from '../core/validate.ts';
import { line } from '../core/hint.ts';
import { deleteRow, insertRow, updateRow } from './entities.ts';

type Row = Record<string, unknown>;

const MAX_VIEWS = 500;
const NAME = { type: 'string', minLength: 1, maxLength: 63, pattern: '^[a-z0-9][a-z0-9-]{0,62}$', description: 'the view\'s name: lower-case letters, digits and hyphens' } as const;
const FIXED = new Set(['search', 'brief', 'context', 'cadence due', 'company tree', 'person duplicates', 'audit log', 'report pipeline', 'report won', 'report activity']);

/** A view runs a command that only reads and writes no file: a list, a search, a report, the brief, a context or a tree. */
export const viewable = (def: CommandDef): boolean =>
  def.kind === 'read' && def.sensitive !== true && !def.name.startsWith('view ') && (def.name.endsWith(' list') || FIXED.has(def.name));

function targetOf(ctx: HandlerCtx, command: string): CommandDef {
  const def = ctx.registry.get(command);
  if (def !== undefined && viewable(def)) return def;
  const names = ctx.registry.list().filter(viewable).map((d) => d.name);
  const close = nearest(command, names);
  throw new AcrmError('validation', def === undefined ? `unknown command: ${cutText(command, 60)}` : `"${def.name}" cannot be a view: a view runs a list, a search, a report, the brief, a context or a tree`,
    close ? `did you mean "${close}"?` : `give one of: ${names.slice(0, 12).join(', ')}, ...`);
}

const show = (row: Row): Row => ({ id: row.id, name: row.name, command: row.command, filter: JSON.parse(String(row.filter)) as unknown, description: row.description, created_at: row.created_at, updated_at: row.updated_at });
const byName = (ctx: HandlerCtx, name: string): Row | undefined => {
  const row = ctx.db.prepare('SELECT * FROM views WHERE name = ?').get(name) as Row | undefined;
  return row === undefined ? undefined : { ...row };
};
const requireView = (ctx: HandlerCtx, name: string): Row => {
  const row = byName(ctx, name);
  if (row === undefined) throw new AcrmError('not_found', `no view named "${cutText(name, 63)}"`, 'run `acrm view list` to see the saved views');
  return row;
};

const filterArg = { type: 'object', description: 'the arguments the command runs with, as JSON, such as {"stage":"proposal","stale_days":14} for `deal list`' } as const;

const saveCommand: CommandDef = {
  name: 'view save', kind: 'write', role: 'writer', positional: ['name'],
  summary: 'Save a view: a name for a read command and its arguments (a list with its filters, a search, a report, the brief, a context or a tree), checked against that command now. Saving under a name that exists replaces it. `view run <name>` runs it',
  args: {
    type: 'object', additionalProperties: false, required: ['name', 'command'],
    properties: {
      name: NAME,
      command: { type: 'string', minLength: 1, maxLength: 60, description: 'the read command, such as "deal list", "search" or "report won"' },
      filter: filterArg,
      description: { type: ['string', 'null'], maxLength: 500, description: 'what the view is for, in a sentence; null for none' },
    },
  },
  examples: [`acrm view save quiet-deals --command "deal list" --filter '{"open":true,"stale_days":14}' --description "open deals with no activity for two weeks" --as me`],
  handler(ctx, args) {
    const def = targetOf(ctx, args.command);
    const filter = (args.filter ?? {}) as Row;
    const checked = validate(def.args, filter);
    if (!checked.ok) throw validationError(def, checked.errors);
    const values = { command: def.name, filter: JSON.stringify(filter), description: args.description ?? null };
    const existing = byName(ctx, args.name);
    const row = existing === undefined ? insertRow(ctx, 'views', { name: args.name, ...values }) : updateRow(ctx, 'views', String(existing.id), values);
    return { ...show(row), replaced: existing !== undefined };
  },
};

const getCommand: CommandDef = {
  name: 'view get', kind: 'read', role: 'reader', positional: ['name'],
  summary: 'One saved view by name: its command, arguments and description',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: NAME } },
  examples: ['acrm view get quiet-deals --as me'],
  handler: (ctx, args) => show(requireView(ctx, args.name)),
};

const listCommand: CommandDef = {
  name: 'view list', kind: 'read', role: 'reader',
  summary: `The saved views by name, at most ${MAX_VIEWS}`,
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm view list --as me'],
  handler(ctx) {
    const total = (ctx.db.prepare('SELECT COUNT(*) AS n FROM views').get() as { n: number }).n;
    const items = (ctx.db.prepare('SELECT * FROM views ORDER BY name LIMIT ?').all(MAX_VIEWS) as Row[]).map((r) => show({ ...r }));
    return { items, total, truncated: total > items.length };
  },
};

const deleteCommand: CommandDef = {
  name: 'view delete', kind: 'write', role: 'writer', positional: ['name'],
  summary: 'Delete a saved view by name; the records it showed are untouched',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: NAME } },
  examples: ['acrm view delete quiet-deals --as me'],
  handler(ctx, args) {
    const row = requireView(ctx, args.name);
    deleteRow(ctx, 'views', String(row.id), false);
    return { id: row.id, name: row.name, deleted: true };
  },
};

const runCommand: CommandDef = {
  name: 'view run', kind: 'read', role: 'reader', positional: ['name'],
  summary: 'Run a saved view: its command with its arguments, as you could run it yourself (your role and scope apply to that command). --filter adds or replaces arguments for this run; --cursor and --limit page a list',
  args: {
    type: 'object', additionalProperties: false, required: ['name'],
    properties: {
      name: NAME,
      filter: { type: 'object', description: 'arguments for this run only, over the saved ones, such as {"q":"acme"}' },
      cursor: { type: 'string', minLength: 1, maxLength: 1000, description: 'the next_cursor of the previous page' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'how many to show, for a command that takes a limit' },
    },
  },
  examples: ['acrm view run quiet-deals --as me', `acrm view run quiet-deals --filter '{"q":"acme"}' --as me`],
  handler(ctx, args) {
    const view = requireView(ctx, args.name);
    const def = targetOf(ctx, String(view.command));
    const run: Row = { ...(JSON.parse(String(view.filter)) as Row), ...((args.filter ?? {}) as Row) };
    if (args.cursor !== undefined) run.cursor = args.cursor;
    if (args.limit !== undefined) run.limit = args.limit;
    // The view runs as its command would on its own: the caller's role and scope answer for it.
    if (def.role !== 'none' && ROLE_RANK[ctx.actor.role] < ROLE_RANK[def.role]) {
      throw new AcrmError('permission_denied', `the view runs "${def.name}", which needs the ${def.role} role; you are a ${ctx.actor.role}`, `ask an admin to change the role with \`${line('agent update', '<name> --role <role>')}\` once the person approves`);
    }
    if (ctx.actor.scope !== null) {
      const refusal = scopeRefusal(ctx.actor.scope, def.name, run);
      if (refusal !== null) throw scopeError(ctx.actor.name, def.name, refusal);
    }
    const checked = validate(def.args, run);
    if (!checked.ok) throw validationError(def, checked.errors);
    return { view: view.name, command: def.name, args: run, result: def.handler!(ctx, checked.value) };
  },
};

export const viewCommands: CommandDef[] = [saveCommand, getCommand, listCommand, runCommand, deleteCommand];
