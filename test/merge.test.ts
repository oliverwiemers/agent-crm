import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addAccount, makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

/** Every row of the CRM tables, for comparing a database before and after. */
function snapshot(env: TestEnv): Record<string, unknown[]> {
  const db = env.openRaw();
  try {
    const out: Record<string, unknown[]> = {};
    for (const t of ['people', 'companies', 'deals', 'activities', 'tasks', 'emails', 'suppressions']) out[t] = db.raw.prepare(`SELECT * FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }));
    return out;
  } finally { db.close(); }
}

async function twoAdas(env: TestEnv) {
  const company = (await env.ok('company add', { name: 'Engines', domain: 'engines.example' })).id;
  const keep = (await env.ok('person add', { name: 'Ada Lovelace', email: 'ada@engines.example', tags: ['vip'], custom: { source: 'conference' } })).id;
  const dup = (await env.ok('person add', { name: 'Ada Lovelace', email: 'ada@home.example', phone: '+44 20 7946 0000', title: 'CTO', company_id: company, tags: ['vip', 'investor'], custom: { source: 'import', city: 'London' } })).id;
  const call = (await env.ok('activity add', { kind: 'call', person_id: dup, body: 'Intro call' })).id;
  const task = (await env.ok('task add', { title: 'Send the quote', person_id: dup })).id;
  const deal = (await env.ok('deal add', { title: 'Pilot', person_id: dup, company_id: company })).id;
  return { company, keep, dup, call, task, deal };
}

test('person merge moves every link, fills what the kept person lacks, keeps the second email, and deletes the duplicate', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await addAccount(env);
  const f = await twoAdas(env);
  const draft = (await env.ok('email draft', { to: ['ada@home.example'], subject: 'Hi', body_text: 'Hello', person_id: f.dup })).id;

  const merged = await env.ok('person merge', { id: f.keep, from: f.dup }, { reason: 'same person' });
  assert.equal(merged.id, f.keep);
  assert.equal(merged.merged, f.dup);
  assert.deepEqual(merged.moved.map((m: any) => m.id).sort(), [f.call, f.task, f.deal, draft].sort());
  const ada = merged.record;
  assert.equal(ada.email, 'ada@engines.example', 'the kept email stays');
  assert.equal(ada.phone, '+44 20 7946 0000');
  assert.equal(ada.title, 'CTO');
  assert.equal(ada.company_id, f.company);
  assert.deepEqual(ada.tags, ['vip', 'investor']);
  assert.deepEqual(ada.custom, { source: 'conference', city: 'London', other_emails: ['ada@home.example'] });
  assert.deepEqual(merged.conflicts, [{ field: 'custom.source', kept: 'conference', other: 'import' }]);

  assert.equal(failure(await env.run('person get', { id: f.dup })).code, 'not_found');
  assert.equal((await env.ok('activity get', { id: f.call })).person_id, f.keep);
  assert.equal((await env.ok('task get', { id: f.task })).person_id, f.keep);
  assert.equal((await env.ok('deal get', { id: f.deal })).person_id, f.keep);
  assert.equal((await env.ok('email get', { id: draft })).person_id, f.keep);
  const context = await env.ok('context', { id: f.keep });
  assert.ok(JSON.stringify(context).includes(f.call), 'the moved call shows in the kept person\'s context');
});

test('one revert undoes a merge exactly, and the log verifies', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const f = await twoAdas(env);
  const before = snapshot(env);
  const merged = await env.run('person merge', { id: f.keep, from: f.dup }, { reason: 'same person' });
  assert.ok(merged.ok);
  await env.ok('audit revert', { op: merged.op! }, { reason: 'they were two people' });
  assert.deepEqual(snapshot(env), before);
  assert.equal((await env.ok('audit verify')).ok, true);
});

test('merging takes the duplicate\'s email when the kept person has none, after the duplicate is gone', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const keep = (await env.ok('person add', { name: 'Grace' })).id;
  const dup = (await env.ok('person add', { name: 'Grace Hopper', email: 'grace@navy.example' })).id;
  const merged = await env.ok('person merge', { id: keep, from: dup });
  assert.equal(merged.record.email, 'grace@navy.example');
  assert.equal(merged.record.name, 'Grace', 'the kept name stays');
  assert.equal((await env.ok('person upsert', { email: 'grace@navy.example', title: 'Admiral' })).id, keep);
});

test('a never-email flag on either person survives the merge', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const keep = (await env.ok('person add', { name: 'Bo', email: 'bo@a.example' })).id;
  const dup = (await env.ok('person add', { name: 'Bo', email: 'bo@b.example', do_not_email: true })).id;
  const merged = await env.ok('person merge', { id: keep, from: dup });
  assert.equal(merged.record.do_not_email, true);
  const blocked = (await env.ok('suppression list')).items.map((s: any) => s.address ?? s.id);
  assert.ok(blocked.includes('bo@a.example') && blocked.includes('bo@b.example'), JSON.stringify(blocked));
});

test('company merge moves people, deals and the rest, and keeps the second domain', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const keep = (await env.ok('company add', { name: 'Engines Ltd', domain: 'engines.example' })).id;
  const dup = (await env.ok('company add', { name: 'Analytical Engines', domain: 'analytical.example', tags: ['partner'] })).id;
  const person = (await env.ok('person add', { name: 'Ada', company_id: dup })).id;
  const deal = (await env.ok('deal add', { title: 'Pilot', company_id: dup })).id;
  const note = (await env.ok('activity add', { company_id: dup, body: 'Met them' })).id;
  const merged = await env.ok('company merge', { id: keep, from: dup }, { reason: 'same company' });
  assert.deepEqual(merged.record.custom, { other_domains: ['analytical.example'] });
  assert.deepEqual(merged.record.tags, ['partner']);
  for (const [command, id] of [['person get', person], ['deal get', deal], ['activity get', note]] as const) assert.equal((await env.ok(command, { id })).company_id, keep, command);
  assert.equal(failure(await env.run('company get', { id: dup })).code, 'not_found');
});

test('a merge into itself, or with an unknown id, is refused and changes nothing; it can be a batch entry', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const f = await twoAdas(env);
  const before = snapshot(env);
  assert.equal(failure(await env.run('person merge', { id: f.keep, from: f.keep })).code, 'validation');
  assert.equal(failure(await env.run('person merge', { id: f.keep, from: 'per_missing' })).code, 'not_found');
  assert.equal(failure(await env.run('person merge', { id: 'per_missing', from: f.dup })).code, 'not_found');
  assert.deepEqual(snapshot(env), before);
  const batch = await env.ok('batch', { commands: [{ command: 'person merge', args: { id: f.keep, from: f.dup } }] }, { reason: 'dedupe' });
  assert.equal(batch.results[0].merged, f.dup);
});
