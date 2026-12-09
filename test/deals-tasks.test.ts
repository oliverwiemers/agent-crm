import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope } from '../src/core/types.ts';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type Row = Record<string, unknown>;
const raw = (env: TestEnv, sql: string, ...params: unknown[]): Row[] => {
  const db = env.openRaw();
  try { return db.raw.prepare(sql).all(...(params as never[])).map((r) => ({ ...r })) as Row[]; } finally { db.close(); }
};
const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};
const ids = (data: { items: Row[] }) => data.items.map((r) => r.id);

test('deal: default stage lead and currency USD; move to won sets closed_at; move back clears it; unknown stage is validation', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const d = await env.ok('deal add', { title: 'Pilot', amount: 1200.5 });
  assert.equal(d.stage, 'lead');
  assert.equal(d.currency, 'USD');
  assert.equal(d.amount, 1200.5);
  assert.equal(d.closed_at, null);
  env.clock.advance(5000);
  const won = await env.ok('deal move', { id: d.id, stage: 'won' });
  assert.equal(won.stage, 'won');
  assert.equal(won.closed_at, '2026-01-01T00:00:05.000Z');
  env.clock.advance(5000);
  const lost = await env.ok('deal move', { id: d.id, stage: 'lost' });
  assert.equal(lost.closed_at, '2026-01-01T00:00:05.000Z');
  const back = await env.ok('deal move', { id: d.id, stage: 'negotiation' });
  assert.equal(back.closed_at, null);
  const bad = failure(await env.run('deal move', { id: d.id, stage: 'nope' }));
  assert.equal(bad.code, 'validation');
  assert.match(bad.hint, /lead, qualified/);
  assert.equal((await env.ok('deal get', { id: d.id })).stage, 'negotiation');
  assert.equal(failure(await env.run('deal move', { id: 'deal_missing', stage: 'won' })).code, 'not_found');
});

test('deal: stage and currency follow policy; add and update validate stage; amount is not negative; closed_at is not settable', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('policy set', { key: 'deals.stages', value: ['new', 'won', 'lost'] }, { reason: 'r', attestHuman: 'ok' });
  await env.ok('policy set', { key: 'deals.default_currency', value: 'EUR' }, { reason: 'r', attestHuman: 'ok' });
  const d = await env.ok('deal add', { title: 'D' });
  assert.deepEqual([d.stage, d.currency], ['new', 'EUR']);
  assert.equal(failure(await env.run('deal add', { title: 'D', stage: 'lead' })).code, 'validation');
  assert.equal(failure(await env.run('deal update', { id: d.id, stage: 'lead' })).code, 'validation');
  assert.equal(failure(await env.run('deal add', { title: 'D', amount: -1 })).code, 'validation');
  assert.equal(failure(await env.run('deal add', { title: 'D', currency: 'usd' })).code, 'validation');
  assert.equal(failure(await env.run('deal add', { title: 'D', closed_at: '2026-01-01T00:00:00.000Z' })).code, 'validation');
  assert.equal(failure(await env.run('deal add', { title: 'D', expected_close: '2026-13-01' })).code, 'validation');
  const closed = await env.ok('deal add', { title: 'Done already', stage: 'won' });
  assert.equal(closed.closed_at, '2026-01-01T00:00:00.000Z');
  const u = await env.ok('deal update', { id: d.id, stage: 'won', amount: 5 });
  assert.equal(u.closed_at, '2026-01-01T00:00:00.000Z');
});

test('deal list: filters open and stale_days, plus stage and company', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const c = await env.ok('company add', { name: 'Acme' });
  const a = await env.ok('deal add', { title: 'old quiet', company_id: c.id });
  const b = await env.ok('deal add', { title: 'old but active' });
  const w = await env.ok('deal add', { title: 'won deal', stage: 'won' });
  env.clock.advance(20 * 86_400_000);
  await env.ok('activity add', { body: 'called', deal_id: b.id });
  const fresh = await env.ok('deal add', { title: 'fresh' });
  assert.deepEqual(ids(await env.ok('deal list', { open: true, limit: 500 })).sort(), [a.id, b.id, fresh.id].sort());
  assert.deepEqual(ids(await env.ok('deal list', { open: false })), [w.id]);
  assert.deepEqual(ids(await env.ok('deal list', { stale_days: 14, open: true })), [a.id]);
  assert.deepEqual(ids(await env.ok('deal list', { stale_days: 14 })).sort(), [a.id, w.id].sort());
  assert.deepEqual(ids(await env.ok('deal list', { stage: 'won' })), [w.id]);
  assert.deepEqual(ids(await env.ok('deal list', { company_id: c.id })), [a.id]);
  assert.deepEqual(ids(await env.ok('deal list', { q: 'QUIET' })), [a.id]);
});

test('activity with no link is validation', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const bad = failure(await env.run('activity add', { body: 'orphan' }));
  assert.equal(bad.code, 'validation');
  assert.match(bad.hint, /person-id/);
  assert.equal(raw(env, 'SELECT * FROM activities').length, 0);
});

test('activity: kind and occurred_at default, created_by_agent is the actor, email_id is not settable', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  const p = await env.ok('person add', { name: 'Ada' });
  env.clock.advance(1234);
  const a = await env.ok('activity add', { body: 'hello', person_id: p.id }, { as: 'wendy' });
  assert.equal(a.kind, 'note');
  assert.equal(a.occurred_at, '2026-01-01T00:00:01.234Z');
  assert.equal(a.created_by_agent, 'wendy');
  assert.equal(a.email_id, null);
  assert.equal(failure(await env.run('activity add', { body: 'x', person_id: p.id, email_id: 'eml_x' })).code, 'validation');
  assert.equal(failure(await env.run('activity add', { body: 'x', person_id: p.id, created_by_agent: 'root' })).code, 'validation');
  assert.equal(failure(await env.run('activity add', { body: 'x', person_id: p.id, kind: 'dance' })).code, 'validation');
  assert.equal(failure(await env.run('activity add', { body: 'x', person_id: 'per_missing' })).code, 'validation');
  const call = await env.ok('activity add', { kind: 'call', body: 'rang', person_id: p.id, occurred_at: '2026-01-01T02:00:00+02:00' });
  assert.equal(call.occurred_at, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(ids(await env.ok('activity list', { kind: 'call' })), [call.id]);
  assert.deepEqual(ids(await env.ok('activity list', { person_id: p.id, q: 'HELLO' })), [a.id]);
});

test('activity update cannot remove the last link', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada' });
  const c = await env.ok('company add', { name: 'Acme' });
  const a = await env.ok('activity add', { body: 'x', person_id: p.id });
  assert.equal(failure(await env.run('activity update', { id: a.id, person_id: null })).code, 'validation');
  const moved = await env.ok('activity update', { id: a.id, person_id: null, company_id: c.id });
  assert.deepEqual([moved.person_id, moved.company_id], [null, c.id]);
  assert.equal((await env.ok('activity update', { id: a.id, body: 'changed' })).company_id, c.id);
});

test('task done sets status and completed_at; overdue filter uses the fake clock', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const past = await env.ok('task add', { title: 'past', due_at: '2025-12-31T00:00:00Z' });
  const soon = await env.ok('task add', { title: 'soon', due_at: '2026-02-01T00:00:00Z' });
  const undated = await env.ok('task add', { title: 'undated' });
  assert.equal(past.status, 'open');
  assert.equal(past.completed_at, null);
  assert.deepEqual(ids(await env.ok('task list', { overdue: true })), [past.id]);
  env.clock.set('2026-03-01T00:00:00.000Z');
  assert.deepEqual(ids(await env.ok('task list', { overdue: true })).sort(), [past.id, soon.id].sort());
  const done = await env.ok('task done', { id: past.id });
  assert.equal(done.status, 'done');
  assert.equal(done.completed_at, '2026-03-01T00:00:00.000Z');
  assert.deepEqual(ids(await env.ok('task list', { overdue: true })), [soon.id]);
  env.clock.advance(1000);
  assert.equal((await env.ok('task done', { id: past.id })).completed_at, '2026-03-01T00:00:00.000Z');
  assert.deepEqual(ids(await env.ok('task list', { status: 'done' })), [past.id]);
  assert.equal((await env.ok('task list', { status: 'all' })).items.length, 3);
  assert.deepEqual(ids(await env.ok('task list', {})).sort(), [soon.id, undated.id].sort());
  assert.deepEqual(ids(await env.ok('task list', { due_before: '2026-01-15T00:00:00Z', status: 'all' })), [past.id]);
  const reopened = await env.ok('task update', { id: past.id, status: 'open' });
  assert.equal(reopened.completed_at, null);
  const cancelled = await env.ok('task update', { id: soon.id, status: 'cancelled' });
  assert.equal(cancelled.completed_at, null);
  assert.equal(failure(await env.run('task update', { id: soon.id, status: null })).code, 'validation');
});

test('task: assigned_agent must be a registered agent name; completed_at is not settable; filter by assignee', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  const ok = await env.ok('task add', { title: 'mine', assigned_agent: 'wendy' });
  assert.equal(ok.assigned_agent, 'wendy');
  const bad = failure(await env.run('task add', { title: 'x', assigned_agent: 'ghost' }));
  assert.equal(bad.code, 'validation');
  assert.match(bad.hint, /agent list/);
  assert.equal(failure(await env.run('task add', { title: 'x', completed_at: '2026-01-01T00:00:00Z' })).code, 'validation');
  assert.equal(failure(await env.run('task add', { title: 'x', due_at: 'tomorrow' })).code, 'validation');
  assert.deepEqual(ids(await env.ok('task list', { assigned_agent: 'wendy' })), [ok.id]);
  const done = await env.ok('task add', { title: 'born done', status: 'done' });
  assert.equal(done.completed_at, '2026-01-01T00:00:00.000Z');
});

test('a deal add is one op with a single insert change', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const res = await env.run('deal add', { title: 'Audited' });
  assert.ok(res.ok && res.op);
  const changes = raw(env, 'SELECT tbl, kind FROM audit_change WHERE op_id = ?', res.op!);
  assert.deepEqual(changes, [{ tbl: 'deals', kind: 'insert' }]);
});

test('task list due_before with an impossible time is validation, not an internal error', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  assert.equal(failure(await env.run('task list', { due_before: '2026-01-01T00:00:60Z' })).code, 'validation');
  assert.equal(failure(await env.run('task list', { due_before: '2026-01-01T00:00:00+99:99' })).code, 'validation');
  assert.equal(failure(await env.run('task add', { title: 'x', due_at: '2026-01-01T00:00:60Z' })).code, 'validation');
});
