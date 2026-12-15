import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { crudCommands, EXTERNAL_FIELD, requireRow, upsertCommand, withExternalNote } from './entities.ts';
import type { EntitySpec } from './entities.ts';

type Row = Record<string, unknown>;

/** The company and the companies above it, nearest first; it stops at a repeat, which the commands never let happen. */
export function chainUp(db: DatabaseSync, id: string): string[] {
  const out = [id];
  for (let at = id; ;) {
    const parent = (db.prepare('SELECT parent_id FROM companies WHERE id = ?').get(at) as { parent_id: string | null } | undefined)?.parent_id ?? null;
    if (parent === null || out.includes(parent)) return out;
    out.push(parent);
    at = parent;
  }
}

/** Refuses a parent that is the company itself or one of its subsidiaries, at any depth. */
export function checkParent(db: DatabaseSync, id: string, parent: unknown): void {
  if (typeof parent !== 'string') return;
  if (parent === id) throw new AcrmError('validation', `${id} cannot be its own parent`, 'give the id of the company it belongs to, or null for none');
  if (chainUp(db, parent).includes(id)) {
    throw new AcrmError('validation', `${parent} is a subsidiary of ${id}, so it cannot also be its parent`, `\`acrm company tree ${id}\` shows its subsidiaries; move ${parent} out first if the order should turn`);
  }
}

export const companySpec: EntitySpec = {
  name: 'company', table: 'companies', idPrefix: 'com', searchField: 'name',
  addExample: '--name "Analytical Engines Ltd" --domain engines.example',
  fields: [
    { name: 'name', type: 'string', required: true },
    { name: 'domain', type: 'string', lower: true, unique: true, filter: true, maxLength: 253, pattern: '^[^\\s/@]+$', description: 'a bare domain such as example.com, stored lowercase' },
    { name: 'parent_id', type: 'string', ref: 'companies', filter: true, maxLength: 100, description: 'the company this one belongs to (a subsidiary, branch or department of it); null for none. `company tree` shows the whole hierarchy' },
    { name: 'tags', type: 'tags' },
    { name: 'custom', type: 'custom' },
    EXTERNAL_FIELD,
  ],
  beforeWrite(ctx, existing, values) {
    if (existing !== undefined) checkParent(ctx.db, String(existing.id), values.parent_id);
    return values;
  },
};

const MAX_TREE = 200;
const money = (n: number): number => Math.round(n * 10000) / 10000;
const rowsOf = (db: DatabaseSync, sql: string, ...params: SQLInputValue[]): Row[] => (db.prepare(sql).all(...params) as Row[]).map((r) => ({ ...r }));

interface Figures { people: number; open: Row[]; won: Row[]; last_activity_at: string | null }

/** People, open and won deals (one entry per currency: amounts in different currencies are never added) and the newest activity, per company and over all of `ids`. */
function figures(db: DatabaseSync, ids: string[]): { each: Map<string, Figures>; all: Figures } {
  const list = JSON.stringify(ids);
  const each = new Map<string, Figures>(ids.map((id) => [id, { people: 0, open: [], won: [], last_activity_at: null }]));
  const all: Figures = { people: 0, open: [], won: [], last_activity_at: null };
  for (const r of rowsOf(db, 'SELECT company_id, COUNT(*) AS n FROM people WHERE company_id IN (SELECT value FROM json_each(?)) GROUP BY company_id', list)) {
    each.get(String(r.company_id))!.people = Number(r.n);
    all.people += Number(r.n);
  }
  const deals = rowsOf(db, `SELECT company_id, CASE WHEN stage = 'won' THEN 'won' ELSE 'open' END AS kind, currency, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount
    FROM deals WHERE company_id IN (SELECT value FROM json_each(?)) AND stage <> 'lost' GROUP BY company_id, kind, currency ORDER BY currency`, list);
  for (const d of deals) {
    const entry = { currency: d.currency, count: Number(d.count), amount: money(Number(d.amount)) };
    (each.get(String(d.company_id))![d.kind as 'open' | 'won']).push(entry);
    const total = all[d.kind as 'open' | 'won'];
    const same = total.find((t) => t.currency === d.currency);
    if (same === undefined) total.push({ ...entry });
    else { same.count = Number(same.count) + entry.count; same.amount = money(Number(same.amount) + entry.amount); }
  }
  for (const r of rowsOf(db, 'SELECT company_id, MAX(occurred_at) AS at FROM activities WHERE company_id IN (SELECT value FROM json_each(?)) GROUP BY company_id', list)) {
    each.get(String(r.company_id))!.last_activity_at = r.at as string;
    if (all.last_activity_at === null || String(r.at) > all.last_activity_at) all.last_activity_at = r.at as string;
  }
  return { each, all };
}

const treeCommand: CommandDef = {
  name: 'company tree', kind: 'read', role: 'reader', positional: ['id'],
  summary: `A company in its hierarchy: path (the companies above it, the top first) and tree (it and its subsidiaries at every depth), each with its people, open and won deals (count and amount per currency) and newest activity, and totals over the whole tree. At most ${MAX_TREE} companies are shown (truncated: true when there are more); totals always count them all`,
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 100, description: 'the company (com_...)' } } },
  examples: ['acrm company tree com_<id> --as me'],
  handler(ctx, args) {
    const db = ctx.db;
    requireRow(db, 'companies', args.id);
    const nameOf = (id: string): Row => ({ ...(db.prepare('SELECT id, name, external FROM companies WHERE id = ?').get(id) as Row) });
    const path = chainUp(db, args.id).slice(1).reverse().map((id) => { const r = nameOf(id); return { id: r.id, name: r.name, external: r.external === 1 }; });
    const below = rowsOf(db, `WITH RECURSIVE tree(id, depth) AS (SELECT ?, 0 UNION SELECT c.id, t.depth + 1 FROM companies c JOIN tree t ON c.parent_id = t.id WHERE t.depth < 1000)
      SELECT t.id, c.name, c.parent_id, c.external FROM tree t JOIN companies c ON c.id = t.id GROUP BY t.id ORDER BY MIN(t.depth), c.name, t.id`, args.id);
    const shown = below.slice(0, MAX_TREE);
    const { each } = figures(db, shown.map((r) => String(r.id)));
    const { all } = figures(db, below.map((r) => String(r.id)));
    const nodes = new Map<string, Row>();
    for (const r of shown) {
      const node: Row = { id: r.id, name: r.name, external: r.external === 1, ...each.get(String(r.id))!, subsidiaries: [] };
      nodes.set(String(r.id), node);
      const parent = r.id === args.id ? undefined : nodes.get(String(r.parent_id));
      if (parent !== undefined) (parent.subsidiaries as Row[]).push(node);
    }
    return withExternalNote({ id: args.id, path, tree: nodes.get(args.id)!, totals: { companies: below.length, ...all }, truncated: below.length > shown.length });
  },
};

/** For `context`: the company above this one and the ones directly under it. */
export function hierarchyFor(db: DatabaseSync, id: string, cap: number): Row {
  const parentId = (db.prepare('SELECT parent_id FROM companies WHERE id = ?').get(id) as { parent_id: string | null }).parent_id;
  const parent = parentId === null ? null : { ...(db.prepare('SELECT id, name, external FROM companies WHERE id = ?').get(parentId) as Row) };
  if (parent !== null) parent.external = parent.external === 1;
  const total = (db.prepare('SELECT COUNT(*) AS n FROM companies WHERE parent_id = ?').get(id) as { n: number }).n;
  const items = rowsOf(db, 'SELECT id, name, external FROM companies WHERE parent_id = ? ORDER BY name, id LIMIT ?', id, cap).map((r) => ({ ...r, external: r.external === 1 }));
  return { parent, subsidiaries: { items, total, truncated: total > items.length } };
}

export const companyCommands: CommandDef[] = [...crudCommands(companySpec), upsertCommand(companySpec, 'domain'), treeCommand];
