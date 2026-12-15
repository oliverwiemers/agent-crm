import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const ATTEST = { attestHuman: 'the owner said yes' };
const HOUR = 3_600_000;
const failure = (e: Envelope): { code: string; message: string; hint: string; details?: Record<string, unknown> } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string; details?: Record<string, unknown> } }).error;
};
const count = (env: TestEnv, table: string): number => {
  const db = env.openRaw();
  try { return (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); }
};
const lastSummary = (env: TestEnv): Record<string, unknown> => {
  const db = env.openRaw();
  try { return JSON.parse((db.raw.prepare('SELECT result_summary FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { result_summary: string }).result_summary); } finally { db.close(); }
};

async function withWriter(env: TestEnv): Promise<void> {
  await env.ok('agent register', { name: 'hestia', kind: 'hermes', role: 'writer' });
}
const people = async (env: TestEnv, n: number, as = 'hestia'): Promise<string[]> => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await env.ok('person add', { name: `P${i}` }, { as })).id);
  return ids;
};

test('I25: a write that would take an agent over its delete limit is refused whole and logged; an hour later it runs', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withWriter(env);
  await env.ok('agent limit', { name: 'hestia', deletes_per_hour: 2 }, ATTEST);
  const ids = await people(env, 3);
  await env.ok('person delete', { id: ids[0] }, { as: 'hestia' });
  await env.ok('person delete', { id: ids[1] }, { as: 'hestia' });
  const err = failure(await env.run('person delete', { id: ids[2] }, { as: 'hestia' }));
  assert.equal(err.code, 'policy_blocked');
  assert.deepEqual(err.details, { reason: 'delete_limit', limit: 2, source: 'agent', in_last_hour: 3, this_command: 1 });
  assert.match(err.hint, /nothing was changed/);
  assert.match(err.hint, /acrm agent limit hestia --deletes-per-hour <number> .*--attest-human/);
  assert.equal(count(env, 'people'), 1, 'the refused delete changed nothing');
  assert.deepEqual(lastSummary(env), { reason: 'delete_limit', limit: 2, in_last_hour: 3 });
  // Other agents are not counted against hestia, and hestia's adds are not deletes.
  await env.ok('person delete', { id: ids[2] });
  await people(env, 1);
  env.clock.advance(HOUR + 1000);
  const [late] = await people(env, 1);
  await env.ok('person delete', { id: late }, { as: 'hestia' });
});

test('one command that alone goes over the limit is refused whole: a forced delete with its orphaned activities, a batch', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withWriter(env);
  const company = (await env.ok('company add', { name: 'Engines' })).id;
  for (let i = 0; i < 3; i++) await env.ok('activity add', { company_id: company, body: `note ${i}` });
  await env.ok('agent limit', { name: 'hestia', deletes_per_hour: 3 }, ATTEST);
  const err = failure(await env.run('company delete', { id: company, force: true }, { as: 'hestia' }));
  assert.deepEqual([err.code, err.details?.this_command], ['policy_blocked', 4]);
  assert.deepEqual([count(env, 'companies'), count(env, 'activities')], [1, 3]);

  await env.ok('agent limit', { name: 'hestia', changes_per_hour: 3 }, ATTEST);
  const viewed = await env.ok('agent show', { name: 'hestia' });
  assert.deepEqual(viewed.limits, { changes_per_hour: 3, deletes_per_hour: 3 }, 'agent limit changes only the limits given');
  await people(env, 2);
  const batch = failure(await env.run('batch', { commands: [{ command: 'person add', args: { name: 'A' } }, { command: 'person add', args: { name: 'B' } }] }, { as: 'hestia' }));
  assert.deepEqual([batch.code, batch.details?.reason, batch.details?.in_last_hour], ['policy_blocked', 'change_limit', 4]);
  assert.equal(count(env, 'people'), 2);
  await env.ok('person add', { name: 'C' }, { as: 'hestia' });
});

test('the policy limits apply to every agent without its own; null lifts a cap; the hint names the policy', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withWriter(env);
  assert.deepEqual((await env.ok('policy get', { key: 'agents.changes_per_hour' })).value, 2000);
  assert.deepEqual((await env.ok('policy get', { key: 'agents.deletes_per_hour' })).value, 100);
  await env.ok('policy set', { key: 'agents.deletes_per_hour', value: 1 }, { reason: 'tight', ...ATTEST });
  const ids = await people(env, 2);
  await env.ok('person delete', { id: ids[0] }, { as: 'hestia' });
  const err = failure(await env.run('person delete', { id: ids[1] }, { as: 'hestia' }));
  assert.equal(err.details?.source, 'policy');
  assert.match(err.hint, /acrm policy set agents\.deletes_per_hour <number> .*--attest-human/);
  await env.ok('agent limit', { name: 'hestia', deletes_per_hour: null }, ATTEST);
  await env.ok('person delete', { id: ids[1] }, { as: 'hestia' });
  await env.ok('agent limit', { name: 'hestia', clear: true }, ATTEST);
  assert.equal((await env.ok('agent show', { name: 'hestia' })).limits, null);
  await env.ok('policy set', { key: 'agents.deletes_per_hour', value: null }, { reason: 'open', ...ATTEST });
  for (const id of await people(env, 3)) await env.ok('person delete', { id }, { as: 'hestia' });
});

test('a command that needs the person\'s words is never refused by a limit, so an admin cannot lock itself out', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent limit', { name: 'tester', changes_per_hour: 0 }, ATTEST);
  assert.equal(failure(await env.run('person add', { name: 'Ada' })).details?.reason, 'change_limit');
  await env.ok('policy set', { key: 'email.daily_cap', value: 3 }, { reason: 'x', ...ATTEST });
  await env.ok('agent limit', { name: 'tester', clear: true }, ATTEST);
  await env.ok('person add', { name: 'Ada' });
});

test('agent whoami shows the limits in effect and what the last hour used', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withWriter(env);
  await env.ok('agent limit', { name: 'hestia', deletes_per_hour: 5 }, ATTEST);
  const [id] = await people(env, 2);
  await env.ok('person delete', { id }, { as: 'hestia' });
  const me = await env.ok('agent whoami', {}, { as: 'hestia' });
  assert.deepEqual(me.limits, { deletes_per_hour: 5 });
  assert.deepEqual(me.limits_in_effect, {
    changes_per_hour: { limit: 2000, source: 'policy', used_in_last_hour: 3 },
    deletes_per_hour: { limit: 5, source: 'agent', used_in_last_hour: 1 },
  });
});

test('agent limit: the system agent cannot be limited, --clear stands alone, something must change; a damaged stored value fails closed', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withWriter(env);
  assert.equal(failure(await env.run('agent limit', { name: 'system', changes_per_hour: 1 }, ATTEST)).code, 'permission_denied');
  assert.equal(failure(await env.run('agent limit', { name: 'hestia', clear: true, changes_per_hour: 1 }, ATTEST)).code, 'validation');
  assert.equal(failure(await env.run('agent limit', { name: 'hestia' }, ATTEST)).code, 'validation');
  assert.equal(failure(await env.run('agent limit', { name: 'hestia', changes_per_hour: -1 }, ATTEST)).code, 'validation');
  assert.equal(failure(await env.run('agent limit', { name: 'hestia', changes_per_hour: 5 })).code, 'attestation_required');
  assert.equal(failure(await env.run('agent limit', { name: 'tester', changes_per_hour: 5 }, { as: 'hestia', ...ATTEST })).code, 'permission_denied');

  const db = env.openRaw();
  try { withOp(env.rt, db, () => db.raw.prepare("UPDATE agents SET limits = 'not json' WHERE name = 'hestia'").run()); } finally { db.close(); }
  assert.equal(failure(await env.run('person add', { name: 'Ada' }, { as: 'hestia' })).details?.reason, 'change_limit');
  assert.deepEqual((await env.ok('agent show', { name: 'hestia' })).limits, { changes_per_hour: 0, deletes_per_hour: 0 });
});

test('cli: agent limit takes numbers and null', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withWriter(env);
  const out = await env.cli(['agent', 'limit', 'hestia', '--changes-per-hour', 'null', '--deletes-per-hour', '7', '--as', 'tester', '--attest-human', 'yes']);
  assert.equal(out.code, 0, out.stdout);
  assert.deepEqual(JSON.parse(out.stdout).data.limits, { changes_per_hour: null, deletes_per_hour: 7 });
});
