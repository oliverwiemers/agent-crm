import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { effectiveStatus } from '../email/status.ts';
import { dealSpec } from './deals.ts';
import { pipelineOf } from './pipelines.ts';
import { presentPeople, presentPerson } from './people.ts';
import { stmt } from '../core/stmt.ts';
import { ensureLowerFunction, MARKED_TABLES, present, requireRow, tableForId, withExternalNote } from './entities.ts';
import { DAY_MS } from '../core/clock.ts';
import { cutText } from '../core/validate.ts';
import { cadenceDue } from './cadence.ts';
import { linksFor } from './stakeholders.ts';
import { hierarchyFor } from './companies.ts';
import { lineItemsOf } from './products.ts';

type Row = Record<string, unknown>;

const STALE_DEAL_DAYS = 14;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_WORDS = 20;
const MAX_LISTED = 50;
const CONTEXT_ACTIVITIES = 20;
const CONTEXT_EMAILS = 10;
const SNIPPET_CHARS = 120;
const TITLE_CHARS = 80;

/** Search type name, its table, and the column that serves as the hit's title. */
const TYPES = [
  { type: 'person', table: 'people', title: 'name' },
  { type: 'company', table: 'companies', title: 'name' },
  { type: 'deal', table: 'deals', title: 'title' },
  { type: 'activity', table: 'activities', title: 'body' },
  { type: 'task', table: 'tasks', title: 'title' },
  { type: 'email', table: 'emails', title: 'subject' },
] as const;

const idArg = { type: 'string', minLength: 1, maxLength: 100 } as const;
const hasWordChar = (word: string): boolean => /[\p{L}\p{N}]/u.test(word);
const clip = (text: string, max: number): string => { const chars = Array.from(text); return chars.length > max ? `${chars.slice(0, max).join('')}...` : text; };


function snippet(text: string, words: string[]): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const w of words) { at = lower.indexOf(w.toLowerCase()); if (at >= 0) break; }
  const chars = Array.from(text);
  const start = Math.max(0, (at < 0 ? 0 : Array.from(text.slice(0, at)).length) - 40);
  const body = chars.slice(start, start + SNIPPET_CHARS).join('');
  return `${start > 0 ? '...' : ''}${body}${start + SNIPPET_CHARS < chars.length ? '...' : ''}`;
}

const search: CommandDef = {
  name: 'search', kind: 'read', role: 'reader', positional: ['query'],
  summary: `Full-text search over people, companies, deals, activities, tasks and emails; the query is plain words (all must match, at most ${MAX_WORDS}), never search syntax. Returns type, id, title and snippet per hit, the total number of matches, and truncated: true when more matched than the limit`,
  args: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: {
      query: { type: 'string', maxLength: 500, description: `plain words, at most ${MAX_WORDS}; every word must match` },
      types: { type: 'array', items: { type: 'string', enum: TYPES.map((t) => t.type) }, description: 'only these kinds of record; all by default' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `default ${DEFAULT_LIMIT}` },
    },
  },
  examples: ['acrm search "ada lovelace" --as me', `acrm search acme.example --types '["person","company"]' --limit 5 --as me`],
  handler(ctx, args) {
    const words = String(args.query).trim().split(/\s+/).filter((w) => w !== '');
    if (words.length === 0) throw new AcrmError('validation', 'the query is empty', 'give one or more words, for example `acrm search "ada lovelace"`');
    if (words.length > MAX_WORDS) throw new AcrmError('validation', `the query has ${words.length} words; a search takes at most ${MAX_WORDS}`, `every word must match, so use the ${MAX_WORDS} most telling words`);
    ensureLowerFunction(ctx.db);
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    // Words with a letter or digit go to FTS5 as quoted prefix phrases; the rest (symbols, emoji) FTS cannot index, so they are LIKE filters.
    const indexed = ctx.fts ? words.filter(hasWordChar) : [];
    if (indexed.length > 0) {
      where.push('search_index MATCH ?');
      params.push(indexed.map((w) => `"${w.replace(/"/g, '""')}"*`).join(' '));
    }
    for (const w of words.filter((x) => !indexed.includes(x))) {
      where.push("acrm_lower(text) LIKE ? ESCAPE '\\'");
      params.push(`%${w.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`);
    }
    const wanted = TYPES.filter((t) => args.types === undefined || (args.types as string[]).includes(t.type));
    where.push(`entity_type IN (${wanted.map(() => '?').join(', ')})`);
    params.push(...wanted.map((t) => t.table));
    const limit: number = args.limit ?? DEFAULT_LIMIT;
    const whereSql = where.join(' AND ');
    const fetched = ctx.db.prepare(`SELECT entity_type, entity_id, text FROM search_index WHERE ${whereSql} ORDER BY ${indexed.length > 0 ? 'rank, ' : ''}rowid LIMIT ?`)
      .all(...params, limit + 1) as { entity_type: string; entity_id: string; text: string }[];
    const truncated = fetched.length > limit;
    const rows = truncated ? fetched.slice(0, limit) : fetched;
    const total = truncated
      ? (ctx.db.prepare(`SELECT COUNT(*) AS n FROM search_index WHERE ${whereSql}`).get(...params) as { n: number }).n
      : rows.length;
    // Batch-fetch title and external per entity table instead of N individual queries.
    const byTable = new Map<string, string[]>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      let list = byTable.get(r.entity_type);
      if (list === undefined) { list = []; byTable.set(r.entity_type, list); }
      list.push(r.entity_id);
    }
    const records = new Map<string, { title: string; external?: number }>();
    for (const [table, ids] of byTable) {
      const kind = TYPES.find((t) => t.table === table)!;
      const marked = MARKED_TABLES.has(kind.table);
      const placeholders = ids.map(() => '?').join(', ');
      for (const rec of ctx.db.prepare(`SELECT id, "${kind.title}" AS title${marked ? ', external' : ''} FROM ${kind.table} WHERE id IN (${placeholders})`).all(...ids) as { id: string; title: string; external?: number }[]) {
        records.set(`${table}\0${rec.id}`, rec);
      }
    }
    const items: Row[] = [];
    for (const r of rows) {
      const kind = TYPES.find((t) => t.table === r.entity_type)!;
      const marked = MARKED_TABLES.has(kind.table);
      const record = records.get(`${r.entity_type}\0${r.entity_id}`);
      if (!record) continue;
      items.push({ type: kind.type, id: r.entity_id, title: clip(record.title, TITLE_CHARS), snippet: snippet(r.text, words), ...(marked ? { external: record.external === 1 } : {}) });
    }
    return withExternalNote({ items, total, truncated: total > rows.length, mode: ctx.fts ? 'fts' : 'like' });
  },
};

const rowsOf = (ctx: HandlerCtx, sql: string, ...params: SQLInputValue[]): Row[] => stmt(ctx.db, sql).all(...params).map((r) => ({ ...r }));

/** A list with a cap: the rows that fit, how many matched in all, and whether some were left out. */
interface Capped { items: Row[]; total: number; truncated: boolean }
const capped = (items: Row[], total: number): Capped => ({ items, total, truncated: total > items.length });
const none: Capped = { items: [], total: 0, truncated: false };
const one = (row: Row | null): Capped => (row ? capped([row], 1) : none);
/** Runs `SELECT * FROM <from> ORDER BY <order> LIMIT <cap>` and counts only when rows exceed `cap`. */
function cappedRows(ctx: HandlerCtx, from: string, order: string, cap: number, ...params: SQLInputValue[]): Capped {
  const fetched = rowsOf(ctx, `SELECT * FROM ${from} ORDER BY ${order} LIMIT ?`, ...params, cap + 1);
  if (fetched.length <= cap) return capped(fetched, fetched.length);
  const total = (stmt(ctx.db, `SELECT COUNT(*) AS n FROM ${from}`).get(...params) as { n: number }).n;
  return capped(fetched.slice(0, cap), total);
}
const mapItems = (list: Capped, f: (r: Row) => Row): Capped => ({ ...list, items: list.items.map(f) });
/** A row as an agent sees it: a person has `tier`, not `tier_id`. */
const shownRow = (ctx: HandlerCtx, table: string, row: Row): Row => (table === 'people' ? presentPerson(ctx.db, present(row)) : present(row));
const linked = (ctx: HandlerCtx, table: string, id: unknown): Row | null => (typeof id === 'string' ? shownRow(ctx, table, requireRow(ctx.db, table, id)) : null);

const contextCommand: CommandDef = {
  name: 'context', kind: 'read', role: 'reader', positional: ['id'],
  summary: `One record with everything linked to it: its company or people, deals, the ${CONTEXT_ACTIVITIES} newest activities, the ${CONTEXT_EMAILS} newest emails and open tasks; for a deal its stakeholders (people with their role) and line items (with each line's total and their sum), for a person the deals they are a stakeholder of and their relations both ways; for a company its parent and subsidiaries. Each list is {items, total, truncated}; truncated: true means more exist than are shown. Works on a person, company, deal, activity, task or email id`,
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idArg } },
  examples: ['acrm context per_<id> --as me', 'acrm context deal_<id> --as me'],
  handler(ctx, args) {
    const id: string = args.id;
    const table = tableForId(id);
    if (!table || !TYPES.some((t) => t.table === table)) {
      throw new AcrmError('validation', `"${cutText(id, 100)}" is not the id of a person, company, deal, activity, task or email`, 'find an id with `acrm search "<words>"`, then run `acrm context <id>`');
    }
    let record: Row;
    try { record = requireRow(ctx.db, table, id); } catch (e) {
      if (e instanceof AcrmError && e.code === 'not_found') throw new AcrmError('not_found', e.message, 'run `acrm search "<words>"` to find the id');
      throw e;
    }
    const column = table === 'people' ? 'person_id' : table === 'companies' ? 'company_id' : table === 'deals' ? 'deal_id' : undefined;
    const company = table === 'companies' ? null : linked(ctx, 'companies', record.company_id);
    const people = table === 'companies' ? cappedRows(ctx, 'people WHERE company_id = ?', 'created_at, id', MAX_LISTED, id)
      : table !== 'people' && typeof record.person_id === 'string' ? one(linked(ctx, 'people', record.person_id)) : none;
    const deals = table === 'deals' ? none : table === 'people' || table === 'companies'
      ? cappedRows(ctx, `deals WHERE ${column} = ?`, 'created_at DESC, id DESC', MAX_LISTED, id)
      : (typeof record.deal_id === 'string' ? one(linked(ctx, 'deals', record.deal_id)) : none);
    const byLink = column !== undefined;
    const activities = byLink ? cappedRows(ctx, `activities WHERE ${column} = ?`, 'occurred_at DESC, id DESC', CONTEXT_ACTIVITIES, id) : none;
    const emails = byLink ? cappedRows(ctx, `emails WHERE ${column} = ?`, 'created_at DESC, id DESC', CONTEXT_EMAILS, id) : none;
    for (const e of emails.items) delete e.body_html;
    const tasks = byLink ? cappedRows(ctx, `tasks WHERE ${column} = ? AND status = 'open'`, 'due_at IS NULL, due_at, created_at, id', MAX_LISTED, id) : none;
    const presentedPeople = table === 'companies'
      ? { ...people, items: presentPeople(ctx.db, people.items.map(present)) }
      : people;
    return withExternalNote({
      record: shownRow(ctx, table, record), company, ...linksFor(ctx.db, table, id, MAX_LISTED), ...(table === 'companies' ? hierarchyFor(ctx.db, id, MAX_LISTED) : {}), ...(table === 'deals' ? { line_items: lineItemsOf(ctx.db, id, MAX_LISTED) } : {}),
      people: presentedPeople, deals: mapItems(deals, present),
      activities: mapItems(activities, present), emails: mapItems(emails, present), tasks: mapItems(tasks, present),
    });
  },
};

const isMarked = (r: Row): boolean => r.external === 1 || r.external === true;
const taskBrief = (r: Row): Row => ({ id: r.id, title: r.title, due_at: r.due_at, person_id: r.person_id, company_id: r.company_id, deal_id: r.deal_id, assigned_agent: r.assigned_agent, external: isMarked(r) });

const brief: CommandDef = {
  name: 'brief', kind: 'read', role: 'reader',
  summary: `The call to make at the start of a session: the people whose relationship clock has run out (cadence, most overdue first), open tasks overdue or due today (UTC), deals by stage and currency with totals, open deals with no activity in ${STALE_DEAL_DAYS} days, counts of draft, failed and unknown emails, and what each agent did in the last 24 hours. Each capped list is {items, total, truncated}`,
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm brief --as me'],
  handler(ctx) {
    const now = ctx.now;
    const nextMidnight = new Date(Math.floor(Date.parse(now) / DAY_MS) * DAY_MS + DAY_MS).toISOString();
    const taskFrom = "tasks WHERE status = 'open' AND due_at IS NOT NULL AND due_at";
    const overdue = cappedRows(ctx, `${taskFrom} < ?`, 'due_at, id', MAX_LISTED, now);
    const dueToday = cappedRows(ctx, `${taskFrom} >= ? AND due_at < ?`, 'due_at, id', MAX_LISTED, now, nextMidnight);

    // Amounts in different currencies are never added together: one entry per pipeline, stage and currency, the default pipeline first.
    const pipelines = new Map<unknown, { name: string; stages: string[] }>();
    const pipelineFor = (id: unknown): { name: string; stages: string[] } => {
      if (!pipelines.has(id)) pipelines.set(id, pipelineOf(ctx.db, typeof id === 'string' ? id : null));
      return pipelines.get(id)!;
    };
    const stageOrder = (r: Row): number => pipelineFor(r.pipeline_id).stages.indexOf(r.stage as string) + 1 || 1e9;
    const byStage = rowsOf(ctx, 'SELECT pipeline_id, stage, currency, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM deals GROUP BY pipeline_id, stage, currency')
      .sort((a, b) => (a.pipeline_id === null ? 0 : 1) - (b.pipeline_id === null ? 0 : 1) || pipelineFor(a.pipeline_id).name.localeCompare(pipelineFor(b.pipeline_id).name)
        || stageOrder(a) - stageOrder(b) || String(a.stage).localeCompare(String(b.stage))
        || (a.currency === null ? 1 : 0) - (b.currency === null ? 1 : 0) || String(a.currency).localeCompare(String(b.currency)))
      .map(({ pipeline_id: id, ...r }) => ({ pipeline: pipelineFor(id).name, ...r }));
    const stale = dealSpec.extraFilters!.stale_days!.clause(ctx, STALE_DEAL_DAYS)!;
    const staleDeals = mapItems(cappedRows(ctx, `deals WHERE stage NOT IN ('won', 'lost') AND ${stale.sql}`, 'updated_at, id', MAX_LISTED, ...stale.params),
      (d) => ({ id: d.id, title: d.title, stage: d.stage, amount: d.amount, currency: d.currency, company_id: d.company_id, person_id: d.person_id, updated_at: d.updated_at, external: isMarked(d) }));

    const emails = { draft: 0, failed: 0, unknown: 0 };
    for (const e of rowsOf(ctx, "SELECT status, claimed_at FROM emails WHERE status IN ('draft', 'failed', 'sending', 'unknown')")) {
      const status = effectiveStatus(e, now);
      if (status === 'draft' || status === 'failed' || status === 'unknown') emails[status] += 1;
    }

    const since = new Date(Date.parse(now) - DAY_MS).toISOString();
    const agents = rowsOf(ctx, `SELECT agent_name AS agent, SUM(ok = 1 AND change_count > 0) AS writes, SUM(ok = 0) AS failures FROM audit_op
      WHERE ts >= ? AND agent_name IS NOT NULL GROUP BY agent_name HAVING writes > 0 OR failures > 0 ORDER BY writes DESC, agent_name`, since);
    const { due, total, truncated } = cadenceDue(ctx, { asOf: now, limit: DEFAULT_LIMIT });
    return withExternalNote({
      cadence: { items: due, total, truncated },
      tasks: { overdue: mapItems(overdue, taskBrief), due_today: mapItems(dueToday, taskBrief) },
      deals: { by_stage: byStage, stale: staleDeals },
      emails,
      agents_last_24h: agents,
    });
  },
};

export const searchCommands: CommandDef[] = [search, contextCommand, brief];
