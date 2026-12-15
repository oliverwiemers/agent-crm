import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('a view saves a read command with its arguments and runs it again by name; --filter, --cursor and --limit adjust one run', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (const [title, stage, amount] of [['A', 'proposal', 10], ['B', 'proposal', 20], ['C', 'lead', 30], ['D', 'proposal', 40]] as const) await env.ok('deal add', { title, stage, amount });
  const saved = await env.ok('view save', { name: 'proposals', command: 'deal list', filter: { stage: 'proposal', sort: 'amount', order: 'desc' }, description: 'deals in proposal, biggest first' });
  assert.match(saved.id, /^view_/);
  assert.equal(saved.replaced, false);
  assert.deepEqual(saved.filter, { stage: 'proposal', sort: 'amount', order: 'desc' });

  const run = await env.ok('view run', { name: 'proposals' });
  assert.equal(run.command, 'deal list');
  assert.deepEqual(run.result.items.map((d: { title: string }) => d.title), ['D', 'B', 'A']);
  const page = await env.ok('view run', { name: 'proposals', limit: 2 });
  assert.deepEqual(page.result.items.map((d: { title: string }) => d.title), ['D', 'B']);
  const next = await env.ok('view run', { name: 'proposals', limit: 2, cursor: page.result.next_cursor });
  assert.deepEqual(next.result.items.map((d: { title: string }) => d.title), ['A']);
  const narrowed = await env.ok('view run', { name: 'proposals', filter: { q: 'B' } });
  assert.deepEqual(narrowed.result.items.map((d: { title: string }) => d.title), ['B']);

  const replaced = await env.ok('view save', { name: 'proposals', command: 'report pipeline' });
  assert.equal(replaced.replaced, true);
  assert.equal(replaced.id, saved.id);
  assert.ok(Array.isArray((await env.ok('view run', { name: 'proposals' })).result.by_stage));
  assert.deepEqual((await env.ok('view list', {})).items.map((v: { name: string }) => v.name), ['proposals']);
  assert.equal((await env.ok('view get', { name: 'proposals' })).command, 'report pipeline');

  await env.ok('view delete', { name: 'proposals' });
  assert.equal(failure(await env.run('view run', { name: 'proposals' })).code, 'not_found');
  assert.equal((await env.ok('audit verify', {})).ok, true);
});

test('only reads that write no file can be views, and their arguments are checked when saved and when run', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const unknown = failure(await env.run('view save', { name: 'x', command: 'deal lst' }));
  assert.equal(unknown.code, 'validation');
  assert.match(unknown.hint, /deal list/);
  for (const command of ['deal add', 'person export', 'csv export', 'audit verify', 'view run', 'person get']) {
    assert.equal(failure(await env.run('view save', { name: 'x', command })).code, 'validation', command);
  }
  const bad = failure(await env.run('view save', { name: 'x', command: 'deal list', filter: { stag: 'proposal' } }));
  assert.equal(bad.code, 'validation');
  assert.equal(failure(await env.run('view save', { name: 'Not A Name', command: 'deal list' })).code, 'validation');
  await env.ok('view save', { name: 'quiet', command: 'deal list', filter: { open: true } });
  assert.equal(failure(await env.run('view run', { name: 'quiet', filter: { nonsense: 1 } })).code, 'validation');
});

test('a view runs with the caller\'s own role and scope: it opens nothing the agent could not run itself', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('deal add', { title: 'Secret' });
  await env.ok('view save', { name: 'deals', command: 'deal list' });
  await env.ok('view save', { name: 'people', command: 'person list' });
  await env.ok('agent register', { name: 'hestia', kind: 'hermes', role: 'writer' });
  await env.ok('agent scope', { name: 'hestia', allow: ['view *', 'person *'], deny: ['deal *'] }, { attestHuman: 'the owner said yes' });
  const refused = failure(await env.run('view run', { name: 'deals' }, { as: 'hestia' }));
  assert.equal(refused.code, 'permission_denied');
  assert.match(refused.message, /deal list/);
  assert.equal((await env.run('view run', { name: 'people' }, { as: 'hestia' })).ok, true);
});

test('saving a view is one write that audit revert undoes', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const first = await env.run('view save', { name: 'won', command: 'report won', filter: { by: 'month' } });
  assert.ok(first.ok);
  const second = await env.run('view save', { name: 'won', command: 'report won', filter: { by: 'quarter' } });
  await env.ok('audit revert', { op: (second as { op: string }).op }, { reason: 'undo' });
  assert.deepEqual((await env.ok('view get', { name: 'won' })).filter, { by: 'month' });
  await env.ok('audit revert', { op: (first as { op: string }).op }, { reason: 'undo' });
  assert.equal(failure(await env.run('view get', { name: 'won' })).code, 'not_found');
});
