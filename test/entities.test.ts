import { test } from 'node:test';
import assert from 'node:assert/strict';
import { revertOp } from '../src/core/revert.ts';
import { auditedTables } from '../src/core/triggers.ts';
import { canonicalJson } from '../src/core/json.ts';
import type { Envelope } from '../src/core/types.ts';
import { makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type Row = Record<string, unknown>;
const raw = (env: TestEnv, sql: string, ...params: unknown[]): Row[] => {
  const db = env.openRaw();
  try { return db.raw.prepare(sql).all(...(params as never[])).map((r) => ({ ...r })) as Row[]; } finally { db.close(); }
};
const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};
const snapshot = (env: TestEnv): string => {
  const db = env.openRaw();
  try {
    return canonicalJson(auditedTables(db.raw).map((t) => [t, db.raw.prepare(`SELECT * FROM "${t}" ORDER BY id`).all().map((r) => ({ ...r }))]));
  } finally { db.close(); }
};

test('I13: second person with the same email in another case is a conflict naming the first id', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const first = await env.ok('person add', { name: 'Ada', email: 'Ada@Example.COM' });
  assert.equal(first.email, 'ada@example.com');
  assert.match(first.id, /^per_[0-9a-z]{12}$/);
  const dup = failure(await env.run('person add', { name: 'Other', email: 'ADA@example.com' }));
  assert.equal(dup.code, 'conflict');
  assert.equal((dup.details as Row).id, first.id);
  assert.match(dup.hint, /upsert/);
  const other = await env.ok('person add', { name: 'Bob', email: 'bob@example.com' });
  const clash = failure(await env.run('person update', { id: other.id, email: 'Ada@example.com' }));
  assert.equal(clash.code, 'conflict');
  assert.equal(raw(env, 'SELECT * FROM people').length, 2);
  await env.ok('person update', { id: first.id, email: 'ADA@example.com', title: 'Countess' });
});

test('domains are stored lowercase and unique; the conflict names company upsert', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const c = await env.ok('company add', { name: 'Acme', domain: 'Acme.EXAMPLE' });
  assert.equal(c.domain, 'acme.example');
  const dup = failure(await env.run('company add', { name: 'Acme 2', domain: 'ACME.example' }));
  assert.equal(dup.code, 'conflict');
  assert.equal((dup.details as Row).id, c.id);
  assert.match(dup.hint, /company upsert/);
});

test('person upsert creates then updates, created true then false, one row', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const a = await env.ok('person upsert', { name: 'Ada', email: 'ada@example.com' });
  assert.equal(a.created, true);
  const b = await env.ok('person upsert', { name: 'Ada L', email: 'ADA@example.com', title: 'Countess' });
  assert.equal(b.created, false);
  assert.equal(b.id, a.id);
  assert.equal(b.name, 'Ada L');
  assert.equal(b.title, 'Countess');
  assert.equal(raw(env, 'SELECT * FROM people').length, 1);
  const c1 = await env.ok('company upsert', { name: 'Acme', domain: 'acme.example' });
  const c2 = await env.ok('company upsert', { name: 'Acme Inc', domain: 'ACME.example' });
  assert.deepEqual([c1.created, c2.created, c2.id === c1.id, c2.name], [true, false, true, 'Acme Inc']);
});

test('update changes only the given fields; null clears an optional field but not a required one', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada', email: 'ada@example.com', phone: '123', title: 'Dr' });
  env.clock.advance(1000);
  const u = await env.ok('person update', { id: p.id, phone: null, title: 'Prof' });
  assert.equal(u.phone, null);
  assert.equal(u.title, 'Prof');
  assert.equal(u.email, 'ada@example.com');
  assert.equal(u.name, 'Ada');
  assert.notEqual(u.updated_at, p.updated_at);
  assert.equal(failure(await env.run('person update', { id: p.id, name: null })).code, 'validation');
  assert.equal(failure(await env.run('person update', { id: p.id, do_not_email: null })).code, 'validation');
  const none = failure(await env.run('person update', { id: p.id }));
  assert.equal(none.code, 'validation');
  assert.equal(failure(await env.run('person update', { id: 'per_missing', name: 'x' })).code, 'not_found');
  assert.equal(failure(await env.run('person get', { id: 'per_missing' })).code, 'not_found');
  assert.equal((await env.ok('person update', { id: p.id, do_not_email: true })).do_not_email, true);
});

test('custom merge: {a:1,b:2} then update {b:null,c:3} gives {a:1,c:3}', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada', custom: { a: 1, b: 2 } });
  assert.deepEqual(p.custom, { a: 1, b: 2 });
  const u = await env.ok('person update', { id: p.id, custom: { b: null, c: 3 } });
  assert.deepEqual(u.custom, { a: 1, c: 3 });
  assert.deepEqual((await env.ok('person get', { id: p.id })).custom, { a: 1, c: 3 });
  assert.equal(failure(await env.run('person update', { id: p.id, custom: { big: 2 ** 60 } })).code, 'validation');
});

test('add_tags and remove_tags', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada', tags: ['a', 'b'] });
  assert.deepEqual(p.tags, ['a', 'b']);
  assert.deepEqual((await env.ok('person update', { id: p.id, add_tags: ['c', 'a'] })).tags, ['a', 'b', 'c']);
  assert.deepEqual((await env.ok('person update', { id: p.id, remove_tags: ['b', 'zzz'] })).tags, ['a', 'c']);
  assert.deepEqual((await env.ok('person update', { id: p.id, add_tags: ['d'], remove_tags: ['a'] })).tags, ['c', 'd']);
  assert.deepEqual((await env.ok('person update', { id: p.id, tags: ['x'] })).tags, ['x']);
  assert.deepEqual((await env.ok('person add', { name: 'Bob' })).tags, []);
});

test('a reference to a missing row is validation, with a hint', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const bad = failure(await env.run('person add', { name: 'Ada', company_id: 'com_missing' }));
  assert.equal(bad.code, 'validation');
  assert.match(bad.hint, /company list/);
  assert.equal(raw(env, 'SELECT * FROM people').length, 0);
  const p = await env.ok('person add', { name: 'Ada' });
  assert.equal(failure(await env.run('person update', { id: p.id, company_id: 'com_missing' })).code, 'validation');
});

test('list: limit default and bounds, q, tag and equality filters', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const c = await env.ok('company add', { name: 'Acme' });
  await env.ok('person add', { name: 'Ada Lovelace', email: 'ada@example.com', tags: ['vip'], company_id: c.id });
  await env.ok('person add', { name: 'Bob_100%', tags: ['x'] });
  await env.ok('person add', { name: 'Carl' });
  assert.equal((await env.ok('person list')).items.length, 3);
  assert.deepEqual((await env.ok('person list', { q: 'LOVE' })).items.map((p: Row) => p.name), ['Ada Lovelace']);
  assert.deepEqual((await env.ok('person list', { q: '_100%' })).items.map((p: Row) => p.name), ['Bob_100%']);
  assert.equal((await env.ok('person list', { q: '%' })).items.length, 1);
  assert.deepEqual((await env.ok('person list', { tag: 'vip' })).items.map((p: Row) => p.name), ['Ada Lovelace']);
  assert.deepEqual((await env.ok('person list', { company_id: c.id })).items.map((p: Row) => p.name), ['Ada Lovelace']);
  assert.deepEqual((await env.ok('person list', { email: 'ada@example.com' })).items.length, 1);
  assert.equal((await env.ok('person list', { do_not_email: true })).items.length, 0);
  assert.equal((await env.ok('person list', { limit: 2 })).items.length, 2);
  assert.equal(failure(await env.run('person list', { limit: 501 })).code, 'validation');
  assert.equal(failure(await env.run('person list', { limit: 0 })).code, 'validation');
  assert.equal(failure(await env.run('person list', { cursor: 'garbage' })).code, 'validation');
  assert.equal((await env.ok('person list', { limit: 500 })).next_cursor, null);
});

test('list cursor walks 120 rows in pages of 50 with no repeats while rows are inserted between pages', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (let i = 0; i < 120; i++) {
    await env.ok('person add', { name: `P${i}` });
    env.clock.advance(1);
  }
  const seen: string[] = [];
  const p1 = await env.ok('person list', { limit: 50 });
  seen.push(...p1.items.map((p: Row) => p.id));
  assert.equal(p1.items.length, 50);
  assert.ok(p1.next_cursor);
  await env.ok('person add', { name: 'late 1' });
  env.clock.advance(1);
  await env.ok('person add', { name: 'late 2' });
  const p2 = await env.ok('person list', { limit: 50, cursor: p1.next_cursor });
  seen.push(...p2.items.map((p: Row) => p.id));
  const p3 = await env.ok('person list', { limit: 50, cursor: p2.next_cursor });
  seen.push(...p3.items.map((p: Row) => p.id));
  assert.equal(p2.items.length, 50);
  assert.equal(p3.items.length, 20);
  assert.equal(p3.next_cursor, null);
  assert.equal(new Set(seen).size, 120);
  assert.equal(seen.length, 120);
  const names = (await env.ok('person list', { limit: 500 })).items.map((p: Row) => p.name);
  assert.deepEqual(names.slice(0, 3), ['late 2', 'late 1', 'P119']);
});

test('delete with references is a conflict listing them; --force unlinks, deletes orphaned activities, keeps emails; one revertable op', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const c = await env.ok('company add', { name: 'Acme' });
  const p = await env.ok('person add', { name: 'Ada', company_id: c.id });
  const d = await env.ok('deal add', { title: 'Pilot', company_id: c.id, person_id: p.id });
  const onlyCompany = await env.ok('activity add', { body: 'company only', company_id: c.id });
  const withPerson = await env.ok('activity add', { body: 'company and person', company_id: c.id, person_id: p.id });
  const t1 = await env.ok('task add', { title: 'follow up', company_id: c.id });
  const db = env.openRaw();
  const emailId = 'eml_000000000001';
  withOp(env.rt, db, () => db.raw.prepare("INSERT INTO emails(id, to_addrs, subject, body_text, company_id, created_at, updated_at) VALUES (?, '[]', 's', 'b', ?, 't', 't')").run(emailId, c.id));
  db.close();
  const before = snapshot(env);

  const refused = failure(await env.run('company delete', { id: c.id }));
  assert.equal(refused.code, 'conflict');
  const refs = (refused.details as { references: Row[] }).references;
  assert.deepEqual(refs.map((r) => `${r.table}:${r.column}`).sort(), ['activities:company_id', 'activities:company_id', 'deals:company_id', 'emails:company_id', 'people:company_id', 'tasks:company_id']);
  assert.ok(refs.some((r) => r.table === 'deals' && r.id === d.id));
  assert.match(refused.hint, /--force/);
  assert.equal(snapshot(env), before);

  const forced = await env.run('company delete', { id: c.id, force: true }, { reason: 'cleanup' });
  assert.ok(forced.ok, JSON.stringify(forced));
  const opId = forced.op!;
  assert.deepEqual((forced as { data: Row }).data.deleted, [c.id, onlyCompany.id]);
  assert.equal(raw(env, 'SELECT * FROM companies').length, 0);
  assert.equal(raw(env, 'SELECT * FROM activities WHERE id = ?', onlyCompany.id).length, 0);
  assert.equal(raw(env, 'SELECT company_id FROM activities WHERE id = ?', withPerson.id)[0]!.company_id, null);
  assert.equal(raw(env, 'SELECT company_id FROM people WHERE id = ?', p.id)[0]!.company_id, null);
  assert.equal(raw(env, 'SELECT company_id FROM deals WHERE id = ?', d.id)[0]!.company_id, null);
  assert.equal(raw(env, 'SELECT company_id FROM tasks WHERE id = ?', t1.id)[0]!.company_id, null);
  assert.equal(raw(env, 'SELECT company_id FROM emails WHERE id = ?', emailId)[0]!.company_id, null);

  const db2 = env.openRaw();
  withOp(env.rt, db2, () => revertOp(db2.raw, opId, { schemaVersion: db2.schemaVersion(), revertible: () => true }), { command: 'audit.revert' });
  db2.close();
  assert.equal(snapshot(env), before);
});

test('delete without references just deletes; deleting a person unlinks deals and keeps the deal', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const lone = await env.ok('person add', { name: 'Lone' });
  assert.deepEqual((await env.ok('person delete', { id: lone.id })).deleted, [lone.id]);
  assert.equal(failure(await env.run('person delete', { id: lone.id })).code, 'not_found');
  const p = await env.ok('person add', { name: 'Ada' });
  const d = await env.ok('deal add', { title: 'D', person_id: p.id });
  assert.equal(failure(await env.run('person delete', { id: p.id })).code, 'conflict');
  const res = await env.ok('person delete', { id: p.id, force: true });
  assert.deepEqual(res.unlinked, [d.id]);
  assert.equal((await env.ok('deal get', { id: d.id })).person_id, null);
});

test('non-ASCII: person named "Zoë Müller 🎉" round-trips and is found by q "müller"', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Zoë Müller 🎉', custom: { note: 'café' } });
  assert.equal((await env.ok('person get', { id: p.id })).name, 'Zoë Müller 🎉');
  assert.deepEqual((await env.ok('person list', { q: 'müller' })).items.map((r: Row) => r.id), [p.id]);
  assert.deepEqual((await env.ok('person list', { q: 'MÜLLER' })).items.map((r: Row) => r.id), [p.id]);
  assert.deepEqual((await env.ok('person list', { q: '🎉' })).items.map((r: Row) => r.id), [p.id]);
  assert.equal((await env.ok('person list', { q: 'zoe' })).items.length, 0);
});

test('reader cannot add; reader can get and list; writers can write', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'rita', kind: 'x', role: 'reader' });
  await env.ok('agent register', { name: 'wendy', kind: 'x', role: 'writer' });
  const p = await env.ok('person add', { name: 'Ada' });
  assert.equal(failure(await env.run('person add', { name: 'Bob' }, { as: 'rita' })).code, 'permission_denied');
  assert.equal(failure(await env.run('person update', { id: p.id, name: 'X' }, { as: 'rita' })).code, 'permission_denied');
  assert.equal(failure(await env.run('person delete', { id: p.id }, { as: 'rita' })).code, 'permission_denied');
  assert.equal(failure(await env.run('person upsert', { name: 'Bob', email: 'b@example.com' }, { as: 'rita' })).code, 'permission_denied');
  assert.equal(failure(await env.run('deal add', { title: 'D' }, { as: 'rita' })).code, 'permission_denied');
  assert.equal((await env.ok('person get', { id: p.id }, { as: 'rita' })).name, 'Ada');
  assert.equal((await env.ok('person list', {}, { as: 'rita' })).items.length, 1);
  assert.equal((await env.ok('person add', { name: 'Bob' }, { as: 'wendy' })).name, 'Bob');
});

test('validation: unknown args, bad email, over-long and unsafe values are refused', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  assert.equal(failure(await env.run('person add', { name: 'A', email: 'nope' })).code, 'validation');
  assert.equal(failure(await env.run('person add', { name: 'A', bogus: 1 })).code, 'validation');
  assert.equal(failure(await env.run('person add', {})).code, 'validation');
  assert.equal(failure(await env.run('person add', { name: '' })).code, 'validation');
  assert.equal(failure(await env.run('person add', { name: 'A', created_at: 'x' })).code, 'validation');
  assert.equal(failure(await env.run('company add', { name: 'A', domain: 'has space.com' })).code, 'validation');
});

test('every new command has a summary and an example, and help describes it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const names = env.registry.list().map((d) => d.name).filter((n) => /^(person|company|deal|activity|task) /.test(n)).sort();
  assert.deepEqual(names, [
    'activity add', 'activity delete', 'activity get', 'activity list', 'activity update',
    'company add', 'company delete', 'company get', 'company list', 'company merge', 'company tree', 'company update', 'company upsert',
    'deal add', 'deal delete', 'deal get', 'deal list', 'deal move', 'deal update',
    'person add', 'person delete', 'person duplicates', 'person erase', 'person export', 'person get', 'person list', 'person merge', 'person update', 'person upsert',
    'task add', 'task delete', 'task done', 'task get', 'task list', 'task update',
  ]);
  for (const name of names) {
    const def = env.registry.get(name)!;
    assert.ok(def.summary.length >= 10, name);
    assert.ok((def.examples ?? []).length >= 1, name);
    const help = await env.ok('help', { command: name.split(' ')[0], verb: name.split(' ')[1] });
    assert.equal(help.name, name);
    assert.ok(help.examples.length >= 1);
    assert.equal(help.requires_reason, name === 'person erase', name);
  }
});

test('cli: person add by flags, with repeatable tags', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const out = await env.cli(['person', 'add', '--name', 'Ada', '--email', 'ada@example.com', '--tags', 'a', '--tags', 'b', '--as', 'tester']);
  assert.equal(out.code, 0, out.stdout);
  assert.deepEqual(JSON.parse(out.stdout).data.tags, ['a', 'b']);
});

test('list equality filters normalise case for lowercase fields', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const c = await env.ok('company add', { name: 'Acme', domain: 'acme.example' });
  assert.deepEqual((await env.ok('person list', { email: 'Ada@Example.COM' })).items.map((r: Row) => r.id), [p.id]);
  assert.deepEqual((await env.ok('company list', { domain: 'ACME.example' })).items.map((r: Row) => r.id), [c.id]);
});

test('cursor: 120 rows at one frozen timestamp are walked in pages of 50 with no repeats and no gaps', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const all = new Set<string>();
  for (let i = 0; i < 120; i++) all.add((await env.ok('person add', { name: `P${i}` })).id);
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await env.ok('person list', cursor === undefined ? { limit: 50 } : { limit: 50, cursor });
    seen.push(...page.items.map((r: Row) => r.id));
    cursor = page.next_cursor ?? undefined;
    pages++;
  } while (cursor !== undefined);
  assert.equal(pages, 3);
  assert.equal(seen.length, 120);
  assert.deepEqual(new Set(seen), all);
});

test('a cursor of the wrong shape is validation', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const wrong = Buffer.from(JSON.stringify([1, 2])).toString('base64url');
  assert.equal(failure(await env.run('person list', { cursor: wrong })).code, 'validation');
  assert.equal(failure(await env.run('person list', { cursor: Buffer.from('{"a":1}').toString('base64url') })).code, 'validation');
});

test('upsert: name is needed only to create; a match updates with just the changed fields', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const none = failure(await env.run('person upsert', { email: 'new@example.com' }));
  assert.equal(none.code, 'validation');
  assert.match(none.hint, /name/);
  assert.equal(raw(env, 'SELECT * FROM people').length, 0);
  const made = await env.ok('person upsert', { email: 'new@example.com', name: 'New' });
  const upd = await env.ok('person upsert', { email: 'NEW@example.com', title: 'Boss' });
  assert.deepEqual([upd.created, upd.id, upd.name, upd.title], [false, made.id, 'New', 'Boss']);
  const cNone = failure(await env.run('company upsert', { domain: 'new.example' }));
  assert.equal(cNone.code, 'validation');
  assert.match(cNone.hint, /name/);
  const c = await env.ok('company upsert', { domain: 'new.example', name: 'New Co' });
  const cu = await env.ok('company upsert', { domain: 'NEW.example', tags: ['x'] });
  assert.deepEqual([cu.created, cu.id, cu.name, cu.tags], [false, c.id, 'New Co', ['x']]);
  const dup = failure(await env.run('person add', { name: 'Dup', email: 'new@example.com' }));
  assert.match(dup.hint, /acrm person upsert --email new@example\.com/);
  assert.equal(raw(env, 'SELECT * FROM people').length, 1);
});

test('a refused delete lists at most 50 references and reports the real count', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const c = await env.ok('company add', { name: 'Busy' });
  for (let i = 0; i < 55; i++) await env.ok('task add', { title: `t${i}`, company_id: c.id });
  const refused = failure(await env.run('company delete', { id: c.id }));
  assert.equal(refused.code, 'conflict');
  const d = refused.details as { references: Row[]; count: number };
  assert.equal(d.count, 55);
  assert.equal(d.references.length, 50);
  const small = await env.ok('company add', { name: 'Small' });
  await env.ok('task add', { title: 'one', company_id: small.id });
  const d2 = failure(await env.run('company delete', { id: small.id })).details as { references: Row[]; count: number };
  assert.deepEqual([d2.count, d2.references.length], [1, 1]);
});

test('do_not_email puts the address on the suppression list in the same operation; clearing, changing the address and deleting the person leave it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const added = await env.run('person add', { name: 'Dee', email: 'Dee@X.test', do_not_email: true });
  assert.ok(added.ok);
  const person = (added as { data: { id: string } }).data;
  assert.deepEqual(raw(env, 'SELECT id, reason FROM suppressions'), [{ id: 'dee@x.test', reason: `do_not_email:${person.id}` }]);
  assert.equal(raw(env, "SELECT COUNT(*) AS n FROM audit_change WHERE op_id = ? AND tbl = 'suppressions'", added.op!)[0]!.n, 1);

  await env.ok('person update', { id: person.id, do_not_email: false });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 1, 'clearing the flag keeps the suppression');
  await env.ok('person update', { id: person.id, do_not_email: true });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 1, 'setting it again adds nothing');
  await env.ok('person update', { id: person.id, email: 'dee2@x.test' });
  assert.deepEqual(raw(env, 'SELECT id FROM suppressions ORDER BY id').map((r) => r.id), ['dee2@x.test', 'dee@x.test'], 'the new address is suppressed too; the old one stays');
  await env.ok('person update', { id: person.id, email: null });
  await env.ok('person delete', { id: person.id });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 2, 'deleting the person keeps the addresses');

  const up = await env.ok('person upsert', { email: 'eve@x.test', name: 'Eve', do_not_email: true });
  assert.equal(up.created, true);
  assert.ok(raw(env, 'SELECT id FROM suppressions').some((r) => r.id === 'eve@x.test'));
  await env.ok('person add', { name: 'No address', do_not_email: true });
  await env.ok('person add', { name: 'Fine', email: 'fine@x.test' });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 3);
});

test('an operation that put an address on the suppression list cannot be reverted, and the refusal changes nothing; other person ops still can', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const added = await env.run('person add', { name: 'Dee', email: 'dee@x.test', do_not_email: true });
  const person = (added as { data: { id: string } }).data;
  const plain = await env.run('person add', { name: 'Plain', email: 'plain@x.test' });
  const flagged = await env.run('person update', { id: (plain as { data: { id: string } }).data.id, do_not_email: true });
  const cleared = await env.run('person update', { id: person.id, do_not_email: false });
  const before = snapshot(env);
  for (const op of [added.op!, flagged.op!]) {
    const err = failure(await env.run('audit revert', { op }, { reason: 'undo' }));
    assert.equal(err.code, 'not_revertible');
    assert.match(err.hint, /never-email list/);
    assert.match(err.hint, /suppression remove (dee|plain)@x\.test/);
  }
  assert.equal(snapshot(env), before);
  // the op that only cleared the flag put nothing on the list, so it reverts
  assert.ok((await env.run('audit revert', { op: cleared.op! }, { reason: 'undo' })).ok);
  assert.equal(raw(env, 'SELECT do_not_email AS d FROM people WHERE id = ?', person.id)[0]!.d, 1);
});

test('the do_not_email hook acts only when a write sets the flag or changes the address of a flagged person', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const person = await env.ok('person add', { name: 'Dee', email: 'dee@x.test', do_not_email: true });
  await env.ok('suppression remove', { address: 'dee@x.test' }, { reason: 'approved', attestHuman: 'the person said yes' });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 0);
  await env.ok('person update', { id: person.id, name: 'Dee Dee', title: 'Boss' });
  await env.ok('person upsert', { email: 'dee@x.test', name: 'D' });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 0, 'edits that touch neither the flag nor the address leave the list alone');
  await env.ok('person update', { id: person.id, do_not_email: true });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 1, 'setting the flag again is a new decision');
  await env.ok('person update', { id: person.id, do_not_email: false });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 1, 'clearing the flag leaves the block');
  await env.ok('person update', { id: person.id, do_not_email: true, email: 'dee3@x.test' });
  assert.deepEqual(raw(env, 'SELECT id FROM suppressions ORDER BY id').map((r) => r.id), ['dee3@x.test', 'dee@x.test']);
  await env.ok('suppression remove', { address: 'dee3@x.test' }, { reason: 'approved', attestHuman: 'ok' });
  await env.ok('person update', { id: person.id, email: 'dee4@x.test' });
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM suppressions')[0]!.n, 1, 'a changed address with the flag clear adds nothing');
});

test('I13: an email or domain with a control, format or separator character is refused, and NFC and NFD spellings are one value', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  for (const sneaky of ['ada@example.com​', '​ada@example.com', 'ada@exam­ple.com', 'ada@example.com ', 'ada@example.com ', 'ada\u0007@example.com', 'ada@example.com﻿']) {
    for (const [command, args] of [['person add', { name: 'Twin', email: sneaky }], ['person upsert', { name: 'Twin', email: sneaky }], ['person list', { email: sneaky }]] as const) {
      const e = failure(await env.run(command, args));
      assert.equal(e.code, 'validation', `${command} ${JSON.stringify(sneaky)}`);
    }
    for (const [command, args] of [['company add', { name: 'Twin', domain: sneaky.replace('ada@', '') }], ['company upsert', { name: 'Twin', domain: sneaky.replace('ada@', '') }]] as const) {
      assert.equal(failure(await env.run(command, args)).code, 'validation', `${command} ${JSON.stringify(sneaky)}`);
    }
  }
  const nfc = 'josé@café.example';
  const nfd = nfc.normalize('NFD');
  assert.notEqual(nfc, nfd);
  const jose = await env.ok('person add', { name: 'José', email: nfd.toUpperCase() });
  assert.equal(jose.email, nfc, 'stored NFC and lower-cased');
  assert.equal(failure(await env.run('person add', { name: 'José again', email: nfc })).code, 'conflict');
  assert.equal((await env.ok('person upsert', { name: 'José', email: nfd })).created, false);
  assert.equal((await env.ok('person list', { email: nfd })).items.length, 1);
  const cafe = await env.ok('company add', { name: 'Café', domain: 'café.example'.normalize('NFD') });
  assert.equal(cafe.domain, 'café.example');
  assert.equal(failure(await env.run('company add', { name: 'Café 2', domain: 'CAFÉ.example' })).code, 'conflict');
  assert.equal(raw(env, 'SELECT * FROM people').length, 2);
});
