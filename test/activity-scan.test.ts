import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const fails = async (env: TestEnv, args: Record<string, unknown>) => {
  const e = await env.run('activity list', args);
  assert.equal(e.ok, false, JSON.stringify(args));
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('activity list with no filter returns everyone\'s activities with person_name; a company-only activity has null', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const ada = await env.ok('person add', { name: 'Ada' });
  const ben = await env.ok('person add', { name: 'Ben' });
  const co = await env.ok('company add', { name: 'Acme' });
  env.clock.advance(1000);
  const a = await env.ok('activity add', { body: 'one', person_id: ada.id });
  env.clock.advance(1000);
  const b = await env.ok('activity add', { body: 'two', person_id: ben.id });
  env.clock.advance(1000);
  const c = await env.ok('activity add', { body: 'three', company_id: co.id });
  const list = await env.ok('activity list');
  assert.deepEqual(list.items.map((i: any) => [i.id, i.person_name]), [[c.id, null], [b.id, 'Ben'], [a.id, 'Ada']]);
  assert.equal(list.items[1].person_id, ben.id);
  assert.equal(list.next_cursor, null);
  const help = await env.ok('help', { command: 'activity list' });
  assert.match(JSON.stringify(help), /across everyone/);
});

test('--since is inclusive and keeps the activity time, not the time it was recorded', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const ada = await env.ok('person add', { name: 'Ada' });
  env.clock.set('2026-02-01T00:00:00.000Z');
  const exact = await env.ok('activity add', { body: 'x', person_id: ada.id, occurred_at: '2026-01-06T15:00:00Z' });
  const before = await env.ok('activity add', { body: 'y', person_id: ada.id, occurred_at: '2026-01-06T14:59:59Z' });
  const ids = async (since: string) => (await env.ok('activity list', { since })).items.map((i: any) => i.id);
  assert.deepEqual(await ids('2026-01-06T15:00:00Z'), [exact.id]);
  assert.deepEqual(await ids('2026-01-06T14:59:59Z'), [before.id, exact.id].sort().reverse());
  assert.deepEqual(await ids('2026-01-07'), []);
  assert.equal((await ids('2026-01-06')).length, 2);
});

test('--before-id pages through 7 activities exactly once when occurred_at and the clock go backwards', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const ada = await env.ok('person add', { name: 'Ada' });
  const clockTimes = ['2026-01-09T00:00:00.000Z', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z', '2026-01-12T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-12T00:00:00.000Z', '2026-01-05T00:00:00.000Z'];
  const made: string[] = [];
  for (const [i, at] of clockTimes.entries()) {
    env.clock.set(at);
    made.push((await env.ok('activity add', { body: `n${i}`, person_id: ada.id, occurred_at: clockTimes[(i * 3) % 7] })).id);
  }
  const all = (await env.ok('activity list', { limit: 100 })).items.map((i: any) => i.id);
  assert.equal(all.length, 7);
  assert.deepEqual([...all].sort(), [...made].sort());
  const seen: string[] = [];
  let before: string | undefined;
  for (let guard = 0; guard < 10; guard++) {
    const page = await env.ok('activity list', { limit: 2, ...(before ? { before_id: before } : {}) });
    seen.push(...page.items.map((i: any) => i.id));
    if (page.items.length < 2) break;
    before = page.items[page.items.length - 1].id;
  }
  assert.deepEqual(seen, all);
  // the cursor still works and gives the same pages
  const first = await env.ok('activity list', { limit: 3 });
  assert.deepEqual((await env.ok('activity list', { limit: 3, cursor: first.next_cursor })).items.map((i: any) => i.id), all.slice(3, 6));
  assert.deepEqual((await env.ok('activity list', { limit: 3, before_id: first.items[2].id })).items.map((i: any) => i.id), all.slice(3, 6));
});

test('an unknown --before-id is not_found; with --cursor it is a validation error', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const ada = await env.ok('person add', { name: 'Ada' });
  const act = await env.ok('activity add', { body: 'x', person_id: ada.id });
  const e = await fails(env, { before_id: 'act_000000000000' });
  assert.equal(e.code, 'not_found');
  assert.match(e.hint, /without --before-id/);
  const both = await fails(env, { before_id: act.id, cursor: 'abc' });
  assert.equal(both.code, 'validation');
  assert.match(both.hint, /only one/);
});

test('since forms: a date that does not exist or is not in the stated form is a validation error', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (const bad of ['2026-02-30', '2026-03-01T09:00:00+01:00', '2026-03-01t09:00:00z', '2026-03-01T09:00:00.0Z', '2026-3-1', 'last week', '']) {
    assert.equal((await fails(env, { since: bad })).code, 'validation', JSON.stringify(bad));
  }
  assert.match((await fails(env, { since: '2026-02-30' })).hint, /such as 2026-03-01/);
});

test('--since takes a time copied from an answer (milliseconds, as acrm prints them) and gives what the second form gives', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const ada = await env.ok('person add', { name: 'Ada' });
  env.clock.set('2026-12-11T00:00:00.000Z');
  const at = await env.ok('activity add', { body: 'x', person_id: ada.id });
  env.clock.advance(1);
  await env.ok('activity add', { body: 'y', person_id: ada.id });
  assert.equal(at.occurred_at, '2026-12-11T00:00:00.000Z');
  const copied = await env.ok('activity list', { since: at.occurred_at });
  assert.equal(copied.items.length, 2);
  assert.deepEqual(copied, await env.ok('activity list', { since: '2026-12-11T00:00:00Z' }));
  assert.equal((await env.ok('activity list', { since: '2026-12-11T00:00:00.001Z' })).items.length, 1, 'the milliseconds count');
  const forms = /such as 2026-03-01, a time such as 2026-03-01T09:00:00Z, or a time with milliseconds such as 2026-03-01T09:00:00\.000Z/;
  for (const bad of ['2026-12-11T00:00:00.00Z', '2026-03-01T09:00:00+01:00', '2026-03-01T09:00:00.0000Z']) {
    const e = await fails(env, { since: bad });
    assert.equal(e.code, 'validation', bad);
    assert.match(e.hint, forms, bad);
  }
  assert.match(JSON.stringify(await env.ok('help', { command: 'activity list' })), /2026-03-01T09:00:00\.000Z/);
});
