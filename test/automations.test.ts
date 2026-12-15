import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('a deal entering a stage adds the task in the same operation, linked and due as set; one revert undoes both', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'closer', kind: 'x', role: 'writer' });
  const rule = await env.ok('automation add', { name: 'proposal-follow-up', on: 'deal_stage', stage: 'proposal', task_title: 'Follow up on {{deal}} with {{person|the buyer}} at {{company}}', task_due_days: 3, task_agent: 'closer' });
  assert.deepEqual(rule.task, { title: 'Follow up on {{deal}} with {{person|the buyer}} at {{company}}', due_days: 3, agent: 'closer' });
  const company = (await env.ok('company add', { name: 'Engines' })).id;
  const deal = (await env.ok('deal add', { title: 'Pilot', company_id: company })).id;
  assert.equal((await env.ok('task list', { deal_id: deal })).items.length, 0, 'lead is not proposal');

  const moved = await env.run('deal move', { id: deal, stage: 'proposal' });
  assert.ok(moved.ok);
  const tasks = (await env.ok('task list', { deal_id: deal })).items;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, 'Follow up on Pilot with the buyer at Engines');
  assert.equal(tasks[0].company_id, company);
  assert.equal(tasks[0].assigned_agent, 'closer');
  assert.equal(Date.parse(tasks[0].due_at) - Date.parse(env.rt.deps.clock.now()), 3 * 86_400_000);
  assert.match(tasks[0].body, /proposal-follow-up/);
  const log = await env.ok('audit show', { op: (moved as { op: string }).op });
  assert.ok(log.changes.some((c: { tbl: string }) => c.tbl === 'tasks'), 'the task is in the same log entry');

  await env.ok('audit revert', { op: (moved as { op: string }).op }, { reason: 'undo' });
  assert.equal((await env.ok('deal get', { id: deal })).stage, 'lead');
  assert.equal((await env.ok('task list', { deal_id: deal })).items.length, 0);
  // Another change while in proposal does nothing; leaving and entering again adds another.
  await env.ok('deal move', { id: deal, stage: 'proposal' });
  await env.ok('deal update', { id: deal, title: 'Pilot 2' });
  assert.equal((await env.ok('task list', { deal_id: deal })).items.length, 1);
  await env.ok('deal move', { id: deal, stage: 'negotiation' });
  await env.ok('deal move', { id: deal, stage: 'proposal' });
  assert.equal((await env.ok('task list', { deal_id: deal })).items.length, 2);

  // A deal added at that stage enters it too.
  const second = (await env.ok('deal add', { title: 'Direct', stage: 'proposal' })).id;
  assert.equal((await env.ok('task list', { deal_id: second })).items.length, 1);
  assert.equal((await env.ok('audit verify', {})).ok, true);
});

test('deal_added and person_added add tags and tasks; a pipeline narrows a rule; a paused rule does nothing', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('pipeline add', { name: 'hiring', stages: ['sourced', 'offer', 'won', 'lost'] });
  await env.ok('automation add', { name: 'tag-hires', on: 'deal_added', pipeline: 'hiring', add_tag: 'hiring' });
  await env.ok('automation add', { name: 'welcome', on: 'person_added', task_title: 'Say hello to {{person}}', add_tag: 'new' });
  const hire = await env.ok('deal add', { title: 'Engineer', pipeline: 'hiring' });
  assert.deepEqual(hire.tags, ['hiring'], 'what the automation changed on the record is in the answer');
  assert.deepEqual((await env.ok('deal add', { title: 'Sale' })).tags, []);
  const person = await env.ok('person add', { name: 'Ada', tags: ['vip'] });
  assert.deepEqual(person.tags, ['vip', 'new']);
  assert.equal((await env.ok('task list', { person_id: person.id })).items[0].title, 'Say hello to Ada');
  await env.ok('person update', { id: person.id, title: 'CTO' });
  assert.equal((await env.ok('task list', { person_id: person.id })).items.length, 1, 'only adding sets it off');

  await env.ok('automation update', { name: 'welcome', enabled: false });
  const quiet = await env.ok('person add', { name: 'Bob' });
  assert.deepEqual(quiet.tags, []);
  // A batch runs them per entry, in its one operation.
  await env.ok('automation update', { name: 'welcome', enabled: true });
  await env.ok('batch', { commands: [{ command: 'person add', args: { name: 'Cy' } }, { command: 'person add', args: { name: 'Di' } }] });
  assert.equal((await env.ok('task list', { q: 'Say hello' })).items.length, 3);
});

test('a rule is checked whole when saved; automations are an admin\'s', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const bad = async (args: Record<string, unknown>, code = 'validation'): Promise<void> => {
    assert.equal(failure(await env.run('automation add', { name: 'x', ...args })).code, code, JSON.stringify(args));
  };
  await bad({ on: 'deal_stage', task_title: 'x' });
  await bad({ on: 'deal_stage', stage: 'nope', task_title: 'x' });
  await bad({ on: 'person_added', stage: 'lead', task_title: 'x' });
  await bad({ on: 'person_added', pipeline: 'default', task_title: 'x' });
  await bad({ on: 'deal_added' });
  await bad({ on: 'deal_added', add_tag: 'x', task_due_days: 2 });
  await bad({ on: 'deal_added', task_title: 'Call {{nobody}}' });
  await bad({ on: 'person_added', task_title: 'Call about {{deal}}' });
  await bad({ on: 'deal_added', task_title: 'x', task_agent: 'ghost' });
  await bad({ on: 'deal_added', pipeline: 'nope', add_tag: 'x' }, 'not_found');
  await env.ok('automation add', { name: 'x', on: 'deal_added', add_tag: 'fresh' });
  await bad({ on: 'deal_added', add_tag: 'y' }, 'conflict');
  assert.equal(failure(await env.run('automation update', { name: 'x', add_tag: null })).code, 'validation');
  await env.ok('automation update', { name: 'x', rename: 'fresh-deals', on: 'deal_stage', stage: 'won', add_tag: 'closed' });
  assert.equal((await env.ok('automation get', { name: 'fresh-deals' })).stage, 'won');
  assert.deepEqual((await env.ok('automation list', {})).items.map((a: { name: string }) => a.name), ['fresh-deals']);

  await env.ok('agent register', { name: 'wrt', kind: 'x', role: 'writer' });
  assert.equal(failure(await env.run('automation add', { name: 'y', on: 'deal_added', add_tag: 'x' }, { as: 'wrt' })).code, 'permission_denied');
  assert.equal((await env.run('automation list', {}, { as: 'wrt' })).ok, true);
  await env.ok('automation delete', { name: 'fresh-deals' });
  assert.equal(failure(await env.run('automation get', { name: 'fresh-deals' })).code, 'not_found');
});
