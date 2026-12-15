import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};
const HIRING = { name: 'hiring', stages: ['sourced', 'interview', 'offer', 'won', 'lost'], win_probability: { offer: 0.5 } };

test('a pipeline has its own stages; a deal on it starts at its first stage and takes only its stages', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const added = await env.ok('pipeline add', HIRING);
  assert.match(added.id, /^pip_/);
  assert.deepEqual(added.deals, { open: 0, total: 0 });

  const deal = await env.ok('deal add', { title: 'Engineer', pipeline: 'hiring' });
  assert.deepEqual([deal.pipeline, deal.stage], ['hiring', 'sourced']);
  const plain = await env.ok('deal add', { title: 'Pilot' });
  assert.deepEqual([plain.pipeline, plain.stage], ['default', 'lead']);

  const wrong = failure(await env.run('deal move', { id: deal.id, stage: 'proposal' }));
  assert.equal(wrong.code, 'validation');
  assert.match(wrong.message, /hiring pipeline/);
  assert.match(wrong.hint, /pipeline update hiring/);
  await env.ok('deal move', { id: deal.id, stage: 'offer' });
  assert.equal(failure(await env.run('deal add', { title: 'X', pipeline: 'nope' })).code, 'not_found');

  // Moving a deal to another pipeline needs a stage that pipeline has.
  assert.equal(failure(await env.run('deal update', { id: plain.id, pipeline: 'hiring' })).code, 'validation');
  const moved = await env.ok('deal update', { id: plain.id, pipeline: 'hiring', stage: 'interview' });
  assert.deepEqual([moved.pipeline, moved.stage], ['hiring', 'interview']);
  const back = await env.ok('deal update', { id: plain.id, pipeline: 'default', stage: 'lead' });
  assert.equal(back.pipeline, 'default');
  await env.ok('deal update', { id: deal.id, stage: 'won' });
  assert.ok((await env.ok('deal get', { id: deal.id })).closed_at);

  assert.deepEqual((await env.ok('deal list', { pipeline: 'hiring' })).items.map((d: { title: string }) => d.title), ['Engineer']);
  assert.deepEqual((await env.ok('deal list', { pipeline: 'default' })).items.map((d: { title: string }) => d.title), ['Pilot']);
  const list = await env.ok('pipeline list', {});
  assert.deepEqual(list.items.map((p: { name: string }) => p.name), ['default', 'hiring']);
  assert.deepEqual(list.items[1].deals, { open: 0, total: 1 });
  assert.equal((await env.ok('pipeline get', { name: 'default' })).default, true);
});

test('report pipeline reports one pipeline with its own probabilities; the brief groups by pipeline', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('pipeline add', HIRING);
  await env.ok('deal add', { title: 'A', pipeline: 'hiring', stage: 'offer', amount: 100 });
  await env.ok('deal add', { title: 'B', stage: 'proposal', amount: 40 });
  const hiring = await env.ok('report pipeline', { pipeline: 'hiring' });
  assert.equal(hiring.pipeline, 'hiring');
  assert.deepEqual(hiring.by_stage.map((s: { stage: string; weighted: number | null }) => [s.stage, s.weighted]), [['offer', 50]]);
  const main = await env.ok('report pipeline', {});
  assert.equal(main.pipeline, 'default');
  assert.deepEqual(main.by_stage.map((s: { stage: string }) => s.stage), ['proposal']);
  const brief = await env.ok('brief', {});
  assert.deepEqual(brief.deals.by_stage.map((s: { pipeline: string; stage: string }) => `${s.pipeline}/${s.stage}`), ['default/proposal', 'hiring/offer']);
});

test('pipeline update and delete keep every deal on a stage it can hold; names are checked', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('pipeline add', HIRING);
  const deal = await env.ok('deal add', { title: 'Engineer', pipeline: 'hiring', stage: 'interview' });
  const stranded = failure(await env.run('pipeline update', { name: 'hiring', stages: ['sourced', 'offer', 'won', 'lost'] }));
  assert.equal(stranded.code, 'conflict');
  assert.match(stranded.message, /interview \(1\)/);
  await env.ok('pipeline update', { name: 'hiring', stages: ['sourced', 'interview', 'screen', 'offer', 'won', 'lost'], rename: 'recruiting' });
  assert.equal((await env.ok('deal get', { id: deal.id })).pipeline, 'recruiting');
  assert.equal(failure(await env.run('pipeline update', { name: 'recruiting', win_probability: { sourced: 2 } })).code, 'validation');
  assert.equal(failure(await env.run('pipeline update', { name: 'recruiting', win_probability: { proposal: 0.5 } })).code, 'validation');
  assert.equal(failure(await env.run('pipeline add', { name: 'x', stages: ['a', 'b', 'won'] })).code, 'validation');
  assert.equal(failure(await env.run('pipeline add', { name: 'x', stages: ['a', 'a', 'won', 'lost'] })).code, 'validation');
  assert.equal(failure(await env.run('pipeline add', { name: 'default', stages: ['a', 'won', 'lost'] })).code, 'validation');
  assert.equal(failure(await env.run('pipeline add', { name: 'recruiting', stages: ['a', 'won', 'lost'] })).code, 'conflict');
  assert.equal(failure(await env.run('pipeline update', { name: 'default', stages: ['a', 'won', 'lost'] })).code, 'validation');

  assert.equal(failure(await env.run('pipeline delete', { name: 'recruiting' })).code, 'conflict');
  await env.ok('deal update', { id: deal.id, pipeline: null, stage: 'lead' });
  await env.ok('pipeline delete', { name: 'recruiting' });
  assert.deepEqual((await env.ok('pipeline list', {})).items.map((p: { name: string }) => p.name), ['default']);
  assert.equal((await env.ok('audit verify', {})).ok, true);
});

test('pipelines are an admin\'s to change', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wrt', kind: 'x', role: 'writer' });
  assert.equal(failure(await env.run('pipeline add', HIRING, { as: 'wrt' })).code, 'permission_denied');
  await env.ok('pipeline add', HIRING);
  assert.equal((await env.run('deal add', { title: 'E', pipeline: 'hiring' }, { as: 'wrt' })).ok, true);
});
