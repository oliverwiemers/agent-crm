import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};
const names = async (env: TestEnv, args: Record<string, unknown>, command = 'person list'): Promise<string[]> =>
  (await env.ok(command, args)).items.map((r: { name?: string; title?: string }) => r.name ?? r.title);

async function people(env: TestEnv): Promise<void> {
  env.clock.set('2026-01-01T10:00:00.000Z');
  await env.ok('person add', { name: 'ada', email: 'ada@example.com', tags: ['vip', 'investor'], custom: { source: 'import', score: 3, active: true } });
  env.clock.set('2026-02-01T10:00:00.000Z');
  await env.ok('person add', { name: 'Bob', tags: ['vip'], custom: { source: 'form', score: 3.5 } });
  env.clock.set('2026-03-01T10:00:00.000Z');
  await env.ok('person add', { name: 'Cy', email: 'cy@example.com', tags: ['churned'], custom: { source: 'import', active: false } });
  env.clock.set('2026-03-01T11:00:00.000Z');
  await env.ok('person add', { name: 'dee', tags: [] });
}

test('tags_all, tags_any and tags_none filter by several tags', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await people(env);
  assert.deepEqual(await names(env, { tags_all: ['vip', 'investor'] }), ['ada']);
  assert.deepEqual(await names(env, { tags_all: ['vip', 'vip'] }), ['Bob', 'ada'], 'a repeated tag counts once');
  assert.deepEqual(await names(env, { tags_any: ['investor', 'churned'] }), ['Cy', 'ada']);
  assert.deepEqual(await names(env, { tags_none: ['vip'] }), ['dee', 'Cy']);
  assert.deepEqual(await names(env, { tags_any: ['vip'], tags_none: ['investor'] }), ['Bob']);
  assert.equal(failure(await env.run('person list', { tags_any: [] })).code, 'validation');
});

test('custom filters match a value of its type, and null means the key is not set', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await people(env);
  assert.deepEqual(await names(env, { custom: { source: 'import' } }), ['Cy', 'ada']);
  assert.deepEqual(await names(env, { custom: { source: 'import', active: true } }), ['ada']);
  assert.deepEqual(await names(env, { custom: { active: false } }), ['Cy']);
  assert.deepEqual(await names(env, { custom: { score: 3.5 } }), ['Bob']);
  assert.deepEqual(await names(env, { custom: { score: '3' } }), [], 'the string "3" is not the number 3');
  assert.deepEqual(await names(env, { custom: { source: null } }), ['dee']);
  assert.equal(failure(await env.run('person list', { custom: { source: ['import'] } })).code, 'validation');
  assert.equal(failure(await env.run('person list', { custom: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 1])) })).code, 'validation');
});

test('created and updated times filter inclusively; a date means the start or end of that day', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await people(env);
  assert.deepEqual(await names(env, { created_since: '2026-02-01' }), ['dee', 'Cy', 'Bob']);
  assert.deepEqual(await names(env, { created_until: '2026-02-01' }), ['Bob', 'ada']);
  assert.deepEqual(await names(env, { created_since: '2026-02-01T10:00:00Z', created_until: '2026-02-01T10:00:00Z' }), ['Bob']);
  const ada = (await env.ok('person list', { q: 'ada' })).items[0].id;
  env.clock.set('2026-04-01T00:00:00.000Z');
  await env.ok('person update', { id: ada, title: 'CTO' });
  assert.deepEqual(await names(env, { updated_since: '2026-04-01' }), ['ada']);
  assert.deepEqual(await names(env, { updated_until: '2026-03-31' }), ['dee', 'Cy', 'Bob']);
  const err = failure(await env.run('person list', { updated_since: 'April' }));
  assert.equal(err.code, 'validation');
  assert.match(err.hint, /--updated-since/);
});

test('sort by any column, either way, with empty values last and case ignored; a sorted list pages with its own cursor', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await people(env);
  assert.deepEqual(await names(env, { sort: 'name' }), ['ada', 'Bob', 'Cy', 'dee']);
  assert.deepEqual(await names(env, { sort: 'name', order: 'desc' }), ['dee', 'Cy', 'Bob', 'ada']);
  // Bob and dee have no email: they come last either way, in id order.
  const byEmail = await names(env, { sort: 'email' });
  assert.deepEqual([byEmail.slice(0, 2), byEmail.slice(2).sort()], [['ada', 'Cy'], ['Bob', 'dee']]);
  const byEmailDesc = await names(env, { sort: 'email', order: 'desc' });
  assert.deepEqual([byEmailDesc.slice(0, 2), byEmailDesc.slice(2).sort()], [['Cy', 'ada'], ['Bob', 'dee']]);
  assert.deepEqual(await names(env, { order: 'asc' }), ['ada', 'Bob', 'Cy', 'dee'], 'order alone sorts by created_at');

  const first = await env.ok('person list', { sort: 'name', limit: 3 });
  assert.deepEqual(first.items.map((p: { name: string }) => p.name), ['ada', 'Bob', 'Cy']);
  const second = await env.ok('person list', { sort: 'name', limit: 3, cursor: first.next_cursor });
  assert.deepEqual([second.items.map((p: { name: string }) => p.name), second.next_cursor], [['dee'], null]);
  assert.match(failure(await env.run('person list', { sort: 'email', cursor: first.next_cursor })).message, /another sort/);
  assert.equal(failure(await env.run('person list', { cursor: first.next_cursor })).code, 'validation', 'a sorted cursor is not a newest-first cursor');
  const plain = await env.ok('person list', { limit: 2 });
  assert.equal(failure(await env.run('person list', { sort: 'name', cursor: plain.next_cursor })).code, 'validation');
  assert.equal(failure(await env.run('person list', { sort: 'tier_id' })).code, 'validation');

  const deal = await env.ok('deal add', { title: 'Small', amount: 5 });
  await env.ok('deal add', { title: 'Big', amount: 500 });
  await env.ok('deal add', { title: 'None' });
  assert.deepEqual(await names(env, { sort: 'amount', order: 'desc' }, 'deal list'), ['Big', 'Small', 'None']);
  await env.ok('activity add', { deal_id: deal.id, body: 'b' });
  assert.equal(failure(await env.run('activity list', { sort: 'kind', before_id: 'act_x' })).code, 'validation');
});

test('cli: repeatable tag filters, a custom object and a sort', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await people(env);
  const out = await env.cli(['person', 'list', '--tags-any', 'vip', '--tags-any', 'churned', '--custom', '{"source":"import"}', '--sort', 'name', '--order', 'desc', '--as', 'tester']);
  assert.equal(out.code, 0, out.stdout);
  assert.deepEqual(JSON.parse(out.stdout).data.items.map((p: { name: string }) => p.name), ['Cy', 'ada']);
});
