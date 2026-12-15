import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

async function cast(env: TestEnv): Promise<{ ada: string; bob: string; cy: string; deal: string }> {
  const ada = (await env.ok('person add', { name: 'Ada', email: 'ada@example.com' })).id;
  const bob = (await env.ok('person add', { name: 'Bob' })).id;
  const cy = (await env.ok('person add', { name: 'Cy' })).id;
  const deal = (await env.ok('deal add', { title: 'Pilot', person_id: ada })).id;
  return { ada, bob, cy, deal };
}

test('several people on one deal with a role; one person is on a deal once; context shows them both ways', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { ada, bob, deal } = await cast(env);
  const champion = await env.ok('stakeholder add', { deal_id: deal, person_id: ada, role: 'champion', note: 'pushes for it' });
  assert.match(champion.id, /^stk_/);
  assert.deepEqual([champion.person_name, champion.deal_title, champion.role], ['Ada', 'Pilot', 'champion']);
  const other = await env.ok('stakeholder add', { deal_id: deal, person_id: bob });
  assert.equal(other.role, 'other');

  const again = failure(await env.run('stakeholder add', { deal_id: deal, person_id: ada, role: 'signer' }));
  assert.equal(again.code, 'conflict');
  assert.match(again.hint, new RegExp(`stakeholder update ${String(champion.id)} --role`));
  assert.equal(failure(await env.run('stakeholder add', { deal_id: deal, person_id: 'per_missing' })).code, 'validation');
  assert.equal(failure(await env.run('stakeholder add', { deal_id: deal, person_id: ada, role: 'boss' })).code, 'validation');
  assert.equal(failure(await env.run('stakeholder update', { id: other.id, person_id: ada })).code, 'conflict');
  assert.equal((await env.ok('stakeholder update', { id: other.id, role: 'signer' })).role, 'signer');

  assert.deepEqual((await env.ok('stakeholder list', { deal_id: deal })).items.map((s: { person_name: string }) => s.person_name).sort(), ['Ada', 'Bob']);
  assert.deepEqual((await env.ok('stakeholder list', { role: 'signer' })).items.map((s: { person_id: string }) => s.person_id), [bob]);

  const dealContext = await env.ok('context', { id: deal });
  assert.deepEqual(dealContext.stakeholders.items.map((s: { person_name: string; role: string }) => `${s.person_name} ${s.role}`).sort(), ['Ada champion', 'Bob signer']);
  const adaContext = await env.ok('context', { id: ada });
  assert.deepEqual(adaContext.stakeholder_of.items.map((s: { deal_title: string; role: string; stage: string }) => [s.deal_title, s.role, s.stage]), [['Pilot', 'champion', 'lead']]);
});

test('relations between people: direction, symmetric kinds, no self-relation, no repeat; context lists them both ways', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { ada, bob, cy } = await cast(env);
  const reports = await env.ok('relation add', { person_id: ada, kind: 'reports_to', other_person_id: bob });
  assert.deepEqual([reports.person_name, reports.other_person_name], ['Ada', 'Bob']);
  await env.ok('relation add', { person_id: bob, kind: 'reports_to', other_person_id: ada, note: 'odd, but a different relation' });
  await env.ok('relation add', { person_id: cy, kind: 'works_with', other_person_id: ada });
  await env.ok('relation add', { person_id: ada, kind: 'introduced_by', other_person_id: cy });

  assert.equal(failure(await env.run('relation add', { person_id: ada, kind: 'reports_to', other_person_id: bob })).code, 'conflict');
  assert.equal(failure(await env.run('relation add', { person_id: ada, kind: 'works_with', other_person_id: cy })).code, 'conflict', 'works_with reads the same both ways');
  assert.equal(failure(await env.run('relation add', { person_id: ada, kind: 'knows', other_person_id: ada })).code, 'validation');
  assert.equal(failure(await env.run('relation add', { person_id: ada, kind: 'friend', other_person_id: bob })).code, 'validation');

  assert.equal((await env.ok('relation list', { involving: cy })).items.length, 2);
  assert.equal((await env.ok('relation list', { person_id: ada })).items.length, 2);
  assert.equal((await env.ok('relation list', { kind: 'works_with' })).items.length, 1);

  const context = await env.ok('context', { id: ada });
  assert.deepEqual(context.relations.items.map((r: { kind: string; direction: string; with_name: string }) => `${r.kind} ${r.direction} ${r.with_name}`).sort(),
    ['introduced_by out Cy', 'reports_to in Bob', 'reports_to out Bob', 'works_with in Cy']);
});

test('a person or deal delete is refused while links point at it; --force removes the links, and revert brings all back', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { ada, bob, deal } = await cast(env);
  const stk = (await env.ok('stakeholder add', { deal_id: deal, person_id: bob, role: 'buyer' })).id;
  const rel = (await env.ok('relation add', { person_id: ada, kind: 'knows', other_person_id: bob })).id;
  assert.equal(failure(await env.run('person delete', { id: bob })).code, 'conflict');
  const forced = await env.run('person delete', { id: bob, force: true }, { reason: 'left the company' });
  assert.ok(forced.ok, JSON.stringify(forced));
  assert.deepEqual([...(forced as { data: { deleted: string[] } }).data.deleted].sort(), [bob, rel, stk].sort());
  assert.equal((await env.ok('stakeholder list', {})).items.length, 0);
  assert.equal((await env.ok('relation list', {})).items.length, 0);
  await env.ok('audit revert', { op: (forced as { op: string }).op }, { reason: 'deleted by mistake' });
  assert.equal((await env.ok('stakeholder get', { id: stk })).role, 'buyer');
  assert.equal((await env.ok('relation get', { id: rel })).kind, 'knows');

  const dealGone = await env.ok('deal delete', { id: deal, force: true }, { reason: 'lost' });
  assert.ok(dealGone.deleted.includes(stk));
});

test('a merge moves the duplicate\'s links to the record kept and drops the ones it would repeat or point at itself', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { ada, bob, cy, deal } = await cast(env);
  const dup = (await env.ok('person add', { name: 'Ada L' })).id;
  const keptOnDeal = (await env.ok('stakeholder add', { deal_id: deal, person_id: ada, role: 'champion' })).id;
  const dupOnDeal = (await env.ok('stakeholder add', { deal_id: deal, person_id: dup, role: 'signer' })).id;
  const deal2 = (await env.ok('deal add', { title: 'Second' })).id;
  const dupOnDeal2 = (await env.ok('stakeholder add', { deal_id: deal2, person_id: dup, role: 'buyer' })).id;
  const each = (await env.ok('relation add', { person_id: ada, kind: 'knows', other_person_id: dup })).id;
  const keptKnows = (await env.ok('relation add', { person_id: ada, kind: 'works_with', other_person_id: bob })).id;
  const dupKnows = (await env.ok('relation add', { person_id: bob, kind: 'works_with', other_person_id: dup })).id;
  const dupReports = (await env.ok('relation add', { person_id: dup, kind: 'reports_to', other_person_id: cy })).id;

  const merged = await env.ok('person merge', { id: ada, from: dup }, { reason: 'same person' });
  assert.deepEqual([...merged.dropped].sort(), [dupOnDeal, each, dupKnows].sort());
  assert.deepEqual((await env.ok('stakeholder list', {})).items.map((s: { id: string }) => s.id).sort(), [keptOnDeal, dupOnDeal2].sort());
  assert.equal((await env.ok('stakeholder get', { id: dupOnDeal2 })).person_id, ada);
  assert.deepEqual((await env.ok('relation list', {})).items.map((r: { id: string }) => r.id).sort(), [keptKnows, dupReports].sort());
  assert.equal((await env.ok('relation get', { id: dupReports })).person_id, ada);
  void deal2;
});
