import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('a company takes a parent; a loop is refused at any depth; null clears it; list filters by parent', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const group = (await env.ok('company add', { name: 'Group' })).id;
  const europe = (await env.ok('company add', { name: 'Europe', parent_id: group })).id;
  const berlin = (await env.ok('company add', { name: 'Berlin', parent_id: europe })).id;
  assert.equal((await env.ok('company get', { id: berlin })).parent_id, europe);
  assert.deepEqual((await env.ok('company list', { parent_id: group })).items.map((c: { id: string }) => c.id), [europe]);

  assert.equal(failure(await env.run('company update', { id: group, parent_id: group })).code, 'validation');
  const loop = failure(await env.run('company update', { id: group, parent_id: berlin }));
  assert.equal(loop.code, 'validation');
  assert.match(loop.message, /subsidiary/);
  assert.equal(failure(await env.run('company add', { name: 'X', parent_id: 'com_missing' })).code, 'validation');

  await env.ok('company update', { id: berlin, parent_id: null });
  assert.equal((await env.ok('company get', { id: berlin })).parent_id, null);
  await env.ok('company update', { id: group, parent_id: berlin });
  assert.equal((await env.ok('company get', { id: group })).parent_id, berlin);
});

test('company tree shows the path up, the subsidiaries at every depth, and rolls people, deals and activity up per currency', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const group = (await env.ok('company add', { name: 'Group' })).id;
  const europe = (await env.ok('company add', { name: 'Europe', parent_id: group })).id;
  const asia = (await env.ok('company add', { name: 'Asia', parent_id: group })).id;
  const berlin = (await env.ok('company add', { name: 'Berlin', parent_id: europe })).id;
  await env.ok('person add', { name: 'Ada', company_id: group });
  await env.ok('person add', { name: 'Bo', company_id: berlin });
  await env.ok('person add', { name: 'Cy', company_id: berlin });
  await env.ok('deal add', { title: 'A', company_id: berlin, amount: 100, currency: 'EUR' });
  await env.ok('deal add', { title: 'B', company_id: europe, amount: 0.1, currency: 'EUR' });
  await env.ok('deal add', { title: 'C', company_id: asia, amount: 50, currency: 'USD' });
  await env.ok('deal add', { title: 'D', company_id: asia, amount: 70, currency: 'USD', stage: 'won' });
  await env.ok('deal add', { title: 'E', company_id: group, amount: 999, currency: 'EUR', stage: 'lost' });
  await env.ok('activity add', { company_id: berlin, kind: 'call', body: 'kickoff', occurred_at: '2026-02-01T10:00:00.000Z' });

  const tree = await env.ok('company tree', { id: europe });
  assert.deepEqual(tree.path.map((c: { name: string }) => c.name), ['Group']);
  assert.equal(tree.tree.name, 'Europe');
  assert.deepEqual(tree.tree.subsidiaries.map((c: { name: string }) => c.name), ['Berlin']);
  assert.equal(tree.tree.subsidiaries[0].people, 2);
  assert.equal(tree.tree.subsidiaries[0].last_activity_at, '2026-02-01T10:00:00.000Z');
  assert.deepEqual(tree.totals, { companies: 2, people: 2, open: [{ currency: 'EUR', count: 2, amount: 100.1 }], won: [], last_activity_at: '2026-02-01T10:00:00.000Z' });

  const top = await env.ok('company tree', { id: group });
  assert.deepEqual(top.path, []);
  assert.deepEqual(top.tree.subsidiaries.map((c: { name: string }) => c.name), ['Asia', 'Europe']);
  assert.deepEqual(top.totals.open, [{ currency: 'EUR', count: 2, amount: 100.1 }, { currency: 'USD', count: 1, amount: 50 }]);
  assert.deepEqual(top.totals.won, [{ currency: 'USD', count: 1, amount: 70 }]);
  assert.equal(top.totals.people, 3);
  assert.equal(top.totals.companies, 4);
  assert.equal(top.truncated, false);

  const context = await env.ok('context', { id: europe });
  assert.equal(context.parent.id, group);
  assert.deepEqual(context.subsidiaries.items.map((c: { id: string }) => c.id), [berlin]);
  assert.equal((await env.ok('context', { id: group })).parent, null);
});

test('deleting a parent needs --force, which leaves its subsidiaries without one', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const group = (await env.ok('company add', { name: 'Group' })).id;
  const europe = (await env.ok('company add', { name: 'Europe', parent_id: group })).id;
  assert.equal(failure(await env.run('company delete', { id: group })).code, 'conflict');
  const done = await env.ok('company delete', { id: group, force: true });
  assert.deepEqual(done.unlinked, [europe]);
  assert.equal((await env.ok('company get', { id: europe })).parent_id, null);
  assert.equal((await env.ok('audit verify', {})).ok, true);
});

test('merging companies keeps the hierarchy whole and without loops, and one revert undoes it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  // Top > Dup > Mid > Keep, and Dup > Side. Merging Dup into Keep: Keep moves up to Top, Side moves under Keep,
  // and Mid (under Dup, above Keep) would be both above and below Keep, so it loses its parent.
  const top = (await env.ok('company add', { name: 'Top' })).id;
  const dup = (await env.ok('company add', { name: 'Dup', parent_id: top })).id;
  const mid = (await env.ok('company add', { name: 'Mid', parent_id: dup })).id;
  const keep = (await env.ok('company add', { name: 'Keep', parent_id: mid })).id;
  const side = (await env.ok('company add', { name: 'Side', parent_id: dup })).id;
  const merged = await env.run('company merge', { id: keep, from: dup });
  assert.ok(merged.ok, JSON.stringify(merged));
  const data = (merged as { data: any }).data;
  assert.deepEqual(data.unparented, [mid]);
  assert.equal((await env.ok('company get', { id: side })).parent_id, keep);
  assert.equal((await env.ok('company get', { id: mid })).parent_id, null);
  assert.equal((await env.ok('company get', { id: keep })).parent_id, mid);
  assert.equal((await env.ok('audit verify', {})).ok, true);
  await env.ok('audit revert', { op: (merged as { op: string }).op }, { reason: 'undo' });
  assert.equal((await env.ok('company get', { id: keep })).parent_id, mid);
  assert.equal((await env.ok('company get', { id: dup })).parent_id, top);
  assert.equal((await env.ok('company get', { id: mid })).parent_id, dup);

  // The kept record under the duplicate moves up to the duplicate's parent.
  const a = (await env.ok('company add', { name: 'A', parent_id: top })).id;
  const b = (await env.ok('company add', { name: 'B', parent_id: a })).id;
  await env.ok('company merge', { id: b, from: a });
  assert.equal((await env.ok('company get', { id: b })).parent_id, top);

  // A kept record with no parent takes the duplicate's, unless that parent is under it: then it is a conflict, not a loop.
  const lone = (await env.ok('company add', { name: 'Lone' })).id;
  const child = (await env.ok('company add', { name: 'Child', parent_id: lone })).id;
  const other = (await env.ok('company add', { name: 'Other', parent_id: child })).id;
  const result = await env.ok('company merge', { id: lone, from: other });
  assert.equal((await env.ok('company get', { id: lone })).parent_id, null);
  assert.deepEqual(result.conflicts, [{ field: 'parent_id', kept: null, other: child }]);
  const plain = (await env.ok('company add', { name: 'Plain' })).id;
  const under = (await env.ok('company add', { name: 'Under', parent_id: top })).id;
  const filled = await env.ok('company merge', { id: plain, from: under });
  assert.ok(filled.filled.includes('parent_id'));
  assert.equal((await env.ok('company get', { id: plain })).parent_id, top);
  assert.equal((await env.ok('audit verify', {})).ok, true);
});
