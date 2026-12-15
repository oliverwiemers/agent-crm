import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/core/db.ts';
import { MIGRATIONS } from '../src/core/migrations.ts';
import { triggerProblems } from '../src/core/triggers.ts';
import { initial } from '../src/core/schema/001_initial.ts';
import { cadenceCheck } from '../src/commands/doctor-checks.ts';
import { makeEnv, rawConnection, tempRuntime, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type Row = Record<string, unknown>;
const raw = (env: TestEnv, sql: string, ...params: unknown[]): Row[] => {
  const db = env.openRaw();
  try { return db.raw.prepare(sql).all(...(params as never[])).map((r) => ({ ...r })) as Row[]; } finally { db.close(); }
};
const count = (env: TestEnv, table: string): number => (raw(env, `SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;
const fails = (env: TestEnv, command: string, args: Record<string, unknown>) => env.run(command, args, command === 'audit revert' ? { reason: 'test' } : {}).then((e) => {
  assert.equal(e.ok, false, `${command} ${JSON.stringify(args)} should fail`);
  return (e as { error: { code: string; message: string; hint: string; details?: Record<string, unknown> } }).error;
});

test('migration 002: a database made by version 1 gains tiers and people.tier_id, after a backup, and its log still verifies', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const v1 = openDb(env.rt, { create: true, migrations: [initial] });
  const { opId } = withOp(env.rt, v1, () => {
    v1.raw.prepare('INSERT INTO people(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('per_old', 'Old Contact', 't', 't');
  }, { command: 'person add', args: { name: 'Old Contact' } });
  v1.close();
  await env.ok('setup', { agent_name: 'tester', harness: 'generic', no_link: true });
  const db = env.openRaw();
  const latest = Math.max(...MIGRATIONS.map((m) => m.version));
  try { assert.equal(db.schemaVersion(), latest); assert.deepEqual(triggerProblems(db.raw), [], 'the migration regenerated every trigger'); } finally { db.close(); }
  assert.equal(raw(env, 'PRAGMA user_version')[0]!.user_version, latest);
  const backups = readdirSync(join(env.home, 'backups'));
  assert.equal(backups.length, 1);
  assert.match(backups[0]!, /^crm-v1-.*\.db$/);
  assert.equal(statSync(join(env.home, 'backups', backups[0]!)).mode & 0o777, 0o600, 'the copy before the migration holds every contact: mode 0600');
  assert.equal(raw(env, 'SELECT COUNT(*) AS n FROM tiers')[0]!.n, 3, 'setup of the first agent on a migrated home seeds the tiers');
  const person = await env.ok('person get', { id: 'per_old' });
  assert.equal(person.tier, null);
  assert.equal('tier_id' in person, false);
  assert.equal((await env.ok('audit verify')).ok, true);
  const refused = await fails(env, 'audit revert', { op: opId });
  assert.equal(refused.code, 'schema_changed');
});

test('tier add creates, refuses an existing name with tier_exists and never updates; tier set updates and refuses a missing name', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const added = await env.ok('tier add', { name: 'vip', cadence_days: 14 });
  assert.equal(added.name, 'vip');
  assert.equal(added.cadence_days, 14);
  assert.match(added.id, /^tier_/);
  const again = await fails(env, 'tier add', { name: 'vip', cadence_days: 30 });
  assert.equal(again.code, 'conflict');
  assert.equal(again.details?.reason, 'tier_exists');
  assert.equal(again.details?.id, added.id);
  assert.match(again.hint, /acrm tier set --name vip --cadence-days <days>/);
  const listed = (await env.ok('tier list')).items.find((i: Row) => i.name === 'vip');
  assert.equal(listed.cadence_days, 14);
  const set = await env.ok('tier set', { name: 'vip', cadence_days: 30 });
  assert.equal(set.cadence_days, 30);
  assert.equal(set.id, added.id);
  const before = count(env, 'tiers');
  const missing = await fails(env, 'tier set', { name: 'nope', cadence_days: 5 });
  assert.equal(missing.code, 'not_found');
  assert.match(missing.hint, /acrm tier list/);
  assert.match(missing.hint, /acrm tier add/);
  assert.equal(count(env, 'tiers'), before);
});

test('tier names and cadence_days are strict', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const before = count(env, 'tiers');
  for (const name of [' key', 'Key', 'a_b', '', 'a'.repeat(41)]) {
    assert.equal((await fails(env, 'tier add', { name, cadence_days: 7 })).code, 'validation', `name ${JSON.stringify(name)}`);
  }
  for (const days of [0, 367, 1.5, '7']) {
    assert.equal((await fails(env, 'tier add', { name: 'okay', cadence_days: days })).code, 'validation', `days ${JSON.stringify(days)}`);
    assert.equal((await fails(env, 'tier set', { name: 'key', cadence_days: days })).code, 'validation', `set days ${JSON.stringify(days)}`);
  }
  const cli = await env.cli(['tier', 'add', '--name', 'okay', '--cadence-days', '7x', '--as', 'tester']);
  // The command line refuses a value that is not a whole number before validation runs: its code is `usage`, its exit status 2.
  assert.equal(cli.code, 2);
  assert.equal(JSON.parse(cli.stdout).error.code, 'usage');
  assert.equal(count(env, 'tiers'), before);
  const db = env.openRaw();
  try {
    // SQLite turns the text '7' into the integer 7 before the CHECK runs, so only text that is not a whole number is caught.
    for (const days of ['7x', 7.5]) {
      assert.throws(() => withOp(env.rt, db, () => {
        db.raw.prepare('INSERT INTO tiers(id,name,cadence_days,created_at,updated_at) VALUES(?,?,?,?,?)').run('tier_raw', 'rawone', days, 't', 't');
      }), /CHECK/);
    }
  } finally { db.close(); }
  assert.equal(count(env, 'tiers'), before);
});

test('tier list orders by cadence_days then name and counts people', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('tier add', { name: 'beta', cadence_days: 7 });
  await env.ok('tier add', { name: 'alpha', cadence_days: 7 });
  const p = await env.ok('person add', { name: 'Ada', tier: 'beta' });
  await env.ok('person add', { name: 'Bo', tier: 'beta' });
  await env.ok('person add', { name: 'Cy' });
  const items = (await env.ok('tier list')).items;
  assert.deepEqual(items.map((i: Row) => [i.name, i.cadence_days, i.people]), [['key', 3, 0], ['alpha', 7, 0], ['beta', 7, 2], ['weekly', 7, 0], ['monthly', 30, 0]]);
  assert.deepEqual(Object.keys(items[0]), ['id', 'name', 'cadence_days', 'people', 'created_at', 'updated_at']);
  assert.ok(p.id);
});

test('person tier: set by name, cleared with null, unknown name is not_found, shown as tier and never tier_id', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const company = await env.ok('company add', { name: 'Acme' });
  const added = await env.ok('person add', { name: 'Ada', email: 'ada@x.example', company_id: company.id, tier: 'weekly' });
  assert.equal(added.tier, 'weekly');
  assert.equal('tier_id' in added, false);
  assert.match(raw(env, 'SELECT tier_id FROM people WHERE id = ?', added.id)[0]!.tier_id as string, /^tier_/);
  const weekly = raw(env, "SELECT id FROM tiers WHERE name = 'weekly'")[0]!.id;
  assert.equal(raw(env, 'SELECT tier_id FROM people WHERE id = ?', added.id)[0]!.tier_id, weekly);

  const peopleBefore = count(env, 'people');
  const unknown = await fails(env, 'person add', { name: 'Nope', tier: 'ghost' });
  assert.equal(unknown.code, 'not_found');
  assert.match(unknown.hint, /acrm tier list/);
  assert.equal(count(env, 'people'), peopleBefore);
  assert.equal((await fails(env, 'person update', { id: added.id, tier: 'ghost' })).code, 'not_found');
  assert.equal((await fails(env, 'person list', { tier: 'ghost' })).code, 'not_found');
  assert.equal((await fails(env, 'person upsert', { email: 'new@x.example', name: 'New', tier: 'ghost' })).code, 'not_found');
  assert.equal(count(env, 'people'), peopleBefore);
  // A name no tier could have is refused as malformed, by the rule tier add applies: 1 to 40 of a-z, 0-9 and -.
  for (const bad of ['Weekly', 'weekly ', '', 'a'.repeat(41), 'week_ly']) {
    assert.equal((await fails(env, 'person update', { id: added.id, tier: bad })).code, 'validation', JSON.stringify(bad));
    assert.equal((await fails(env, 'person add', { name: 'Bad', tier: bad })).code, 'validation', JSON.stringify(bad));
    assert.equal((await fails(env, 'person upsert', { email: 'bad@x.example', name: 'Bad', tier: bad })).code, 'validation', JSON.stringify(bad));
  }
  assert.equal(count(env, 'people'), peopleBefore);

  const updated = await env.ok('person update', { id: added.id, tier: 'key' });
  assert.equal(updated.tier, 'key');
  const cleared = await env.ok('person update', { id: added.id, tier: null });
  assert.equal(cleared.tier, null);
  assert.equal('tier_id' in cleared, false);
  assert.equal(raw(env, 'SELECT tier_id FROM people WHERE id = ?', added.id)[0]!.tier_id, null);
  const kept = await env.ok('person update', { id: added.id, title: 'Countess' });
  assert.equal(kept.tier, null);

  const created = await env.ok('person upsert', { email: 'bo@x.example', name: 'Bo', tier: 'monthly' });
  assert.equal(created.created, true);
  assert.equal(created.tier, 'monthly');
  const changed = await env.ok('person upsert', { email: 'bo@x.example', tier: 'key' });
  assert.equal(changed.created, false);
  assert.equal(changed.tier, 'key');
  const same = await env.ok('person upsert', { email: 'bo@x.example', name: 'Bo B' });
  assert.equal(same.tier, 'key');
  const gone = await env.ok('person upsert', { email: 'bo@x.example', tier: null });
  assert.equal(gone.tier, null);
  const made = await env.ok('person upsert', { email: 'cy@x.example', name: 'Cy', tier: null });
  assert.equal(made.tier, null);

  await env.ok('person update', { id: added.id, tier: 'weekly' });
  await env.ok('person update', { id: created.id, tier: 'weekly' });
  const list = await env.ok('person list', { tier: 'weekly' });
  assert.deepEqual(list.items.map((i: Row) => i.id).sort(), [added.id, created.id].sort());
  for (const item of list.items) { assert.equal(item.tier, 'weekly'); assert.equal('tier_id' in item, false); }
  assert.equal((await env.ok('person list', { tier: 'key' })).items.length, 0);
  for (const item of (await env.ok('person list')).items) assert.equal('tier_id' in item, false);

  const got = await env.ok('person get', { id: added.id });
  assert.equal(got.tier, 'weekly');
  assert.equal('tier_id' in got, false);

  const ctxPerson = await env.ok('context', { id: added.id });
  assert.equal(ctxPerson.record.tier, 'weekly');
  assert.equal('tier_id' in ctxPerson.record, false);
  const ctxCompany = await env.ok('context', { id: company.id });
  assert.equal(ctxCompany.people.items[0].tier, 'weekly');
  assert.equal('tier_id' in ctxCompany.people.items[0], false);
  const deal = await env.ok('deal add', { title: 'D', person_id: added.id });
  const ctxDeal = await env.ok('context', { id: deal.id });
  assert.equal(ctxDeal.people.items[0].tier, 'weekly');
  assert.equal('tier_id' in ctxDeal.people.items[0], false);
});

test('reverting tier add removes an unused tier and is refused, changing nothing, while a person holds it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const unused = await env.run('tier add', { name: 'brief', cadence_days: 5 });
  assert.ok(unused.ok);
  await env.ok('audit revert', { op: unused.op }, { reason: 'test' });
  assert.equal(raw(env, "SELECT * FROM tiers WHERE name = 'brief'").length, 0);

  const held = await env.run('tier add', { name: 'held', cadence_days: 9 });
  assert.ok(held.ok);
  const person = await env.ok('person add', { name: 'Ada', tier: 'held' });
  const tiersBefore = raw(env, 'SELECT * FROM tiers');
  const peopleBefore = raw(env, 'SELECT * FROM people');
  const refused = await fails(env, 'audit revert', { op: held.op });
  assert.equal(refused.code, 'conflict');
  assert.deepEqual(raw(env, 'SELECT * FROM tiers'), tiersBefore);
  assert.deepEqual(raw(env, 'SELECT * FROM people'), peopleBefore);
  assert.equal((await env.ok('person get', { id: person.id })).tier, 'held');
  assert.equal((await env.ok('audit verify')).ok, true);
});

test('setup seeds key/3, weekly/7, monthly/30 once; a second setup changes nothing; a version-1 home gets none', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const first = await env.run('setup', { agent_name: 'alpha', harness: 'generic', no_link: true });
  assert.ok(first.ok);
  assert.deepEqual((first as { data: Row }).data.cadence_tiers, ['key', 'weekly', 'monthly']);
  assert.deepEqual(raw(env, 'SELECT name, cadence_days FROM tiers ORDER BY cadence_days'), [{ name: 'key', cadence_days: 3 }, { name: 'weekly', cadence_days: 7 }, { name: 'monthly', cadence_days: 30 }]);
  const second = await env.run('setup', { agent_name: 'alpha', harness: 'generic', no_link: true });
  assert.ok(second.ok);
  assert.deepEqual((second as { data: Row }).data.cadence_tiers, []);
  assert.equal(raw(env, "SELECT change_count FROM audit_op WHERE command = 'setup' ORDER BY seq DESC LIMIT 1")[0]!.change_count, 0);
  // a second agent does not seed again, even after a tier is gone from the list of three
  const third = await env.ok('setup', { agent_name: 'beta', harness: 'generic', no_link: true });
  assert.deepEqual(third.cadence_tiers, []);
  assert.equal(count(env, 'tiers'), 3);

  // a home made by version 1 with an agent already registered gets no tiers when it migrates
  const old = tempRuntime();
  t.after(old.dispose);
  const v1 = openDb(old.rt, { create: true, migrations: [initial] });
  withOp(old.rt, v1, () => {
    v1.raw.prepare("INSERT INTO agents(id,name,kind,role,email_send,disabled,created_at,updated_at) VALUES('agt_old','olda','generic','admin',NULL,0,'t','t')").run();
  });
  v1.close();
  const migrated = openDb(old.rt);
  try { assert.equal(migrated.raw.prepare('SELECT COUNT(*) AS n FROM tiers').get()!.n, 0); } finally { migrated.close(); }
});

test('doctor: cadence is ok after a fresh setup and names the three tier add commands when there are no tiers', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const report = await env.cli(['doctor']);
  const check = (d: { data?: { checks: Row[] }; checks?: Row[] }): Row => (d.data?.checks ?? d.checks)!.find((c) => c.name === 'cadence')!;
  const ok = check(JSON.parse(report.stdout));
  assert.equal(ok.ok, true);
  assert.equal(ok.level, 'warn');
  assert.equal(ok.detail, '3 tiers (key every 3 days, weekly every 7 days, monthly every 30 days); 0 people on the cadence');
  await env.ok('person add', { name: 'Ada', tier: 'key' });
  assert.match(String(check(JSON.parse((await env.cli(['doctor'])).stdout)).detail), /; 1 person on the cadence$/);
  await env.ok('person add', { name: 'Ben', tier: 'key' });
  assert.match(String(check(JSON.parse((await env.cli(['doctor'])).stdout)).detail), /; 2 people on the cadence$/);

  // a home with no tiers table, and one whose tiers table is empty
  const empty = tempRuntime();
  t.after(empty.dispose);
  const v1 = openDb(empty.rt, { create: true, migrations: [initial] });
  try {
    const old = cadenceCheck(empty.rt, v1.raw);
    assert.equal(old.ok, false);
    assert.equal(old.level, 'warn');
    assert.match(old.detail, /^no cadence tiers/);
    const lines = old.fix!.split('; ');
    assert.equal(lines.length, 3);
    assert.match(lines[0]!, / tier add --name key --cadence-days 3 --as <your-name>$/);
    assert.match(lines[1]!, / tier add --name weekly --cadence-days 7 --as <your-name>$/);
    assert.match(lines[2]!, / tier add --name monthly --cadence-days 30 --as <your-name>$/);
  } finally { v1.close(); }
  const v2 = openDb(empty.rt);
  try {
    assert.equal(cadenceCheck(empty.rt, v2.raw).ok, false, 'an empty tiers table is not ok either');
    withOp(empty.rt, v2, () => { v2.raw.prepare('INSERT INTO tiers(id, name, cadence_days, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('tier_one', 'key', 3, 't', 't'); });
    assert.equal(cadenceCheck(empty.rt, v2.raw).detail, '1 tier (key every 3 days); 0 people on the cadence');
  } finally { v2.close(); }
});

test('doctor stays ok when only the cadence check warns', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const v1 = openDb(env.rt, { create: true, migrations: [initial] });
  v1.close();
  const out = JSON.parse((await env.cli(['doctor'])).stdout);
  const checks = (out.data ?? out).checks as Row[];
  const cadence = checks.find((c) => c.name === 'cadence')!;
  assert.equal(cadence.ok, false);
  assert.match(String(cadence.detail), /^no cadence tiers/);
  assert.equal((out.data ?? out).ok, true);
});

test('a write to tiers or people.tier_id outside the pipeline fails', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const person = await env.ok('person add', { name: 'Ada', tier: 'key' });
  const second = rawConnection(env.rt);
  t.after(() => second.close());
  for (const sql of [
    "INSERT INTO tiers(id,name,cadence_days,created_at,updated_at) VALUES('tier_x','x',1,'t','t')",
    "UPDATE tiers SET cadence_days = 99 WHERE name = 'key'",
    "DELETE FROM tiers WHERE name = 'monthly'",
    `UPDATE people SET tier_id = NULL WHERE id = '${person.id}'`,
  ]) assert.throws(() => second.exec(sql), /acrm_op|no operation|outside/i, sql);
  assert.equal(count(env, 'tiers'), 3);
  assert.equal((await env.ok('person get', { id: person.id })).tier, 'key');
});

test('export includes the tiers table', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = join(env.home, 'exports');
  mkdirSync(dir);
  const result = await env.ok('export', { out: join(dir, 'all.jsonl') });
  assert.equal(result.counts.tiers, 3);
  const lines = readFileSync(result.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { table: string; row: Row });
  assert.deepEqual(lines.filter((l) => l.table === 'tiers').map((l) => l.row.name).sort(), ['key', 'monthly', 'weekly']);
});

test('a person\'s tier is cleared on the command line with --tier null', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada', tier: 'key' });
  assert.equal(p.tier, 'key');
  const r = await env.cli(['person', 'update', p.id, '--tier', 'null', '--as', 'tester']);
  const body = JSON.parse(r.stdout);
  assert.equal(body.ok, true, r.stdout);
  assert.equal(body.data.tier, null);
  assert.equal((await env.ok('person get', { id: p.id })).tier, null);
});
