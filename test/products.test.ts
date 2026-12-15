import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('a product is a price list entry; upsert matches on sku; inactive ones are filtered', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const seat = await env.ok('product add', { name: 'Seat', sku: 'SEAT-1', price: 49, unit: 'month' });
  assert.match(seat.id, /^prod_/);
  assert.deepEqual([seat.currency, seat.active], ['USD', true]);
  const again = await env.ok('product upsert', { sku: 'SEAT-1', price: 59 });
  assert.deepEqual([again.id, again.price, again.name], [seat.id, 59, 'Seat']);
  await env.ok('product add', { name: 'Old plan', sku: 'OLD', price: 10, active: false });
  assert.deepEqual((await env.ok('product list', { active: true })).items.map((p: { sku: string }) => p.sku), ['SEAT-1']);
  assert.equal(failure(await env.run('product add', { name: 'Twin', sku: 'SEAT-1', price: 1 })).code, 'conflict');
  assert.equal(failure(await env.run('product add', { name: 'Neg', price: -1 })).code, 'validation');
});

test('line items price a deal: the amount is their sum, kept in the same operation, and a direct amount change is refused', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const seat = (await env.ok('product add', { name: 'Seat', sku: 'SEAT-1', price: 49 })).id;
  const euro = (await env.ok('product add', { name: 'Euro thing', price: 5, currency: 'EUR' })).id;
  const deal = (await env.ok('deal add', { title: 'Pilot', amount: 1000 })).id;

  const a = await env.run('item add', { deal_id: deal, product_id: seat, quantity: 20, discount_percent: 10 });
  assert.ok(a.ok, JSON.stringify(a));
  const first = (a as { data: any }).data;
  assert.deepEqual([first.name, first.unit_price, first.total], ['Seat', 49, 882]);
  assert.equal((await env.ok('deal get', { id: deal })).amount, 882);
  const setup = await env.ok('item add', { deal_id: deal, name: 'Setup', unit_price: 0.1 });
  await env.ok('item add', { deal_id: deal, name: 'Setup 2', unit_price: 0.2 });
  assert.equal((await env.ok('deal get', { id: deal })).amount, 882.3);

  // A product priced in another currency needs a price in the deal's; a free line needs a name and a price.
  assert.match(failure(await env.run('item add', { deal_id: deal, product_id: euro })).message, /EUR/);
  assert.equal((await env.ok('item add', { deal_id: deal, product_id: euro, unit_price: 6 })).name, 'Euro thing');
  assert.equal(failure(await env.run('item add', { deal_id: deal, unit_price: 3 })).code, 'validation');
  assert.equal(failure(await env.run('item add', { deal_id: deal, name: 'x' })).code, 'validation');
  assert.equal(failure(await env.run('item add', { deal_id: deal, name: 'x', unit_price: 1, quantity: 0 })).code, 'validation');
  assert.equal(failure(await env.run('item add', { deal_id: deal, name: 'x', unit_price: 1, discount_percent: 101 })).code, 'validation');

  await env.ok('item update', { id: setup.id, quantity: 3 });
  assert.equal((await env.ok('deal get', { id: deal })).amount, 888.5);
  assert.equal(failure(await env.run('item update', { id: setup.id, deal_id: (await env.ok('deal add', { title: 'Other' })).id })).code, 'validation');
  assert.equal(failure(await env.run('deal update', { id: deal, amount: 5 })).code, 'validation');
  assert.equal(failure(await env.run('deal update', { id: deal, currency: 'EUR' })).code, 'validation');
  await env.ok('deal update', { id: deal, title: 'Pilot, 20 seats' });

  const context = await env.ok('context', { id: deal });
  assert.equal(context.line_items.total, 4);
  assert.equal(context.line_items.sum, 888.5);
  assert.equal((await env.ok('item list', { deal_id: deal })).items.length, 4);

  // Deleting a line settles the amount again; a product deleted with --force leaves the line, without its link.
  const deleted = await env.ok('item delete', { id: first.id });
  assert.equal(deleted.deal_amount, 6.5);
  await env.ok('product delete', { id: euro, force: true });
  assert.equal((await env.ok('item list', { deal_id: deal, q: 'Euro' })).items[0].product_id, null);

  // A forced delete of the deal takes its line items with it.
  assert.equal(failure(await env.run('deal delete', { id: deal })).code, 'conflict');
  const gone = await env.ok('deal delete', { id: deal, force: true });
  assert.equal(gone.deleted.length, 4);
  assert.equal((await env.ok('item list', {})).items.length, 0);
  assert.equal((await env.ok('audit verify', {})).ok, true);
});

test('adding a line item is one operation that audit revert undoes, amount included; products export to CSV', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const deal = (await env.ok('deal add', { title: 'Pilot', amount: 1000 })).id;
  const added = await env.run('item add', { deal_id: deal, name: 'Setup', unit_price: 250, quantity: 2 });
  assert.equal((await env.ok('deal get', { id: deal })).amount, 500);
  await env.ok('audit revert', { op: (added as { op: string }).op }, { reason: 'undo' });
  assert.equal((await env.ok('deal get', { id: deal })).amount, 1000);
  assert.equal((await env.ok('item list', { deal_id: deal })).items.length, 0);

  await env.ok('product add', { name: 'Seat', sku: 'SEAT-1', price: 49 });
  const out = await env.ok('csv export', { entity: 'product' });
  assert.match(readFileSync(out.path, 'utf8'), /SEAT-1/);
});
