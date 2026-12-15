import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope } from '../src/core/types.ts';
import { makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const DAY = 86_400_000;
const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};
const ids = (data: { items: { id: string }[] }): string[] => data.items.map((i) => i.id);

/** Inserts rows directly, in one logged operation: quicker than one command per row when a test needs many. */
function insertRows(env: TestEnv, table: string, rows: Record<string, unknown>[]): void {
  const db = env.openRaw();
  try {
    withOp(env.rt, db, () => {
      for (const over of rows) {
        const row: Record<string, unknown> = { created_at: env.clock.now(), updated_at: env.clock.now(), ...over };
        const cols = Object.keys(row);
        db.raw.prepare(`INSERT INTO ${table}(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...(cols.map((c) => row[c]) as never[]));
      }
    });
  } finally { db.close(); }
}

/** Inserts an emails row directly. */
function insertEmail(env: TestEnv, id: string, over: Record<string, unknown> = {}): void {
  insertRows(env, 'emails', [{ id, to_addrs: '["x@example.com"]', subject: 'Hello', body_text: 'Body', status: 'draft', ...over }]);
}

const many = (n: number, make: (i: number) => Record<string, unknown>): Record<string, unknown>[] => Array.from({ length: n }, (_, i) => make(i));
const pad = (i: number): string => String(i).padStart(3, '0');

test('search finds a person by name, a company by domain, a deal by title, an activity by body', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada Lovelace' });
  const c = await env.ok('company add', { name: 'Acme', domain: 'acme.example' });
  const d = await env.ok('deal add', { title: 'Pilot for seats' });
  const a = await env.ok('activity add', { body: 'discussed pricing tiers', person_id: p.id });
  const tk = await env.ok('task add', { title: 'Send the quote' });
  insertEmail(env, 'eml_one', { subject: 'Renewal proposal', body_text: 'Please see the attached figures' });

  const byName = await env.ok('search', { query: 'lovelace' });
  assert.equal(byName.mode, 'fts');
  assert.deepEqual(byName.items.map((i: any) => [i.type, i.id, i.title]), [['person', p.id, 'Ada Lovelace']]);
  assert.match(byName.items[0].snippet, /Lovelace/);
  assert.deepEqual(ids(await env.ok('search', { query: 'acme.example' })), [c.id]);
  assert.deepEqual(ids(await env.ok('search', { query: 'PILOT' })), [d.id]);
  assert.deepEqual(ids(await env.ok('search', { query: 'pricing' })), [a.id]);
  assert.deepEqual(ids(await env.ok('search', { query: 'quote' })), [tk.id]);
  const mail = await env.ok('search', { query: 'figures' });
  assert.deepEqual(mail.items.map((i: any) => [i.type, i.id, i.title]), [['email', 'eml_one', 'Renewal proposal']]);
  assert.deepEqual(ids(await env.ok('search', { query: 'renewal' })), ['eml_one']);
  assert.deepEqual(ids(await env.ok('search', { query: 'ada lovelace' })), [p.id]);
  assert.deepEqual(ids(await env.ok('search', { query: 'ada pilot' })), []);
});

test('search types and limit narrow the result; an empty query is validation', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Acme Person' });
  await env.ok('company add', { name: 'Acme Co' });
  await env.ok('deal add', { title: 'Acme deal' });
  assert.equal((await env.ok('search', { query: 'acme' })).items.length, 3);
  assert.deepEqual(ids(await env.ok('search', { query: 'acme', types: ['person'] })), [p.id]);
  assert.equal((await env.ok('search', { query: 'acme', types: ['person', 'deal'] })).items.length, 2);
  assert.equal((await env.ok('search', { query: 'acme', limit: 2 })).items.length, 2);
  for (const query of ['', '   ']) {
    const e = failure(await env.run('search', { query }));
    assert.equal(e.code, 'validation');
    assert.match(e.hint, /search/);
  }
  assert.equal(failure(await env.run('search', { query: 'x', limit: 101 })).code, 'validation');
  assert.equal(failure(await env.run('search', { query: 'x', types: ['agent'] })).code, 'validation');
});

test('search with fts and with the like fallback returns the same ids', async (t) => {
  const fts = makeEnv();
  const plain = makeEnv({ env: { ACRM_NO_FTS: '1' } });
  t.after(fts.dispose);
  t.after(plain.dispose);
  const queries = ['ada', 'acme.example', 'pilot', 'pricing', 'müller', '🎉', 'ada lovelace', 'nothing-matches'];
  const seeded: string[][] = [];
  for (const env of [fts, plain]) {
    const p = await env.ok('person add', { name: 'Ada Lovelace', email: 'ada@example.com' });
    await env.ok('person add', { name: 'Hans Müller' });
    await env.ok('company add', { name: 'Acme', domain: 'acme.example' });
    await env.ok('deal add', { title: 'Pilot for seats' });
    await env.ok('activity add', { body: 'party time 🎉 for pricing', person_id: p.id });
    await env.ok('task add', { title: 'Call Ada back' });
    seeded.push([]);
  }
  assert.equal((await fts.ok('search', { query: 'ada' })).mode, 'fts');
  assert.equal((await plain.ok('search', { query: 'ada' })).mode, 'like');
  for (const query of queries) {
    const a = await fts.ok('search', { query });
    const b = await plain.ok('search', { query });
    assert.deepEqual(a.items.map((i: any) => [i.type, i.title]).sort(), b.items.map((i: any) => [i.type, i.title]).sort(), `query ${query}`);
  }
  assert.ok((await plain.ok('search', { query: 'ada' })).items.length >= 2);
});

test('search treats FTS operators as plain text', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'plain person' });
  for (const q of ['"', 'a AND', 'NEAR(', '*', 'x:y', 'OR', 'a OR b', '-x', '(', 'title:ada', '^a']) {
    assert.equal((await env.run('search', { query: q })).ok, true, q);
  }
  const quoted = await env.ok('search', { query: 'x:y' });
  assert.deepEqual(quoted.items, []);
  await env.ok('person add', { name: 'Zed AND Yan' });
  assert.equal((await env.ok('search', { query: 'AND' })).items.length, 1);
  assert.equal((await env.ok('search', { query: '*' })).items.length, 0);
});

test('search finds non-ASCII: "müller" and "🎉"', async (t) => {
  for (const noFts of [false, true]) {
    const env = makeEnv(noFts ? { env: { ACRM_NO_FTS: '1' } } : {});
    t.after(env.dispose);
    const p = await env.ok('person add', { name: 'Hans Müller' });
    const c = await env.ok('company add', { name: 'Party Co' });
    const a = await env.ok('activity add', { body: 'we celebrated 🎉 together', company_id: c.id });
    assert.deepEqual(ids(await env.ok('search', { query: 'müller' })), [p.id], `noFts ${noFts}`);
    assert.deepEqual(ids(await env.ok('search', { query: 'MÜLLER' })), [p.id]);
    assert.deepEqual(ids(await env.ok('search', { query: '🎉' })), [a.id]);
  }
});

test('search reflects updates and deletes', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada Lovelace' });
  assert.deepEqual(ids(await env.ok('search', { query: 'lovelace' })), [p.id]);
  await env.ok('person update', { id: p.id, name: 'Ada Byron' });
  assert.deepEqual(ids(await env.ok('search', { query: 'lovelace' })), []);
  assert.deepEqual(ids(await env.ok('search', { query: 'byron' })), [p.id]);
  await env.ok('person delete', { id: p.id });
  assert.deepEqual(ids(await env.ok('search', { query: 'byron' })), []);
});

test('context for a person includes company, deals, activities newest first, open tasks only', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const c = await env.ok('company add', { name: 'Acme' });
  const p = await env.ok('person add', { name: 'Ada', company_id: c.id });
  const other = await env.ok('person add', { name: 'Bob', company_id: c.id });
  const d = await env.ok('deal add', { title: 'Pilot', person_id: p.id });
  await env.ok('deal add', { title: 'Not hers', person_id: other.id });
  const first = await env.ok('activity add', { body: 'first', person_id: p.id });
  env.clock.advance(1000);
  const second = await env.ok('activity add', { body: 'second', person_id: p.id });
  await env.ok('activity add', { body: 'about bob', person_id: other.id });
  const open = await env.ok('task add', { title: 'open one', person_id: p.id });
  const done = await env.ok('task add', { title: 'done one', person_id: p.id });
  await env.ok('task done', { id: done.id });
  const cancelled = await env.ok('task add', { title: 'cancelled one', person_id: p.id, status: 'cancelled' });
  insertEmail(env, 'eml_old', { person_id: p.id, created_at: '2026-01-01T00:00:00.000Z' });
  insertEmail(env, 'eml_new', { person_id: p.id, created_at: '2026-01-01T00:00:05.000Z' });
  insertEmail(env, 'eml_bob', { person_id: other.id });

  const ctx = await env.ok('context', { id: p.id });
  assert.equal(ctx.record.id, p.id);
  assert.equal(ctx.company.id, c.id);
  assert.deepEqual(ctx.people, { items: [], total: 0, truncated: false });
  assert.deepEqual(ctx.deals.items.map((x: any) => x.id), [d.id]);
  assert.deepEqual(ctx.activities.items.map((x: any) => x.id), [second.id, first.id]);
  assert.deepEqual(ctx.emails.items.map((x: any) => x.id), ['eml_new', 'eml_old']);
  assert.deepEqual(ctx.tasks.items.map((x: any) => x.id), [open.id]);
  assert.ok(!ctx.tasks.items.some((x: any) => x.id === cancelled.id));
  assert.equal('body_html' in ctx.emails.items[0], false);
});

test('context for a company lists its people; for a deal its company and person; caps activities at 20 and emails at 10', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const c = await env.ok('company add', { name: 'Acme' });
  const p = await env.ok('person add', { name: 'Ada', company_id: c.id });
  const d = await env.ok('deal add', { title: 'Pilot', company_id: c.id, person_id: p.id });
  for (let i = 0; i < 25; i++) {
    env.clock.advance(1000);
    await env.ok('activity add', { body: `n${i}`, deal_id: d.id });
  }
  for (let i = 0; i < 12; i++) insertEmail(env, `eml_${String(i).padStart(2, '0')}`, { deal_id: d.id, created_at: new Date(Date.parse('2026-02-01T00:00:00Z') + i * 1000).toISOString() });
  const company = await env.ok('context', { id: c.id });
  assert.equal(company.company, null);
  assert.deepEqual(company.people.items.map((x: any) => x.id), [p.id]);
  assert.deepEqual(company.deals.items.map((x: any) => x.id), [d.id]);
  const deal = await env.ok('context', { id: d.id });
  assert.equal(deal.company.id, c.id);
  assert.deepEqual(deal.people.items.map((x: any) => x.id), [p.id]);
  assert.equal(deal.activities.items.length, 20);
  assert.equal(deal.activities.items[0].body, 'n24');
  assert.equal(deal.emails.items.length, 10);
  assert.equal(deal.emails.items[0].id, 'eml_11');
});

test('context: missing id is not_found, an id of an unsupported kind is validation', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const e = failure(await env.run('context', { id: 'per_missing' }));
  assert.equal(e.code, 'not_found');
  assert.match(e.hint, /search/);
  assert.equal(failure(await env.run('context', { id: 'nonsense' })).code, 'validation');
  assert.equal(failure(await env.run('context', { id: 'agt_system' })).code, 'validation');
});

test('brief: overdue vs due today by the fake clock; stale deals; by_stage totals; stale sending shown as unknown', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  env.clock.set('2026-03-10T12:00:00.000Z');
  const p = await env.ok('person add', { name: 'Ada' });
  const overdue = await env.ok('task add', { title: 'late', due_at: '2026-03-10T11:00:00Z' });
  const earlier = await env.ok('task add', { title: 'days late', due_at: '2026-03-08T09:00:00Z' });
  const today = await env.ok('task add', { title: 'later today', due_at: '2026-03-10T17:00:00Z' });
  await env.ok('task add', { title: 'tomorrow', due_at: '2026-03-11T00:00:00Z' });
  await env.ok('task add', { title: 'no due date' });
  const doneLate = await env.ok('task add', { title: 'done late', due_at: '2026-03-01T00:00:00Z' });
  await env.ok('task done', { id: doneLate.id });

  const stale = await env.ok('deal add', { title: 'quiet', amount: 100, stage: 'lead' });
  const active = await env.ok('deal add', { title: 'active', amount: 50, stage: 'lead' });
  await env.ok('deal add', { title: 'won one', amount: 7, stage: 'won' });
  env.clock.advance(20 * DAY);
  await env.ok('activity add', { body: 'called', deal_id: active.id });
  const fresh = await env.ok('deal add', { title: 'fresh', amount: 25.5, stage: 'proposal' });
  void p; void fresh;

  insertEmail(env, 'eml_draft', { status: 'draft' });
  insertEmail(env, 'eml_draft2', { status: 'draft' });
  insertEmail(env, 'eml_failed', { status: 'failed' });
  insertEmail(env, 'eml_sent', { status: 'sent' });
  insertEmail(env, 'eml_fresh_sending', { status: 'sending', claimed_at: new Date(Date.parse(env.clock.now()) - 30_000).toISOString() });
  insertEmail(env, 'eml_stale_sending', { status: 'sending', claimed_at: new Date(Date.parse(env.clock.now()) - 121_000).toISOString() });

  // Twenty days on, all four dated tasks are overdue; the clock is then reset to the day they were set up around.
  const b1 = await env.ok('brief');
  assert.deepEqual(b1.emails, { draft: 2, failed: 1, unknown: 1 });
  assert.deepEqual(b1.deals.by_stage, [
    { pipeline: 'default', stage: 'lead', currency: 'USD', count: 2, total: 150 },
    { pipeline: 'default', stage: 'proposal', currency: 'USD', count: 1, total: 25.5 },
    { pipeline: 'default', stage: 'won', currency: 'USD', count: 1, total: 7 },
  ]);
  assert.deepEqual(b1.deals.stale.items.map((d: any) => d.id), [stale.id]);
  assert.deepEqual(b1.tasks.due_today, { items: [], total: 0, truncated: false });
  assert.equal(b1.tasks.overdue.items.length, 4);
  assert.deepEqual(Object.keys(b1.tasks.overdue.items[0]).sort(), ['assigned_agent', 'company_id', 'deal_id', 'due_at', 'external', 'id', 'person_id', 'title']);

  env.clock.set('2026-03-10T12:00:00.000Z');
  const b2 = await env.ok('brief');
  assert.deepEqual(b2.tasks.overdue.items.map((x: any) => x.id), [earlier.id, overdue.id]);
  assert.deepEqual(b2.tasks.due_today.items.map((x: any) => x.id), [today.id]);
  assert.deepEqual(b2.deals.stale, { items: [], total: 0, truncated: false });
  assert.ok(b2.agents_last_24h.some((a: any) => a.agent === 'tester' && a.writes > 0 && a.failures === 0));
});

test('brief: agents_last_24h counts writes and failures per agent inside the window', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  await env.ok('person add', { name: 'Ada' }, { as: 'wendy' });
  await env.ok('person add', { name: 'Bob' }, { as: 'wendy' });
  failure(await env.run('person add', { name: '' }, { as: 'wendy' }));
  const fresh = await env.ok('brief');
  const wendy = fresh.agents_last_24h.find((a: any) => a.agent === 'wendy');
  assert.deepEqual(wendy, { agent: 'wendy', writes: 2, failures: 1 });
  env.clock.advance(25 * 3_600_000);
  const later = await env.ok('brief');
  assert.equal(later.agents_last_24h.find((a: any) => a.agent === 'wendy'), undefined);
});

test('brief: by_stage is per stage and currency, never adding one currency to another; ordered by stage, then currency', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('deal add', { title: 'usd', amount: 100, currency: 'USD', stage: 'proposal' });
  await env.ok('deal add', { title: 'jpy', amount: 100, currency: 'JPY', stage: 'proposal' });
  await env.ok('deal add', { title: 'eur', amount: 5, currency: 'EUR', stage: 'proposal' });
  await env.ok('deal add', { title: 'eur two', amount: 2.5, currency: 'EUR', stage: 'proposal' });
  await env.ok('deal add', { title: 'no amount', stage: 'lead' });
  const b = await env.ok('brief');
  assert.deepEqual(b.deals.by_stage, [
    { pipeline: 'default', stage: 'lead', currency: 'USD', count: 1, total: 0 },
    { pipeline: 'default', stage: 'proposal', currency: 'EUR', count: 2, total: 7.5 },
    { pipeline: 'default', stage: 'proposal', currency: 'JPY', count: 1, total: 100 },
    { pipeline: 'default', stage: 'proposal', currency: 'USD', count: 1, total: 100 },
  ]);
});

test('search at its cap + 1: total counts every match and truncated says items were left out', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  insertRows(env, 'people', many(21, (i) => ({ id: `per_${pad(i)}`, name: `Capped ${pad(i)}` })));
  const cut = await env.ok('search', { query: 'capped' });
  assert.equal(cut.items.length, 20);
  assert.equal(cut.total, 21);
  assert.equal(cut.truncated, true);
  const small = await env.ok('search', { query: 'capped', limit: 3 });
  assert.deepEqual([small.items.length, small.total, small.truncated], [3, 21, true]);
  const all = await env.ok('search', { query: 'capped', limit: 21 });
  assert.deepEqual([all.items.length, all.total, all.truncated], [21, 21, false]);
  const none = await env.ok('search', { query: 'nobody' });
  assert.deepEqual([none.items, none.total, none.truncated], [[], 0, false]);
});

test('search with more than 20 words is refused naming the limit; no word is dropped', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12 w13 w14 w15 w16 w17 w18 w19 w20' });
  const twenty = Array.from({ length: 20 }, (_, i) => `w${i + 1}`).join(' ');
  assert.equal((await env.ok('search', { query: twenty })).items.length, 1);
  const e = failure(await env.run('search', { query: `${twenty} nomatch` }));
  assert.equal(e.code, 'validation');
  assert.match(e.message, /21 words/);
  assert.match(e.message, /20/);
});

test('context at each cap + 1: every list carries total and truncated', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  insertRows(env, 'companies', [{ id: 'com_big', name: 'Big' }]);
  insertRows(env, 'people', many(51, (i) => ({ id: `per_${pad(i)}`, name: `P${i}`, company_id: 'com_big' })));
  insertRows(env, 'deals', many(51, (i) => ({ id: `deal_${pad(i)}`, title: `D${i}`, stage: 'lead', company_id: 'com_big' })));
  insertRows(env, 'activities', many(21, (i) => ({ id: `act_${pad(i)}`, kind: 'note', body: `A${i}`, occurred_at: env.clock.now(), company_id: 'com_big' })));
  insertRows(env, 'tasks', many(51, (i) => ({ id: `task_${pad(i)}`, title: `T${i}`, company_id: 'com_big' })));
  for (let i = 0; i < 11; i++) insertEmail(env, `eml_${pad(i)}`, { company_id: 'com_big' });
  const c = await env.ok('context', { id: 'com_big' });
  const shape = (l: any) => [l.items.length, l.total, l.truncated];
  assert.deepEqual(shape(c.people), [50, 51, true]);
  assert.deepEqual(shape(c.deals), [50, 51, true]);
  assert.deepEqual(shape(c.activities), [20, 21, true]);
  assert.deepEqual(shape(c.emails), [10, 11, true]);
  assert.deepEqual(shape(c.tasks), [50, 51, true]);
  const d = await env.ok('context', { id: 'deal_000' });
  assert.deepEqual(d.deals, { items: [], total: 0, truncated: false });
  assert.deepEqual(shape(d.activities), [0, 0, false]);
});

test('brief at each cap + 1: overdue, due today and stale deals carry total and truncated', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  env.clock.set('2026-03-10T12:00:00.000Z');
  insertRows(env, 'tasks', many(51, (i) => ({ id: `task_o${pad(i)}`, title: `late ${i}`, due_at: '2026-03-09T00:00:00.000Z' })));
  insertRows(env, 'tasks', many(51, (i) => ({ id: `task_t${pad(i)}`, title: `today ${i}`, due_at: '2026-03-10T20:00:00.000Z' })));
  insertRows(env, 'deals', many(51, (i) => ({ id: `deal_${pad(i)}`, title: `quiet ${i}`, stage: 'lead', currency: 'USD', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' })));
  const b = await env.ok('brief');
  const shape = (l: any) => [l.items.length, l.total, l.truncated];
  assert.deepEqual(shape(b.tasks.overdue), [50, 51, true]);
  assert.deepEqual(shape(b.tasks.due_today), [50, 51, true]);
  assert.deepEqual(shape(b.deals.stale), [50, 51, true]);
});

test('a hit in a long activity body returns type, id and a snippet that contains the matched word', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada' });
  const body = `${'filler words go here '.repeat(240)}the zanzibar contract was signed ${'and more filler '.repeat(10)}`;
  assert.ok(body.length > 5000 - 200 && body.length < 6000);
  const a = await env.ok('activity add', { body, person_id: p.id });
  const hit = (await env.ok('search', { query: 'zanzibar' })).items[0];
  assert.equal(hit.type, 'activity');
  assert.equal(hit.id, a.id);
  assert.match(hit.snippet, /zanzibar/);
  assert.ok(hit.snippet.length < 200);
});
