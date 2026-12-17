import type { SQLInputValue } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import { DAY_MS, UTC_POINT_FORMS, UTC_POINT_MAX_CHARS, utcPoint } from '../core/clock.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { stmt } from '../core/stmt.ts';
import { cutText } from '../core/validate.ts';
import { KINDS } from './activities.ts';
import { DEFAULT_PIPELINE, pipelineByName, pipelineOf } from './pipelines.ts';

type Row = Record<string, unknown>;

const PAST_CLOSE_CAP = 20;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
const MAX_PERIODS = 120;
const ACTIVITY_DAYS = 30;
const PERIODS = ['month', 'quarter', 'year'] as const;
type Period = (typeof PERIODS)[number];
/** How many periods `report won` covers when no --since is given, the current one included. */
const DEFAULT_PERIODS: Record<Period, number> = { month: 12, quarter: 4, year: 3 };
const MONTHS: Record<Period, number> = { month: 1, quarter: 3, year: 12 };

const rowsOf = (ctx: HandlerCtx, sql: string, ...params: SQLInputValue[]): Row[] => stmt(ctx.db, sql).all(...params).map((r) => ({ ...r }));
/** A sum of amounts without float noise (0.1 + 0.2 is 0.3); four places keep every currency's minor units. */
const money = (n: number): number => Math.round(n * 10000) / 10000;
const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 1000) / 1000);
const byText = (a: unknown, b: unknown): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : String(a) < String(b) ? -1 : 1);

const POINT_HINT = (flag: string): string => `give --${flag} as ${UTC_POINT_FORMS}`;
function point(value: unknown, flag: string, edge: 'start' | 'end'): string {
  const at = utcPoint(String(value), edge);
  if (at === null) throw new AcrmError('validation', `${flag} "${cutText(String(value), 30)}" is not a UTC date or time in the accepted form`, POINT_HINT(flag));
  return at;
}
const timeArg = (what: string): { type: string; maxLength: number; description: string } => ({
  type: 'string', maxLength: UTC_POINT_MAX_CHARS,
  description: `${what}: a UTC date (2026-03-01), time (2026-03-01T09:00:00Z) or time with milliseconds (2026-03-01T09:00:00.000Z, as acrm prints times)`,
});
function range(ctx: HandlerCtx, args: { since?: string; until?: string }, defaultSince: (until: string) => string): { since: string; until: string } {
  const until = args.until === undefined ? ctx.now : point(args.until, 'until', 'end');
  const since = args.since === undefined ? defaultSince(until) : point(args.since, 'since', 'start');
  if (since > until) throw new AcrmError('validation', `since (${since}) is after until (${until})`, 'give a --since at or before --until');
  return { since, until };
}

/** The open deals of one pipeline: per stage and currency, weighted by the stage's win probability (the pipeline's, or the deals.win_probability policy for the default one). */
function pipeline(ctx: HandlerCtx, name: string): Row {
  const pid = pipelineByName(ctx.db, name).id;
  const { stages, probabilities } = pipelineOf(ctx.db, pid);
  const probability = (stage: string): number | null => (Object.hasOwn(probabilities, stage) ? probabilities[stage]! : null);
  const order = (s: unknown): number => { const i = stages.indexOf(s as string); return i < 0 ? stages.length : i; };
  const open = "FROM deals WHERE stage NOT IN ('won', 'lost') AND pipeline_id IS ?";

  // Amounts in different currencies are never added together: one entry per stage and currency, and totals per currency.
  const byStage = rowsOf(ctx, `SELECT stage, currency, COUNT(*) AS count, SUM(amount IS NULL) AS no_amount, COALESCE(SUM(amount), 0) AS amount ${open} GROUP BY stage, currency`, pid)
    .sort((a, b) => order(a.stage) - order(b.stage) || byText(a.stage, b.stage) || byText(a.currency, b.currency))
    .map((r) => {
      const p = probability(r.stage as string);
      return { stage: r.stage, currency: r.currency, count: r.count, no_amount: r.no_amount, amount: money(r.amount as number), probability: p, weighted: p === null ? null : money((r.amount as number) * p) };
    });
  const totals = new Map<unknown, { currency: unknown; count: number; no_amount: number; amount: number; weighted: number; unweighted_count: number }>();
  for (const r of byStage) {
    const t = totals.get(r.currency) ?? { currency: r.currency, count: 0, no_amount: 0, amount: 0, weighted: 0, unweighted_count: 0 };
    t.count += r.count as number;
    t.no_amount += r.no_amount as number;
    t.amount = money(t.amount + (r.amount as number));
    if (r.weighted === null) t.unweighted_count += r.count as number;
    else t.weighted = money(t.weighted + r.weighted);
    totals.set(r.currency, t);
  }

  const months = new Map<string, { month: unknown; currency: unknown; count: number; amount: number; weighted: number; unweighted_count: number }>();
  for (const r of rowsOf(ctx, `SELECT substr(expected_close, 1, 7) AS month, stage, currency, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount ${open} GROUP BY month, stage, currency`, pid)) {
    const key = JSON.stringify([r.month, r.currency]);
    const m = months.get(key) ?? { month: r.month, currency: r.currency, count: 0, amount: 0, weighted: 0, unweighted_count: 0 };
    const p = probability(r.stage as string);
    m.count += r.count as number;
    m.amount = money(m.amount + (r.amount as number));
    if (p === null) m.unweighted_count += r.count as number;
    else m.weighted = money(m.weighted + (r.amount as number) * p);
    months.set(key, m);
  }

  const today = ctx.now.slice(0, 10);
  const pastFetched = rowsOf(ctx, `SELECT id, title, stage, amount, currency, expected_close, company_id, person_id ${open} AND expected_close < ? ORDER BY expected_close, id LIMIT ?`, pid, today, PAST_CLOSE_CAP + 1);
  const past = pastFetched.length > PAST_CLOSE_CAP ? pastFetched.slice(0, PAST_CLOSE_CAP) : pastFetched;
  const pastTotal = pastFetched.length > PAST_CLOSE_CAP
    ? (stmt(ctx.db, `SELECT COUNT(*) AS n ${open} AND expected_close < ?`).get(pid, today) as { n: number }).n
    : past.length;

  return {
    as_of: ctx.now, pipeline: name,
    probabilities: stages.filter((s) => s !== 'won' && s !== 'lost').map((stage) => ({ stage, probability: probability(stage) })),
    by_stage: byStage,
    totals: [...totals.values()].sort((a, b) => byText(a.currency, b.currency)),
    by_close_month: [...months.values()].sort((a, b) => byText(a.month, b.month) || byText(a.currency, b.currency)),
    past_expected_close: { items: past, total: pastTotal, truncated: pastTotal > past.length },
  };
}

const monthIndex = (iso: string): number => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
/** The first month (as a month index) of the period that holds month index `m`. */
const periodStart = (m: number, by: Period): number => m - (m % MONTHS[by]);
function periodName(m: number, by: Period): string {
  const year = String(Math.floor(m / 12)).padStart(4, '0');
  if (by === 'year') return year;
  if (by === 'quarter') return `${year}-Q${Math.floor((m % 12) / 3) + 1}`;
  return `${year}-${String((m % 12) + 1).padStart(2, '0')}`;
}
const monthStartIso = (m: number): string => `${String(Math.floor(m / 12)).padStart(4, '0')}-${String((m % 12) + 1).padStart(2, '0')}-01T00:00:00.000Z`;

interface Tally { won: number; lost: number; win_rate: number | null; amounts: Map<unknown, { currency: unknown; won: number; lost: number }>; days: number[] }
const tally = (): Tally => ({ won: 0, lost: 0, win_rate: null, amounts: new Map(), days: [] });
function add(t: Tally, deal: { stage: string; currency: unknown; amount: number | null; created_at: string; closed_at: string }): void {
  const won = deal.stage === 'won';
  if (won) t.won++; else t.lost++;
  const a = t.amounts.get(deal.currency) ?? { currency: deal.currency, won: 0, lost: 0 };
  if (won) a.won = money(a.won + (deal.amount ?? 0)); else a.lost = money(a.lost + (deal.amount ?? 0));
  t.amounts.set(deal.currency, a);
  if (won) t.days.push((Date.parse(deal.closed_at) - Date.parse(deal.created_at)) / DAY_MS);
}
const shown = (t: Tally): Row => ({
  won: t.won, lost: t.lost, win_rate: ratio(t.won, t.won + t.lost),
  amounts: [...t.amounts.values()].sort((a, b) => byText(a.currency, b.currency)),
  avg_days_to_win: t.days.length === 0 ? null : Math.round((t.days.reduce((s, d) => s + d, 0) / t.days.length) * 10) / 10,
});

/** Deals won and lost per period, by the time they closed: counts, win rate, amounts per currency and the average days from creation to a win. */
function won(ctx: HandlerCtx, args: { since?: string; until?: string; by?: Period }): Row {
  const by: Period = args.by ?? 'month';
  const { since, until } = range(ctx, args, (end) => monthStartIso(periodStart(monthIndex(end), by) - (DEFAULT_PERIODS[by] - 1) * MONTHS[by]));
  const first = periodStart(monthIndex(since), by);
  const last = periodStart(monthIndex(until), by);
  const count = (last - first) / MONTHS[by] + 1;
  if (count > MAX_PERIODS) {
    throw new AcrmError('validation', `the range covers ${count} ${by}s; a report has at most ${MAX_PERIODS}`, `give a later --since, or count by a longer period with ${by === 'month' ? '--by quarter or --by year' : '--by year'}`);
  }
  const periods = new Map<number, Tally>();
  for (let m = first; m <= last; m += MONTHS[by]) periods.set(m, tally());
  const total = tally();
  const deals = ctx.db.prepare("SELECT stage, currency, amount, created_at, closed_at FROM deals WHERE stage IN ('won', 'lost') AND closed_at >= ? AND closed_at <= ?")
    .all(since, until) as unknown as { stage: string; currency: unknown; amount: number | null; created_at: string; closed_at: string }[];
  for (const d of deals) {
    add(periods.get(periodStart(monthIndex(d.closed_at), by))!, d);
    add(total, d);
  }
  return { since, until, by, periods: [...periods].map(([m, t]) => ({ period: periodName(m, by), ...shown(t) })), total: shown(total) };
}

const GROUPS = { agent: 'created_by_agent', person: 'person_id', company: 'company_id', kind: 'kind' } as const;
type Group = keyof typeof GROUPS;

/** Activities in a time range, counted per agent, person, company or kind, and per kind within each. */
function activity(ctx: HandlerCtx, args: { since?: string; until?: string; by?: Group; limit?: number }): Row {
  const by: Group = args.by ?? 'agent';
  const limit = args.limit ?? DEFAULT_LIMIT;
  const { since, until } = range(ctx, args, (end) => new Date(Date.parse(end) - ACTIVITY_DAYS * DAY_MS).toISOString());
  const column = GROUPS[by];
  const groups = new Map<unknown, { key: unknown; total: number; by_kind: Record<string, number> }>();
  let activities = 0;
  for (const r of ctx.db.prepare(`SELECT ${column} AS key, kind, COUNT(*) AS n FROM activities WHERE occurred_at >= ? AND occurred_at <= ? GROUP BY key, kind`)
    .all(since, until) as unknown as { key: unknown; kind: string; n: number }[]) {
    const g = groups.get(r.key) ?? { key: r.key, total: 0, by_kind: Object.fromEntries(KINDS.map((k) => [k, 0])) };
    g.total += r.n;
    g.by_kind[r.kind] = (g.by_kind[r.kind] ?? 0) + r.n;
    groups.set(r.key, g);
    activities += r.n;
  }
  const sorted = [...groups.values()].sort((a, b) => b.total - a.total || byText(a.key, b.key));
  const page = sorted.slice(0, limit);
  const namesById = new Map<string, string>();
  if (by === 'person' || by === 'company') {
    const ids = page.map((g) => g.key).filter((k): k is string => typeof k === 'string');
    if (ids.length > 0) {
      const table = by === 'person' ? 'people' : 'companies';
      const placeholders = ids.map(() => '?').join(', ');
      for (const r of ctx.db.prepare(`SELECT id, name FROM ${table} WHERE id IN (${placeholders})`).all(...ids) as { id: string; name: string }[]) {
        namesById.set(r.id, r.name);
      }
    }
  }
  const name = (id: unknown): Row | null => (typeof id !== 'string' ? null : { id, name: namesById.get(id) ?? null });
  const items = page.map((g) => {
    const head = by === 'person' ? { person: name(g.key) } : by === 'company' ? { company: name(g.key) } : { [by]: g.key };
    return by === 'kind' ? { ...head, total: g.total } : { ...head, total: g.total, by_kind: g.by_kind };
  });
  return { since, until, by, activities, items, total: sorted.length, truncated: sorted.length > items.length };
}

const pipelineCommand: CommandDef = {
  name: 'report pipeline', kind: 'read', role: 'reader',
  summary: 'The open deals (not won or lost) of one pipeline (the default one unless --pipeline names another): count, amount and weighted amount per stage and currency, totals per currency, the same by month of expected_close, and the deals whose expected_close has passed. A stage is weighted by its win probability from the pipeline (the deals.win_probability policy for the default one); a stage without one has weighted null. Amounts in different currencies are never added together',
  args: { type: 'object', additionalProperties: false, properties: { pipeline: { type: 'string', minLength: 1, maxLength: 40, description: 'the pipeline to report on (see `pipeline list`); "default" when not given' } } },
  examples: ['acrm report pipeline --as me', 'acrm report pipeline --pipeline hiring --as me'],
  handler: (ctx, args) => pipeline(ctx, args.pipeline ?? DEFAULT_PIPELINE),
};

const wonCommand: CommandDef = {
  name: 'report won', kind: 'read', role: 'reader',
  summary: `Deals won and lost per month, quarter or year, by the time they closed: counts, win rate (won / (won + lost), by count), amounts per currency and the average days from a deal's creation to its win; every period in the range is listed, empty ones too, and a total. A deal counts by its stage now: one moved back out of won or lost is not counted. By default the last ${DEFAULT_PERIODS.month} months, ${DEFAULT_PERIODS.quarter} quarters or ${DEFAULT_PERIODS.year} years, the current one included`,
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      since: timeArg('the start of the range, inclusive (a date means the start of that day)'),
      until: timeArg('the end of the range, inclusive (a date means the end of that day); now by default'),
      by: { type: 'string', enum: [...PERIODS], description: 'month by default' },
    },
  },
  argHints: { since: POINT_HINT('since'), until: POINT_HINT('until') },
  examples: ['acrm report won --as me', 'acrm report won --by quarter --since 2026-01-01 --as me'],
  handler: (ctx, args) => won(ctx, args),
};

const activityCommand: CommandDef = {
  name: 'report activity', kind: 'read', role: 'reader',
  summary: `Activities (calls, emails, meetings, notes) in a time range, by the time they happened, counted per agent that recorded them, per person, per company or per kind, most first, each with a count per kind. A null agent, person or company counts the activities without one. By default the last ${ACTIVITY_DAYS} days and per agent. Returns since, until, by, activities (the count of all), items, total and truncated`,
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      since: timeArg(`the start of the range, inclusive (a date means the start of that day); ${ACTIVITY_DAYS} days before until by default`),
      until: timeArg('the end of the range, inclusive (a date means the end of that day); now by default'),
      by: { type: 'string', enum: Object.keys(GROUPS), description: 'agent by default' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `default ${DEFAULT_LIMIT}` },
    },
  },
  argHints: { since: POINT_HINT('since'), until: POINT_HINT('until') },
  examples: ['acrm report activity --as me', 'acrm report activity --by person --since 2026-03-01 --limit 50 --as me'],
  handler: (ctx, args) => activity(ctx, args),
};

export const reportCommands: CommandDef[] = [pipelineCommand, wonCommand, activityCommand];
