import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string; details?: Record<string, unknown> } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('a declared field puts each value in its stored form and refuses one that does not fit; undeclared keys stay free', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('field add', { entity: 'person', key: 'lead_source', type: 'choice', choices: ['Referral', 'web'], description: 'how we met them' });
  await env.ok('field add', { entity: 'person', key: 'seats', type: 'number' });
  await env.ok('field add', { entity: 'person', key: 'renewal', type: 'date' });
  await env.ok('field add', { entity: 'person', key: 'newsletter', type: 'boolean' });
  await env.ok('field add', { entity: 'person', key: 'zip', type: 'text' });

  const ada = await env.ok('person add', { name: 'Ada', custom: { lead_source: ' referral', seats: '12', renewal: '2027-01-31', newsletter: 'yes', zip: 10115, anything: { free: true } } });
  assert.deepEqual(ada.custom, { lead_source: 'Referral', seats: 12, renewal: '2027-01-31', newsletter: true, zip: '10115', anything: { free: true } });

  const bad: [Record<string, unknown>, RegExp][] = [
    [{ lead_source: 'fax' }, /takes one of "Referral", "web"/],
    [{ seats: 'twelve' }, /takes a number/],
    [{ seats: 9007199254740993 }, /takes a number|safe integer/],
    [{ renewal: '2027-02-30' }, /YYYY-MM-DD/],
    [{ renewal: '31.01.2027' }, /YYYY-MM-DD/],
    [{ newsletter: 'maybe' }, /true or false/],
    [{ zip: { code: 1 } }, /takes text/],
  ];
  for (const [custom, message] of bad) {
    const e = failure(await env.run('person update', { id: ada.id, custom }));
    assert.equal(e.code, 'validation', JSON.stringify(custom));
    assert.match(e.message, message, JSON.stringify(custom));
  }
  const choice = failure(await env.run('person add', { name: 'Bo', custom: { lead_source: 'fax' } }));
  assert.match(choice.hint, /how we met them/);
  assert.deepEqual(choice.details?.choices, ['Referral', 'web']);

  // null removes a declared key as before; the field holds for upsert and batch too.
  assert.equal((await env.ok('person update', { id: ada.id, custom: { seats: null } })).custom.seats, undefined);
  assert.equal(failure(await env.run('person upsert', { name: 'Cy', email: 'cy@example.com', custom: { seats: 'x' } })).code, 'validation');
  assert.equal(failure(await env.run('batch', { commands: [{ command: 'person add', args: { name: 'Di', custom: { newsletter: 'perhaps' } } }] }, { reason: 'import' })).code, 'validation');

  // Fields belong to one entity: a company may use the key freely.
  assert.equal((await env.ok('company add', { name: 'Engines', custom: { seats: 'many' } })).custom.seats, 'many');
});

test('a key that differs from a declared one only in case or punctuation is refused, naming the declared key', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('field add', { entity: 'deal', key: 'lead_source', type: 'text' });
  for (const key of ['leadSource', 'Lead Source', 'LEAD-SOURCE', 'lead__source']) {
    const e = failure(await env.run('deal add', { title: 'Pilot', custom: { [key]: 'web' } }));
    assert.equal(e.code, 'validation', key);
    assert.match(e.message, /looks like the declared deal field "lead_source"/);
    assert.match(e.hint, /\{"lead_source": \.\.\.\}/);
  }
  assert.equal(failure(await env.run('field add', { entity: 'deal', key: 'leadsource', type: 'text' })).code, 'conflict');
  assert.equal(failure(await env.run('field add', { entity: 'deal', key: 'lead_source', type: 'number' })).code, 'conflict');
});

test('the custom list filter compares a declared key in its stored form', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('field add', { entity: 'person', key: 'seats', type: 'number' });
  await env.ok('field add', { entity: 'person', key: 'newsletter', type: 'boolean' });
  const ada = (await env.ok('person add', { name: 'Ada', custom: { seats: 12, newsletter: 'no' } })).id;
  await env.ok('person add', { name: 'Bo', custom: { seats: 3 } });
  assert.deepEqual((await env.ok('person list', { custom: { seats: '12' } })).items.map((p: { id: string }) => p.id), [ada]);
  assert.deepEqual((await env.ok('person list', { custom: { newsletter: 'no' } })).items.map((p: { id: string }) => p.id), [ada]);
  assert.equal(failure(await env.run('person list', { custom: { seats: 'lots' } })).code, 'validation');
  assert.equal(failure(await env.run('person list', { custom: { Seats: 12 } })).code, 'validation');
});

test('field add reports how records already hold the key: count, values that do not fit, and similar keys', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const fine = (await env.ok('person add', { name: 'Ada', custom: { seats: 12 } })).id;
  const text = (await env.ok('person add', { name: 'Bo', custom: { seats: '7' } })).id;
  const wrong = (await env.ok('person add', { name: 'Cy', custom: { seats: 'many' } })).id;
  await env.ok('person add', { name: 'Di', custom: { Seats: 4 } });
  await env.ok('person add', { name: 'Ed', custom: { Seats: 5, 'seats ': 1 } });
  const field = await env.ok('field add', { entity: 'person', key: 'seats', type: 'number' });
  assert.equal(field.key, 'seats');
  assert.equal(field.existing.records, 3);
  assert.deepEqual(field.existing.not_fitting, { items: [text, wrong].sort(), total: 2, truncated: false });
  assert.deepEqual(field.existing.similar_keys, [{ key: 'Seats', records: 2 }, { key: 'seats ', records: 1 }]);
  void fine;
  // Records that already hold a value keep it; the next write of the key must fit.
  assert.equal((await env.ok('person get', { id: wrong })).custom.seats, 'many');
  assert.equal((await env.ok('person update', { id: wrong, custom: { seats: '9' } })).custom.seats, 9);
});

test('field list, update and delete; choices are checked; a deleted field leaves the key free and the values in place', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (const [args, code] of [
    [{ entity: 'person', key: 'kind', type: 'choice' }, 'validation'],
    [{ entity: 'person', key: 'kind', type: 'choice', choices: [] }, 'validation'],
    [{ entity: 'person', key: 'kind', type: 'choice', choices: ['a', 'A'] }, 'validation'],
    [{ entity: 'person', key: 'kind', type: 'text', choices: ['a'] }, 'validation'],
    [{ entity: 'person', key: 'Kind', type: 'text' }, 'validation'],
    [{ entity: 'task', key: 'kind', type: 'text' }, 'validation'],
  ] as const) assert.equal(failure(await env.run('field add', args)).code, code, JSON.stringify(args));

  const added = await env.ok('field add', { entity: 'company', key: 'segment', type: 'choice', choices: ['smb', 'enterprise'] });
  assert.match(added.id, /^fld_/);
  await env.ok('field add', { entity: 'person', key: 'birthday', type: 'date', description: 'for a card' });
  const listed = await env.ok('field list', {});
  assert.deepEqual(listed.items.map((f: { entity: string; key: string; takes: string }) => [f.entity, f.key, f.takes]),
    [['company', 'segment', 'one of "smb", "enterprise"'], ['person', 'birthday', 'a date as YYYY-MM-DD']]);
  assert.equal((await env.ok('field list', { entity: 'person' })).items.length, 1);

  const co = await env.ok('company add', { name: 'Engines', custom: { segment: 'SMB' } });
  assert.equal(co.custom.segment, 'smb');
  assert.equal(failure(await env.run('company update', { id: co.id, custom: { segment: 'partner' } })).code, 'validation');
  const changed = await env.ok('field update', { entity: 'company', key: 'segment', choices: ['smb', 'enterprise', 'partner'] });
  assert.deepEqual(changed.choices, ['smb', 'enterprise', 'partner']);
  assert.equal(changed.existing.records, 1);
  assert.equal((await env.ok('company update', { id: co.id, custom: { segment: 'Partner' } })).custom.segment, 'partner');
  assert.equal(failure(await env.run('field update', { entity: 'company', key: 'segment' })).code, 'validation');
  assert.equal(failure(await env.run('field update', { entity: 'person', key: 'birthday', choices: ['x'] })).code, 'validation');
  assert.equal(failure(await env.run('field update', { entity: 'person', key: 'nothing', description: 'x' })).code, 'not_found');

  const deleted = await env.run('field delete', { entity: 'company', key: 'segment' });
  assert.ok(deleted.ok);
  assert.equal((await env.ok('company update', { id: co.id, custom: { segment: 42 } })).custom.segment, 42);
  await env.ok('audit revert', { op: (deleted as { op: string }).op }, { reason: 'deleted by mistake' });
  assert.deepEqual((await env.ok('field list', { entity: 'company' })).items.map((f: { key: string }) => f.key), ['segment']);
});

test('merge keeps custom values as they are, declared or not', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const keep = (await env.ok('person add', { name: 'Ada', email: 'ada@example.com', custom: { seats: 3 } })).id;
  const from = (await env.ok('person add', { name: 'Ada L', custom: { renewal: 'soon' } })).id;
  await env.ok('field add', { entity: 'person', key: 'renewal', type: 'date' });
  const merged = await env.ok('person merge', { id: keep, from }, { reason: 'same person' });
  assert.deepEqual(merged.record?.custom ?? merged.custom, { seats: 3, renewal: 'soon' });
});
