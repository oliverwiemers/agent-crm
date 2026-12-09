import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { effectiveStatus } from '../email/status.ts';
import { dealSpec } from './deals.ts';
import { getPolicy } from './policy.ts';
import { present, requireRow, tableForId } from './entities.ts';

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;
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

const registered = new WeakSet<DatabaseSync>();
/** SQLite's own lower() and LIKE only fold ASCII; this folds every script. */
function ensureSearchLower(db: DatabaseSync): void {
  if (registered.has(db)) return;
  db.function('acrm_search_lower', { deterministic: true }, (v) => (typeof v === 'string' ? v.toLowerCase() : v));
  registered.add(db);
}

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
  summary: 'Full-text search over people, companies, deals, activities, tasks and emails; the query is plain words (all must match), never search syntax. Returns type, id, title and snippet per hit',
  args: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: {
      query: { type: 'string', maxLength: 500, description: 'plain words; every word must match' },
      types: { type: 'array', items: { type: 'string', enum: TYPES.map((t) => t.type) }, description: 'only these kinds of record; all by default' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `default ${DEFAULT_LIMIT}` },
    },
  },
  examples: ['acrm search "ada lovelace" --as me', `acrm search acme.example --types '["person","company"]' --limit 5 --as me`],
  handler(ctx, args) {
    const words = String(args.query).trim().split(/\s+/).filter((w) => w !== '').slice(0, MAX_WORDS);
    if (words.length === 0) throw new AcrmError('validation', 'the query is empty', 'give one or more words, for example `acrm search "ada lovelace"`');
    ensureSearchLower(ctx.db);
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    // Words with a letter or digit go to FTS5 as quoted prefix phrases; the rest (symbols, emoji) FTS cannot index, so they are LIKE filters.
    const indexed = ctx.fts ? words.filter(hasWordChar) : [];
    if (indexed.length > 0) {
      where.push('search_index MATCH ?');
      params.push(indexed.map((w) => `"${w.replace(/"/g, '""')}"*`).join(' '));
    }
    for (const w of words.filter((x) => !indexed.includes(x))) {
      where.push("acrm_search_lower(text) LIKE ? ESCAPE '\\'");
      params.push(`%${w.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`);
    }
    const wanted = TYPES.filter((t) => args.types === undefined || (args.types as string[]).includes(t.type));
    where.push(`entity_type IN (${wanted.map(() => '?').join(', ')})`);
    params.push(...wanted.map((t) => t.table));
    const limit: number = args.limit ?? DEFAULT_LIMIT;
    const rows = ctx.db.prepare(`SELECT entity_type, entity_id, text FROM search_index WHERE ${where.join(' AND ')} ORDER BY ${indexed.length > 0 ? 'rank, ' : ''}rowid LIMIT ?`)
      .all(...params, limit) as { entity_type: string; entity_id: string; text: string }[];
    const items: Row[] = [];
    for (const r of rows) {
      const kind = TYPES.find((t) => t.table === r.entity_type)!;
      const record = ctx.db.prepare(`SELECT "${kind.title}" AS title FROM ${kind.table} WHERE id = ?`).get(r.entity_id) as { title: string } | undefined;
      if (!record) continue;
      items.push({ type: kind.type, id: r.entity_id, title: clip(record.title, TITLE_CHARS), snippet: snippet(r.text, words) });
    }
    return { items, mode: ctx.fts ? 'fts' : 'like' };
  },
};

const rowsOf = (ctx: HandlerCtx, sql: string, ...params: SQLInputValue[]): Row[] => ctx.db.prepare(sql).all(...params).map((r) => ({ ...r }));
const linked = (ctx: HandlerCtx, table: string, id: unknown): Row | null => (typeof id === 'string' ? present(table, requireRow(ctx.db, table, id)) : null);

const contextCommand: CommandDef = {
  name: 'context', kind: 'read', role: 'reader', positional: ['id'],
  summary: 'One record with everything linked to it: its company or people, deals, the 20 newest activities, the 10 newest emails and open tasks. Works on a person, company, deal, activity, task or email id',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idArg } },
  examples: ['acrm context per_<id> --as me', 'acrm context deal_<id> --as me'],
  handler(ctx, args) {
    const id: string = args.id;
    const table = tableForId(id);
    if (!table || !TYPES.some((t) => t.table === table)) {
      throw new AcrmError('validation', `"${id.slice(0, 100)}" is not the id of a person, company, deal, activity, task or email`, 'find an id with `acrm search "<words>"`, then run `acrm context <id>`');
    }
    let record: Row;
    try { record = requireRow(ctx.db, table, id); } catch (e) {
      if (e instanceof AcrmError && e.code === 'not_found') throw new AcrmError('not_found', e.message, 'run `acrm search "<words>"` to find the id');
      throw e;
    }
    const column = table === 'people' ? 'person_id' : table === 'companies' ? 'company_id' : table === 'deals' ? 'deal_id' : undefined;
    const company = table === 'companies' ? null : linked(ctx, 'companies', record.company_id);
    let people: Row[] = [];
    if (table === 'companies') people = rowsOf(ctx, 'SELECT * FROM people WHERE company_id = ? ORDER BY created_at, id LIMIT ?', id, MAX_LISTED);
    else if (table !== 'people' && typeof record.person_id === 'string') people = [linked(ctx, 'people', record.person_id)!];
    const deals = table === 'deals' ? [] : table === 'people' || table === 'companies'
      ? rowsOf(ctx, `SELECT * FROM deals WHERE ${column} = ? ORDER BY created_at DESC, id DESC LIMIT ?`, id, MAX_LISTED)
      : (typeof record.deal_id === 'string' ? [linked(ctx, 'deals', record.deal_id)!] : []);
    const byLink = column !== undefined;
    const activities = byLink ? rowsOf(ctx, `SELECT * FROM activities WHERE ${column} = ? ORDER BY occurred_at DESC, id DESC LIMIT ?`, id, CONTEXT_ACTIVITIES) : [];
    const emails = byLink ? rowsOf(ctx, `SELECT * FROM emails WHERE ${column} = ? ORDER BY created_at DESC, id DESC LIMIT ?`, id, CONTEXT_EMAILS) : [];
    for (const e of emails) delete e.body_html;
    const tasks = byLink ? rowsOf(ctx, `SELECT * FROM tasks WHERE ${column} = ? AND status = 'open' ORDER BY due_at IS NULL, due_at, created_at, id LIMIT ?`, id, MAX_LISTED) : [];
    return {
      record: present(table, record), company, people: people.map((p) => present('people', p)), deals: deals.map((d) => present('deals', d)),
      activities: activities.map((a) => present('activities', a)), emails: emails.map((e) => present('emails', e)), tasks: tasks.map((t) => present('tasks', t)),
    };
  },
};

const taskBrief = (r: Row): Row => ({ id: r.id, title: r.title, due_at: r.due_at, person_id: r.person_id, company_id: r.company_id, deal_id: r.deal_id, assigned_agent: r.assigned_agent });

const brief: CommandDef = {
  name: 'brief', kind: 'read', role: 'reader',
  summary: `The call to make at the start of a session: open tasks overdue or due today (UTC), deals by stage with totals, open deals with no activity in ${STALE_DEAL_DAYS} days, counts of draft, failed and unknown emails, and what each agent did in the last 24 hours`,
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm brief --as me'],
  handler(ctx) {
    const now = ctx.now;
    const nextMidnight = new Date(Math.floor(Date.parse(now) / DAY_MS) * DAY_MS + DAY_MS).toISOString();
    const taskSql = "SELECT * FROM tasks WHERE status = 'open' AND due_at IS NOT NULL AND due_at";
    const overdue = rowsOf(ctx, `${taskSql} < ? ORDER BY due_at, id LIMIT ?`, now, MAX_LISTED);
    const dueToday = rowsOf(ctx, `${taskSql} >= ? AND due_at < ? ORDER BY due_at, id LIMIT ?`, now, nextMidnight, MAX_LISTED);

    const stages = getPolicy<string[]>(ctx.db, 'deals.stages');
    const byStage = rowsOf(ctx, 'SELECT stage, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM deals GROUP BY stage')
      .sort((a, b) => (stages.indexOf(a.stage as string) + 1 || 1e9) - (stages.indexOf(b.stage as string) + 1 || 1e9) || String(a.stage).localeCompare(String(b.stage)));
    const stale = dealSpec.extraFilters!.stale_days!.clause(ctx, STALE_DEAL_DAYS);
    const staleDeals = rowsOf(ctx, `SELECT id, title, stage, amount, currency, company_id, person_id, updated_at FROM deals WHERE stage NOT IN ('won', 'lost') AND ${stale!.sql} ORDER BY updated_at, id LIMIT ?`, ...stale!.params, MAX_LISTED);

    const emails = { draft: 0, failed: 0, unknown: 0 };
    for (const e of rowsOf(ctx, "SELECT status, claimed_at FROM emails WHERE status IN ('draft', 'failed', 'sending', 'unknown')")) {
      const status = effectiveStatus(e, now);
      if (status === 'draft' || status === 'failed' || status === 'unknown') emails[status] += 1;
    }

    const since = new Date(Date.parse(now) - DAY_MS).toISOString();
    const agents = rowsOf(ctx, `SELECT agent_name AS agent, SUM(ok = 1 AND change_count > 0) AS writes, SUM(ok = 0) AS failures FROM audit_op
      WHERE ts >= ? AND agent_name IS NOT NULL GROUP BY agent_name HAVING writes > 0 OR failures > 0 ORDER BY writes DESC, agent_name`, since);
    return {
      tasks: { overdue: overdue.map(taskBrief), due_today: dueToday.map(taskBrief) },
      deals: { by_stage: byStage, stale: staleDeals },
      emails,
      agents_last_24h: agents,
    };
  },
};

export const searchCommands: CommandDef[] = [search, contextCommand, brief];
