import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope } from '../src/core/types.ts';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};
const count = (env: TestEnv, table: string): number => {
  const db = env.openRaw();
  try { return (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); }
};

test('people who share a normalised name are grouped', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const a = await env.ok('person add', { name: 'Ada  Lovelace', email: 'a1@x.example' });
  env.clock.advance(1000);
  const b = await env.ok('person add', { name: 'ada lovelace' });
  env.clock.advance(1000);
  const c = await env.ok('person add', { name: 'ＡＤＡ lovelace', email: 'a3@x.example' });
  await env.ok('person add', { name: 'Grace Hopper' });
  const d = await env.ok('person duplicates');
  assert.equal(d.same_name.total, 1);
  assert.equal(d.same_name.truncated, false);
  const group = d.same_name.items[0];
  assert.equal(group.count, 3);
  assert.equal(group.name, 'ada lovelace');
  assert.deepEqual(group.people.map((p: any) => p.id), [a.id, b.id, c.id]);
  assert.deepEqual(group.people.map((p: any) => p.email), ['a1@x.example', null, 'a3@x.example']);
  assert.deepEqual(Object.keys(group.people[0]).sort(), ['company_id', 'email', 'id', 'name']);
  assert.match(env.registry.get('person duplicates')!.summary, /person update/);
});

test('a person whose email domain is a company\'s domain and who has no company is listed, and one who is linked is not', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const co = await env.ok('company add', { name: 'Acme', domain: 'acme.example' });
  const loose = await env.ok('person add', { name: 'Loose', email: 'loose@acme.example' });
  await env.ok('person add', { name: 'Linked', email: 'linked@acme.example', company_id: co.id });
  await env.ok('person add', { name: 'Elsewhere', email: 'e@other.example' });
  await env.ok('person add', { name: 'No email' });
  const d = await env.ok('person duplicates');
  assert.equal(d.unlinked_company.total, 1);
  assert.deepEqual(d.unlinked_company.items, [{ person: { id: loose.id, name: 'Loose', email: 'loose@acme.example' }, company: { id: co.id, name: 'Acme', domain: 'acme.example' } }]);
  assert.deepEqual(d.same_name.items, []);
});

test('limit caps each list and sets truncated', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('company add', { name: 'Acme', domain: 'acme.example' });
  for (const n of ['One', 'Two', 'Three']) {
    await env.ok('person add', { name: n, email: `${n}@acme.example` });
    await env.ok('person add', { name: n });
  }
  const d = await env.ok('person duplicates', { limit: 2 });
  assert.equal(d.same_name.items.length, 2);
  assert.equal(d.same_name.total, 3);
  assert.equal(d.same_name.truncated, true);
  assert.equal(d.unlinked_company.items.length, 2);
  assert.equal(d.unlinked_company.total, 3);
  assert.equal(d.unlinked_company.truncated, true);
  const all = await env.ok('person duplicates');
  assert.equal(all.same_name.truncated, false);
  assert.equal(failure(await env.run('person duplicates', { limit: 0 })).code, 'validation');
  assert.equal(failure(await env.run('person duplicates', { limit: 501 })).code, 'validation');
});

test('groups are ordered by count descending, then name', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (const name of ['Zed', 'Zed', 'Amy', 'Amy', 'Bob', 'Bob', 'Bob']) await env.ok('person add', { name });
  const d = await env.ok('person duplicates');
  assert.deepEqual(d.same_name.items.map((g: any) => [g.name, g.count]), [['bob', 3], ['amy', 2], ['zed', 2]]);
});

test('a group lists at most 20 people and still reports its full count', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (let i = 0; i < 23; i++) await env.ok('person add', { name: 'Same Name' });
  const group = (await env.ok('person duplicates')).same_name.items[0];
  assert.equal(group.count, 23);
  assert.equal(group.people.length, 20);
});

test('it changes nothing', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Ada' });
  await env.ok('person add', { name: 'ada' });
  const before = { ops: count(env, 'audit_op'), people: count(env, 'people'), reads: count(env, 'access_log') };
  const e = await env.run('person duplicates');
  assert.equal(e.ok, true);
  assert.equal('op' in e, false);
  assert.equal(count(env, 'audit_op'), before.ops);
  assert.equal(count(env, 'people'), before.people);
  assert.equal(count(env, 'access_log'), before.reads + 1);
});

test('a reader may run it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'rita', kind: 'x', role: 'reader' });
  const e = await env.run('person duplicates', {}, { as: 'rita' });
  assert.ok(e.ok, JSON.stringify(e));
});
