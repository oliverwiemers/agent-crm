import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const ATTEST = { reason: 'the person set the odds', attestHuman: 'use these win odds' };
const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

async function deal(env: TestEnv, values: Record<string, unknown>): Promise<string> {
  return (await env.ok('deal add', { title: 'Deal', ...values })).id;
}

test('report pipeline: open deals per stage and currency, weighted by the win probability policy, never adding currencies', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  env.clock.set('2026-03-10T12:00:00.000Z');
  await deal(env, { stage: 'lead', amount: 100, expected_close: '2026-04-15' });
  await deal(env, { stage: 'proposal', amount: 200, expected_close: '2026-04-20' });
  await deal(env, { stage: 'proposal', amount: 0.1, currency: 'EUR', expected_close: '2026-02-01' });
  await deal(env, { stage: 'proposal', amount: 0.2, currency: 'EUR' });
  const late = await deal(env, { stage: 'proposal', expected_close: '2026-03-09' });
  await deal(env, { stage: 'won', amount: 999 });
  await deal(env, { stage: 'lost', amount: 999, expected_close: '2026-01-01' });

  const plain = await env.ok('report pipeline');
  assert.deepEqual(plain.by_stage, [
    { stage: 'lead', currency: 'USD', count: 1, no_amount: 0, amount: 100, probability: null, weighted: null },
    { stage: 'proposal', currency: 'EUR', count: 2, no_amount: 0, amount: 0.3, probability: null, weighted: null },
    { stage: 'proposal', currency: 'USD', count: 2, no_amount: 1, amount: 200, probability: null, weighted: null },
  ]);
  assert.deepEqual(plain.totals.map((r: { currency: string; unweighted_count: number; weighted: number }) => [r.currency, r.unweighted_count, r.weighted]), [['EUR', 2, 0], ['USD', 3, 0]]);
  assert.deepEqual(plain.probabilities, ['lead', 'qualified', 'proposal', 'negotiation'].map((stage) => ({ stage, probability: null })));
  assert.equal(plain.past_expected_close.total, 2, 'the EUR deal of February and the deal due yesterday; closed deals are not listed');
  assert.deepEqual(plain.past_expected_close.items.map((d: { id: string }) => d.id).slice(-1), [late]);

  await env.ok('policy set', { key: 'deals.win_probability', value: { lead: 0.1, proposal: 0.5 } }, ATTEST);
  const weighted = await env.ok('report pipeline');
  assert.deepEqual(weighted.by_stage.map((r: { weighted: number }) => r.weighted), [10, 0.15, 100]);
  assert.deepEqual(weighted.totals, [
    { currency: 'EUR', count: 2, no_amount: 0, amount: 0.3, weighted: 0.15, unweighted_count: 0 },
    { currency: 'USD', count: 3, no_amount: 1, amount: 300, weighted: 110, unweighted_count: 0 },
  ]);
  assert.deepEqual(weighted.by_close_month.map((m: { month: string | null; currency: string; count: number; weighted: number }) => [m.month, m.currency, m.count, m.weighted]), [
    ['2026-02', 'EUR', 1, 0.05], ['2026-03', 'USD', 1, 0], ['2026-04', 'USD', 2, 110], [null, 'EUR', 1, 0.1],
  ]);
});

test('deals.win_probability takes open stages and numbers from 0 to 1 only', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (const value of [{ won: 1 }, { lost: 0 }, { proposal: 1.5 }, { proposal: -0.1 }, { proposal: '0.5' }, { someday: 0.5 }, ['proposal']]) {
    const err = failure(await env.run('policy set', { key: 'deals.win_probability', value }, ATTEST));
    assert.equal(err.code, 'validation', JSON.stringify(value));
    assert.match(err.hint + err.message, /0 to 1|object|open stage/, JSON.stringify(value));
  }
  await env.ok('policy set', { key: 'deals.win_probability', value: { negotiation: 1, lead: 0 } }, ATTEST);
  assert.deepEqual((await env.ok('policy get', { key: 'deals.win_probability' })).value, { negotiation: 1, lead: 0 });
  // A stored value that went bad (written by hand) falls back to the default rather than weighting with it.
  const db = env.openRaw();
  try { withOp(env.rt, db, () => db.raw.prepare("UPDATE policy SET value = ? WHERE id = 'deals.win_probability'").run(JSON.stringify({ lead: 7 }))); } finally { db.close(); }
  assert.deepEqual((await env.ok('policy get', { key: 'deals.win_probability' })).value, {});
});

test('report won: won and lost per period by the time they closed, with every period listed, win rate, amounts per currency and days to win', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  env.clock.set('2026-01-10T00:00:00.000Z');
  const a = await deal(env, { amount: 100 });
  const b = await deal(env, { amount: 50, currency: 'EUR' });
  const c = await deal(env, { amount: 70 });
  const d = await deal(env, {});
  env.clock.set('2026-01-20T00:00:00.000Z');
  await env.ok('deal move', { id: a, stage: 'won' });
  env.clock.set('2026-03-01T00:00:00.000Z');
  await env.ok('deal move', { id: b, stage: 'won' });
  await env.ok('deal move', { id: c, stage: 'lost' });
  await env.ok('deal move', { id: d, stage: 'won' });
  await env.ok('deal move', { id: d, stage: 'proposal' });
  env.clock.set('2026-03-15T00:00:00.000Z');

  const report = await env.ok('report won');
  assert.equal(report.since, '2025-04-01T00:00:00.000Z', 'twelve months, the current one included');
  assert.equal(report.periods.length, 12);
  assert.deepEqual(report.periods.slice(-3), [
    { period: '2026-01', won: 1, lost: 0, win_rate: 1, amounts: [{ currency: 'USD', won: 100, lost: 0 }], avg_days_to_win: 10 },
    { period: '2026-02', won: 0, lost: 0, win_rate: null, amounts: [], avg_days_to_win: null },
    { period: '2026-03', won: 1, lost: 1, win_rate: 0.5, amounts: [{ currency: 'EUR', won: 50, lost: 0 }, { currency: 'USD', won: 0, lost: 70 }], avg_days_to_win: 50 },
  ]);
  assert.deepEqual(report.total, { won: 2, lost: 1, win_rate: 0.667, amounts: [{ currency: 'EUR', won: 50, lost: 0 }, { currency: 'USD', won: 100, lost: 70 }], avg_days_to_win: 30 }, 'the deal moved back out of won is not counted');

  const quarters = await env.ok('report won', { by: 'quarter', since: '2026-01-01' });
  assert.deepEqual(quarters.periods.map((p: { period: string; won: number }) => [p.period, p.won]), [['2026-Q1', 2]]);
  const years = await env.ok('report won', { by: 'year' });
  assert.deepEqual(years.periods.map((p: { period: string }) => p.period), ['2024', '2025', '2026']);
  const february = await env.ok('report won', { since: '2026-02-01', until: '2026-02-28' });
  assert.deepEqual(february.periods.map((p: { period: string; won: number }) => [p.period, p.won]), [['2026-02', 0]]);

  assert.equal(failure(await env.run('report won', { since: '2000-01-01' })).code, 'validation', 'more than 120 months');
  assert.equal((await env.ok('report won', { since: '2000-01-01', by: 'year' })).periods.length, 27);
  assert.equal(failure(await env.run('report won', { since: '2026-03-02', until: '2026-03-01' })).code, 'validation');
  assert.equal(failure(await env.run('report won', { since: 'March' })).code, 'validation');
});

test('report activity: counts per agent, person, company or kind in a time range, most first, with a count per kind', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'hestia', kind: 'hermes', role: 'writer' });
  env.clock.set('2026-03-01T00:00:00.000Z');
  const company = (await env.ok('company add', { name: 'Engines' })).id;
  const ada = (await env.ok('person add', { name: 'Ada', company_id: company })).id;
  const bob = (await env.ok('person add', { name: 'Bob' })).id;
  await env.ok('activity add', { kind: 'call', person_id: ada, body: 'call', occurred_at: '2026-02-01T10:00:00Z' });
  await env.ok('activity add', { kind: 'meeting', person_id: ada, company_id: company, body: 'meeting' });
  await env.ok('activity add', { kind: 'note', person_id: bob, body: 'note' }, { as: 'hestia' });
  await env.ok('activity add', { kind: 'call', person_id: bob, body: 'call' }, { as: 'hestia' });
  await env.ok('activity add', { kind: 'call', company_id: company, body: 'old call', occurred_at: '2025-12-01T10:00:00Z' });
  await env.ok('activity add', { kind: 'email', person_id: ada, body: 'old email', occurred_at: '2025-06-01T10:00:00Z' });

  const byAgent = await env.ok('report activity');
  assert.equal(byAgent.since, '2026-01-30T00:00:00.000Z');
  assert.equal(byAgent.activities, 4, 'the December call and the June email are outside the last 30 days');
  assert.deepEqual(byAgent.items, [
    { agent: 'hestia', total: 2, by_kind: { note: 1, call: 1, meeting: 0, email: 0, other: 0 } },
    { agent: 'tester', total: 2, by_kind: { note: 0, call: 1, meeting: 1, email: 0, other: 0 } },
  ]);

  const byPerson = await env.ok('report activity', { by: 'person', since: '2025-01-01', limit: 1 });
  assert.deepEqual(byPerson.items, [{ person: { id: ada, name: 'Ada' }, total: 3, by_kind: { note: 0, call: 1, meeting: 1, email: 1, other: 0 } }]);
  assert.deepEqual([byPerson.activities, byPerson.total, byPerson.truncated], [6, 3, true], 'Ada, Bob, and the activity with no person');

  const byCompany = await env.ok('report activity', { by: 'company', since: '2025-01-01' });
  assert.deepEqual(byCompany.items.map((i: { company: unknown; total: number }) => [i.company, i.total]), [[null, 4], [{ id: company, name: 'Engines' }, 2]]);

  const byKind = await env.ok('report activity', { by: 'kind', until: '2026-02-28' });
  assert.deepEqual(byKind.items, [{ kind: 'call', total: 1 }]);
});

test('reports are reads: a reader may run them, and each run is in the access log, not the audit log', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'eye', kind: 'x', role: 'reader' });
  for (const name of ['report pipeline', 'report won', 'report activity']) await env.ok(name, {}, { as: 'eye' });
  const db = env.openRaw();
  try {
    const reads = db.raw.prepare("SELECT COUNT(*) AS n FROM access_log WHERE command LIKE 'report %'").get() as { n: number };
    const ops = db.raw.prepare("SELECT COUNT(*) AS n FROM audit_op WHERE command LIKE 'report %'").get() as { n: number };
    assert.deepEqual([reads.n, ops.n], [3, 0]);
  } finally { db.close(); }
});
