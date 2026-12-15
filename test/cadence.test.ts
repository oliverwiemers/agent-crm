import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/core/db.ts';
import { initial } from '../src/core/schema/001_initial.ts';
import { dayIndex, utcPoint } from '../src/core/clock.ts';
import { makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

// Three tiers come from setup: key/3, weekly/7, monthly/30. Every time below is set on the fake clock, so occurred_at and created_at agree.
async function fixture(env: TestEnv) {
  const at = (iso: string) => env.clock.set(iso);
  at('2026-01-01T09:00:00.000Z');
  const ada = await env.ok('person add', { name: 'Ada', email: 'ada@example.com', tier: 'key' });
  const ben = await env.ok('person add', { name: 'Ben', email: 'ben@example.com', tier: 'weekly' });
  const cy = await env.ok('person add', { name: 'Cy', tier: 'monthly' });
  const dee = await env.ok('person add', { name: 'Dee', tier: 'weekly' });
  at('2026-01-06T15:00:00.000Z');
  const meeting = await env.ok('activity add', { kind: 'meeting', body: 'Roadmap review', person_id: ben.id });
  at('2026-01-10T10:00:00.000Z');
  const call = await env.ok('activity add', { kind: 'call', body: 'Intro call', person_id: ada.id });
  at('2026-01-12T09:00:00.000Z');
  const task = await env.ok('task add', { title: 'Send Ben the quote', person_id: ben.id, due_at: '2026-01-15T09:00:00Z' });
  at('2026-01-20T08:00:00.000Z');
  const note = await env.ok('activity add', { kind: 'note', body: 'Back from leave on the 25th', person_id: ben.id });
  return { ada, ben, cy, dee, meeting, call, task, note };
}
const names = (r: { due: { person: { name: string }; overdue_days: number }[] }) => r.due.map((d) => `${d.person.name}:${d.overdue_days}`);

async function setup(t: { after(fn: () => void): void }) {
  const env = makeEnv();
  t.after(env.dispose);
  return { env, f: await fixture(env) };
}
const fails = async (env: TestEnv, command: string, args: Record<string, unknown>) => {
  const e = await env.run(command, args);
  assert.equal(e.ok, false, `${command} ${JSON.stringify(args)} should fail`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('due order: most overdue, then the shorter cadence', async (t) => {
  const { env } = await setup(t);
  const r = await env.ok('cadence due', { as_of: '2026-01-21' });
  assert.equal(r.as_of, '2026-01-21T23:59:59.000Z');
  assert.deepEqual(names(r), ['Dee:13', 'Ada:8', 'Ben:8']);
  assert.equal(r.total, 3);
  assert.equal(r.truncated, false);
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-01-31' })), ['Dee:23', 'Ada:18', 'Ben:18', 'Cy:0']);
});

test('the item carries the person, the tier, the clock, the last activity and the open tasks', async (t) => {
  const { env, f } = await setup(t);
  const r = await env.ok('cadence due', { as_of: '2026-01-21' });
  const ben = r.due.find((d: any) => d.person.name === 'Ben');
  assert.deepEqual(ben.person, { id: f.ben.id, name: 'Ben', email: 'ben@example.com', company_id: null, external: false });
  assert.equal(ben.tier.name, 'weekly');
  assert.equal(ben.tier.cadence_days, 7);
  assert.equal(ben.last_interaction_at, '2026-01-06T15:00:00.000Z');
  assert.equal(ben.due_at, '2026-01-13T00:00:00.000Z');
  assert.deepEqual(ben.last_activity, { id: f.note.id, kind: 'note', occurred_at: '2026-01-20T08:00:00.000Z', body: 'Back from leave on the 25th', body_truncated: false, external: false });
  assert.deepEqual(ben.open_tasks, { items: [{ id: f.task.id, title: 'Send Ben the quote', due_at: '2026-01-15T09:00:00.000Z', external: false }], total: 1, truncated: false });
  const dee = r.due.find((d: any) => d.person.name === 'Dee');
  assert.equal(dee.last_interaction_at, null);
  assert.equal(dee.last_activity, null);
  assert.equal(dee.due_at, '2026-01-08T00:00:00.000Z');
  assert.deepEqual(dee.open_tasks, { items: [], total: 0, truncated: false });
});

test('a note does not move the clock', async (t) => {
  const { env } = await setup(t);
  assert.ok(names(await env.ok('cadence due', { as_of: '2026-01-21' })).includes('Ben:8'));
});

test('a later email activity moves the clock', async (t) => {
  const { env, f } = await setup(t);
  env.clock.set('2026-01-20T12:00:00.000Z');
  await env.ok('activity add', { kind: 'email', body: 'Sent the deck', person_id: f.dee.id });
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-01-21' })), ['Ada:8', 'Ben:8']);
});

test('a past as-of ignores later activities', async (t) => {
  const { env, f } = await setup(t);
  env.clock.set('2026-01-20T12:00:00.000Z');
  await env.ok('activity add', { kind: 'email', body: 'Sent the deck', person_id: f.dee.id });
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-01-19' })), ['Dee:11', 'Ada:6', 'Ben:6']);
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-01-09' })), ['Ada:5', 'Dee:1']);
});

test('brief.cadence is cadence due for now', async (t) => {
  const { env } = await setup(t);
  env.clock.set('2026-01-21T12:00:00.000Z');
  const due = await env.ok('cadence due');
  assert.equal(due.as_of, '2026-01-21T12:00:00.000Z');
  assert.ok(due.total > 0);
  assert.deepEqual((await env.ok('brief')).cadence, { items: due.due, total: due.total, truncated: due.truncated });
});

test('--tier filters, an unknown tier is not_found, --limit cuts and says so', async (t) => {
  const { env } = await setup(t);
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-01-21', tier: 'weekly' })), ['Dee:13', 'Ben:8']);
  const e = await fails(env, 'cadence due', { tier: 'nope' });
  assert.equal(e.code, 'not_found');
  assert.match(e.hint, /tier list/);
  const one = await env.ok('cadence due', { as_of: '2026-01-21', limit: 1 });
  assert.deepEqual(names(one), ['Dee:13']);
  assert.equal(one.total, 3);
  assert.equal(one.truncated, true);
  assert.equal((await fails(env, 'cadence due', { limit: 0 })).code, 'validation');
  assert.equal((await fails(env, 'cadence due', { limit: 501 })).code, 'validation');
});

test('a person with no tier is never listed', async (t) => {
  const { env, f } = await setup(t);
  await env.ok('person add', { name: 'Eve' });
  await env.ok('person update', { id: f.cy.id, tier: null });
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-03-01' })), ['Dee:52', 'Ada:47', 'Ben:47']);
});

test('a tie on overdue days and cadence orders by person id', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const made = [];
  for (const name of ['P1', 'P2', 'P3', 'P4', 'P5']) made.push(await env.ok('person add', { name, tier: 'weekly' }));
  const r = await env.ok('cadence due', { as_of: '2026-02-01' });
  assert.deepEqual(r.due.map((d: any) => d.person.id), made.map((p) => p.id).sort());
});

test('an explicit occurred_at moves the clock to that time; one after as_of is ignored', async (t) => {
  const { env, f } = await setup(t);
  env.clock.set('2026-01-20T12:00:00.000Z');
  await env.ok('activity add', { kind: 'call', body: 'Logged late', person_id: f.dee.id, occurred_at: '2026-01-18T10:00:00Z' });
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-01-21' })), ['Ada:8', 'Ben:8']);
  assert.equal((await env.ok('cadence due', { as_of: '2026-01-26' })).due.find((d: any) => d.person.name === 'Dee').due_at, '2026-01-25T00:00:00.000Z');
  await env.ok('activity add', { kind: 'call', body: 'Planned', person_id: f.ada.id, occurred_at: '2026-01-25T10:00:00Z' });
  const r = await env.ok('cadence due', { as_of: '2026-01-21' });
  assert.deepEqual(names(r), ['Ada:8', 'Ben:8']);
  assert.equal(r.due[0].last_interaction_at, '2026-01-10T10:00:00.000Z');
});

test('the last activity body is cut at 500 characters, on a code point boundary', async (t) => {
  const { env, f } = await setup(t);
  await env.ok('activity add', { kind: 'note', body: 'x'.repeat(600), person_id: f.cy.id, occurred_at: '2026-01-02T00:00:00Z' });
  let cy = (await env.ok('cadence due', { as_of: '2026-03-01' })).due.find((d: any) => d.person.name === 'Cy');
  assert.equal(cy.last_activity.body, 'x'.repeat(500));
  assert.equal(cy.last_activity.body_truncated, true);
  await env.ok('activity add', { kind: 'note', body: `a${'😀'.repeat(299)}`, person_id: f.cy.id, occurred_at: '2026-01-03T00:00:00Z' });
  cy = (await env.ok('cadence due', { as_of: '2026-03-01' })).due.find((d: any) => d.person.name === 'Cy');
  assert.equal(cy.last_activity.body_truncated, true);
  assert.ok(cy.last_activity.body.isWellFormed());
  assert.equal(cy.last_activity.body, `a${'😀'.repeat(249)}`);
  await env.ok('activity add', { kind: 'note', body: 'y'.repeat(500), person_id: f.cy.id, occurred_at: '2026-01-04T00:00:00Z' });
  cy = (await env.ok('cadence due', { as_of: '2026-03-01' })).due.find((d: any) => d.person.name === 'Cy');
  assert.equal(cy.last_activity.body_truncated, false);
});

test('open tasks: at most 10 listed, in due order, with the total', async (t) => {
  const { env, f } = await setup(t);
  for (let i = 0; i < 12; i++) await env.ok('task add', { title: `T${i}`, person_id: f.dee.id, ...(i === 0 ? {} : { due_at: `2026-02-${String(20 - i).padStart(2, '0')}T09:00:00Z` }) });
  const done = await env.ok('task add', { title: 'finished', person_id: f.dee.id });
  await env.ok('task update', { id: done.id, status: 'done' });
  const dee = (await env.ok('cadence due', { as_of: '2026-03-01' })).due.find((d: any) => d.person.name === 'Dee');
  assert.equal(dee.open_tasks.items.length, 10);
  assert.equal(dee.open_tasks.total, 12);
  assert.equal(dee.open_tasks.truncated, true);
  assert.deepEqual(dee.open_tasks.items.slice(0, 2).map((x: any) => x.title), ['T11', 'T10']);
  assert.equal(dee.open_tasks.items.some((x: any) => x.title === 'T0'), false, 'the task with no due date is last');
});

test('email record for a person moves that person\'s clock', async (t) => {
  const { env } = await setup(t);
  env.clock.set('2026-01-20T12:00:00.000Z');
  await env.ok('email record', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi', sent_at: '2026-01-20T11:00:00Z' });
  assert.deepEqual(names(await env.ok('cadence due', { as_of: '2026-01-21' })), ['Dee:13', 'Ben:8']);
});

test('as-of forms: a date that does not exist or is not in the stated form is a validation error', async (t) => {
  const { env } = await setup(t);
  for (const bad of ['2026-02-30', '2026-03-01T09:00:00+01:00', '2026-03-01t09:00:00z', '2026-03-01T09:00:00.0Z', '2026-3-1', '2026-03-01T24:00:00Z', '2026-03-01T09:60:00Z', 'yesterday', '', ' 2026-03-01', '2026-03-01 ']) {
    const e = await fails(env, 'cadence due', { as_of: bad });
    assert.equal(e.code, 'validation', JSON.stringify(bad));
  }
  assert.match((await fails(env, 'cadence due', { as_of: '2026-02-30' })).hint, FORMS_HINT);
  assert.equal((await env.ok('cadence due', { as_of: '2026-03-01T09:00:00Z' })).as_of, '2026-03-01T09:00:00.000Z');
  assert.equal((await env.ok('cadence due', { as_of: '2024-02-29' })).as_of, '2024-02-29T23:59:59.000Z');
});

const FORMS_HINT = /such as 2026-03-01, a time such as 2026-03-01T09:00:00Z, or a time with milliseconds such as 2026-03-01T09:00:00\.000Z/;

test('as-of takes a time copied from an answer (milliseconds, as acrm prints them) and gives what the second form gives', async (t) => {
  const { env, f } = await setup(t);
  assert.equal(f.note.occurred_at, '2026-01-20T08:00:00.000Z');
  const copied = await env.ok('cadence due', { as_of: f.note.occurred_at });
  assert.equal(copied.as_of, '2026-01-20T08:00:00.000Z');
  assert.deepEqual(copied, await env.ok('cadence due', { as_of: '2026-01-20T08:00:00Z' }));
  assert.equal((await env.ok('cadence due', { as_of: '2026-01-20T08:00:00.500Z' })).as_of, '2026-01-20T08:00:00.500Z');
  assert.equal((await env.ok('cadence due', { as_of: '2026-01-20' })).as_of, '2026-01-20T23:59:59.000Z', 'a date still means the end of that day');
  for (const bad of ['2026-12-11T00:00:00.00Z', '2026-03-01T09:00:00+01:00', '2026-03-01T09:00:00.000+01:00', '2026-03-01T09:00:00.0000Z']) {
    const e = await fails(env, 'cadence due', { as_of: bad });
    assert.equal(e.code, 'validation', bad);
    assert.match(e.hint, FORMS_HINT, bad);
  }
  assert.equal('2026-03-01T09:00:00.0000Z'.length, 25);
  const help = JSON.stringify(await env.ok('help', { command: 'cadence due' }));
  assert.match(help, /2026-03-01T09:00:00\.000Z/);
});

test('utcPoint and dayIndex', () => {
  assert.equal(utcPoint('2026-03-01', 'start'), '2026-03-01T00:00:00.000Z');
  assert.equal(utcPoint('2026-03-01', 'end'), '2026-03-01T23:59:59.000Z');
  assert.equal(utcPoint('2026-03-01T09:00:00Z', 'end'), '2026-03-01T09:00:00.000Z');
  assert.equal(utcPoint('2026-02-29', 'start'), null);
  assert.equal(utcPoint('0000-01-01', 'start'), '0000-01-01T00:00:00.000Z');
  assert.equal(dayIndex('1970-01-02T00:00:00.000Z'), 1);
  assert.equal(dayIndex('2026-01-01T23:59:59.999Z'), dayIndex('2026-01-01T00:00:00.000Z'));
});

test('cadence due on a database migrated from version 1 (people and activities, no tiers) is empty', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const v1 = openDb(env.rt, { create: true, migrations: [initial] });
  withOp(env.rt, v1, () => {
    v1.raw.prepare('INSERT INTO people(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('per_old', 'Old Contact', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    v1.raw.prepare('INSERT INTO activities(id,kind,body,occurred_at,person_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run('act_old', 'call', 'Old call', '2025-01-02T00:00:00.000Z', 'per_old', '2025-01-02T00:00:00.000Z', '2025-01-02T00:00:00.000Z');
  }, { command: 'person add', args: { name: 'Old Contact' } });
  v1.close();
  await env.ok('setup', { agent_name: 'tester', harness: 'generic', no_link: true });
  const r = await env.ok('cadence due');
  assert.deepEqual({ due: r.due, total: r.total, truncated: r.truncated }, { due: [], total: 0, truncated: false });
  assert.deepEqual((await env.ok('brief')).cadence, { items: [], total: 0, truncated: false });
});
