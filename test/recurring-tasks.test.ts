import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';
import { nextDue } from '../src/commands/tasks.ts';

const failure = (e: Envelope): { code: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string } }).error;
};

test('nextDue: one step after the due time and after now; months keep the day or take the month\'s last', () => {
  assert.equal(nextDue('2026-01-05T09:00:00.000Z', '1w', '2026-01-06T00:00:00.000Z'), '2026-01-12T09:00:00.000Z');
  assert.equal(nextDue('2026-01-05T09:00:00.000Z', '1w', '2026-03-01T00:00:00.000Z'), '2026-03-02T09:00:00.000Z', 'missed weeks are skipped, not added');
  assert.equal(nextDue('2026-01-05T09:00:00.000Z', '3d', '2026-01-04T00:00:00.000Z'), '2026-01-08T09:00:00.000Z', 'done early: one step after the due time');
  assert.equal(nextDue('2026-01-31T09:00:00.000Z', '1m', '2026-01-31T10:00:00.000Z'), '2026-02-28T09:00:00.000Z');
  assert.equal(nextDue('2026-01-31T09:00:00.000Z', '1m', '2026-03-01T00:00:00.000Z'), '2026-03-31T09:00:00.000Z', 'counted from the first due time, so no drift');
  assert.equal(nextDue('2028-01-31T09:00:00.000Z', '1m', '2028-02-01T00:00:00.000Z'), '2028-02-29T09:00:00.000Z');
  assert.equal(nextDue(null, '2w', '2026-01-01T12:00:00.000Z'), '2026-01-15T12:00:00.000Z');
});

test('task done on a repeating task adds the next one, once, with the same links; one revert undoes both', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const person = (await env.ok('person add', { name: 'Ada' })).id;
  env.clock.set('2026-01-06T08:00:00.000Z');
  const task = await env.ok('task add', { title: 'Weekly call with Ada', body: 'agenda', person_id: person, assigned_agent: 'tester', due_at: '2026-01-05T09:00:00Z', repeat: '1w' });
  assert.equal(task.repeat, '1w');
  const done = await env.run('task done', { id: task.id });
  assert.ok(done.ok);
  const data = (done as { data: Record<string, any> }).data;
  assert.equal(data.status, 'done');
  assert.equal(data.next_task_id, data.next.id);
  assert.deepEqual(
    [data.next.title, data.next.body, data.next.person_id, data.next.assigned_agent, data.next.repeat, data.next.status, data.next.due_at],
    ['Weekly call with Ada', 'agenda', person, 'tester', '1w', 'open', '2026-01-12T09:00:00.000Z'],
  );

  // Reopened and done again: no second next task.
  await env.ok('task update', { id: task.id, status: 'open' });
  await env.ok('task update', { id: task.id, status: 'done' });
  assert.equal((await env.ok('task list', { status: 'all', person_id: person })).items.length, 2);

  // The next one, done through task update, rolls on in turn.
  const third = await env.ok('task update', { id: data.next.id, status: 'done' });
  assert.equal(typeof third.next_task_id, 'string');
  assert.equal((await env.ok('task get', { id: third.next_task_id })).due_at, '2026-01-19T09:00:00.000Z');

  const before = await env.ok('task list', { status: 'all' });
  await env.ok('audit revert', { op: (await env.run('task done', { id: (await env.ok('task get', { id: third.next_task_id })).id })).op }, { reason: 'not yet' });
  assert.deepEqual((await env.ok('task list', { status: 'all' })).items.map((x: { id: string }) => x.id), before.items.map((x: { id: string }) => x.id));
});

test('a task without repeat, or with repeat null, adds nothing; repeat is N then d, w or m', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const plain = await env.ok('task add', { title: 'Once' });
  assert.equal((await env.ok('task done', { id: plain.id })).next, undefined);
  const stopped = await env.ok('task add', { title: 'Stopped', repeat: '1d' });
  await env.ok('task update', { id: stopped.id, repeat: null });
  await env.ok('task done', { id: stopped.id });
  assert.equal((await env.ok('task list', { status: 'all' })).items.length, 2);
  for (const repeat of ['0d', '1y', 'd', '1000d', '1 w', 'w1']) assert.equal(failure(await env.run('task add', { title: 'X', repeat })).code, 'validation', repeat);
  const added = await env.ok('task add', { title: 'Born done', repeat: '2d', status: 'done' });
  assert.equal(typeof added.next_task_id, 'string', 'a task added as done rolls on too');
});
