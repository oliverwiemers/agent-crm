import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { buildRegistry } from '../src/commands/index.ts';
import { openDb } from '../src/core/db.ts';
import { MIGRATIONS } from '../src/core/migrations.ts';
import { initial } from '../src/core/schema/001_initial.ts';
import { shellWord } from '../src/core/shell.ts';
import { Registry } from '../src/core/registry.ts';
import type { CommandDef } from '../src/core/registry.ts';
import { expectedTriggers, regenerateTriggers, triggerProblems } from '../src/core/triggers.ts';
import { makeEnv, rawConnection, tempRuntime } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const MISMATCH = 'the database triggers do not match this version of acrm; do not write; restore from backup or upgrade';

interface Check { name: string; ok: boolean; level: string; detail: string; fix: string | null }
async function doctor(env: TestEnv): Promise<{ ok: boolean; by: Record<string, Check> }> {
  const res = await env.cli(['doctor']);
  const body = JSON.parse(res.stdout) as { data: { ok: boolean; checks: Check[] } };
  return { ok: body.data.ok, by: Object.fromEntries(body.data.checks.map((c) => [c.name, c])) };
}

const count = (raw: DatabaseSync, table: string): number => (raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const sqlOf = (raw: DatabaseSync, name: string): string => (raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as { sql: string }).sql;

/** Drops a trigger and creates it again with one character of its text changed. */
function rewrite(raw: DatabaseSync, name: string, from: string, to: string): void {
  const sql = sqlOf(raw, name);
  assert.ok(sql.includes(from), `${name} contains ${from}`);
  raw.exec(`DROP TRIGGER "${name}"`);
  raw.exec(sql.replace(from, to));
}

function failure(env: unknown): { code: string; message: string; hint: string; details?: Record<string, unknown> } {
  const e = env as { ok: boolean; error: { code: string; message: string; hint: string; details?: Record<string, unknown> } };
  assert.equal(e.ok, false, JSON.stringify(env));
  return e.error;
}

test('a fresh database, one migrated from version 1, and one without FTS5 (ACRM_NO_FTS=1) all have no trigger problems', () => {
  const fresh = tempRuntime();
  const old = tempRuntime();
  const plain = makeEnv({ setup: false, env: { ACRM_NO_FTS: '1' } });
  try {
    const a = openDb(fresh.rt, { create: true });
    assert.deepEqual(triggerProblems(a.raw), []);
    a.close();

    const v1 = openDb(old.rt, { create: true, migrations: [initial] });
    assert.equal(v1.schemaVersion(), 1);
    v1.close();
    const b = openDb(old.rt);
    assert.equal(b.schemaVersion(), Math.max(...MIGRATIONS.map((m) => m.version)));
    assert.deepEqual(triggerProblems(b.raw), []);
    b.close();

    const c = openDb(plain.rt, { create: true });
    assert.equal(c.fts, false);
    assert.deepEqual(triggerProblems(c.raw), []);
    c.close();
  } finally { fresh.dispose(); old.dispose(); plain.dispose(); }
});

test('one changed byte in a trigger: doctor fails and a write is refused', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Ada' });
  const raw = rawConnection(env.rt);
  const ops = count(raw, 'audit_op');
  const people = count(raw, 'people');
  rewrite(raw, 'acrm_audit_people_ins', "'insert'", "'inserT'");

  const d = await doctor(env);
  assert.equal(d.ok, false);
  assert.equal(d.by.triggers!.ok, false);
  assert.equal(d.by.triggers!.level, 'error');
  assert.ok(d.by.triggers!.fix!.includes(MISMATCH), d.by.triggers!.fix!);
  assert.match(d.by.triggers!.detail, /rewritten: acrm_audit_people_ins/);
  assert.ok(d.by.triggers!.fix!.includes('pull --ff-only'), d.by.triggers!.fix!);
  assert.ok(!d.by.triggers!.fix!.includes('the command that failed'), d.by.triggers!.fix!);
  assert.ok(d.by.triggers!.fix!.endsWith('then run `' + `${env.rt.paths.appDir}/bin/acrm doctor` + '` again'), d.by.triggers!.fix!);

  const refused = await env.run('person add', { name: 'Grace' });
  const err = failure(refused);
  assert.equal(err.code, 'conflict');
  assert.equal(err.message, 'the database triggers do not match this version of acrm');
  assert.ok(err.hint.startsWith(MISMATCH), err.hint);
  assert.deepEqual(err.details, { reason: 'trigger_mismatch', problems: ['rewritten: acrm_audit_people_ins'], count: 1 });
  assert.equal('op' in refused, false);
  assert.equal(count(raw, 'audit_op'), ops);
  assert.equal(count(raw, 'people'), people);

  assert.equal((await env.ok('person list')).items.length, 1);
  assert.equal((await env.ok('audit verify')).ok, true);
  raw.close();
});

test('a dropped trigger is reported as missing, an added one as extra, a rewritten append-only guard as rewritten', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Ada' });
  const raw = rawConnection(env.rt);
  const ops = count(raw, 'audit_op');
  const refused = async (): Promise<Record<string, unknown>> => {
    const answer = await env.run('person add', { name: 'Grace' });
    const err = failure(answer);
    assert.equal(err.details!.reason, 'trigger_mismatch');
    assert.equal('op' in answer, false);
    assert.equal(count(raw, 'audit_op'), ops);
    return err.details!;
  };

  const dropped = sqlOf(raw, 'acrm_audit_people_del');
  raw.exec('DROP TRIGGER acrm_audit_people_del');
  assert.deepEqual((await refused()).problems, ['missing: acrm_audit_people_del']);
  raw.exec(dropped);
  assert.deepEqual(triggerProblems(raw), []);

  raw.exec('CREATE TRIGGER some_tool_trigger AFTER INSERT ON people BEGIN SELECT 1; END');
  assert.deepEqual((await refused()).problems, ['extra: some_tool_trigger']);
  assert.match((await doctor(env)).by.triggers!.detail, /extra: some_tool_trigger/);
  raw.exec('DROP TRIGGER some_tool_trigger');

  rewrite(raw, 'acrm_audit_op_upd', "'audit log is append-only'", "'audit log is append-only!'");
  assert.deepEqual((await refused()).problems, ['rewritten: acrm_audit_op_upd']);
  raw.close();
});

test('a refused command of another kind (a validation error, a permission refusal, an unknown agent, a failed read) appends nothing while the triggers mismatch', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Ada' });
  await env.ok('agent register', { name: 'rita', kind: 'generic', role: 'reader' });
  const raw = rawConnection(env.rt);
  rewrite(raw, 'acrm_audit_people_upd', "'update'", "'updatf'");
  const ops = count(raw, 'audit_op');
  const reads = count(raw, 'access_log');

  const denied = await env.run('person add', { name: 'Y' }, { as: 'rita' });
  assert.equal(failure(denied).code, 'permission_denied');
  assert.equal('op' in denied, false);
  const missing = await env.run('person get', { id: 'per_nobody' });
  assert.equal(failure(missing).code, 'not_found');
  assert.equal('op' in missing, false);
  assert.equal(count(raw, 'access_log'), reads, 'a failed read is not in the read log either');
  await env.ok('person list');
  assert.equal(count(raw, 'access_log'), reads + 1, 'a read that answered is in the read log, as always');

  const invalid = await env.run('person add', {});
  assert.equal(failure(invalid).code, 'validation');
  assert.equal('op' in invalid, false);
  const stranger = await env.run('person add', { name: 'X' }, { as: 'nobody' });
  assert.equal(failure(stranger).code, 'unknown_agent');
  assert.equal('op' in stranger, false);
  const unknown = await env.run('no such command', {});
  assert.equal('op' in unknown, false);
  assert.equal(count(raw, 'audit_op'), ops);
  raw.close();
});

test('I21 (the exception): the second stage of a staged command is still recorded when the triggers change during its effect', async (t) => {
  let dropTrigger: () => void = () => {};
  const staged: CommandDef = {
    name: 'fake stage', summary: 'staged fake', kind: 'staged', role: 'writer', args: { type: 'object', additionalProperties: false },
    stages: {
      begin: () => ({}),
      effect: async () => { dropTrigger(); return null; },
      end: () => ({ ok: true, data: {} }),
    },
  };
  const env = makeEnv({ registry: new Registry([...buildRegistry().list(), staged]) });
  t.after(env.dispose);
  await env.ok('agent whoami');
  const raw = rawConnection(env.rt);
  dropTrigger = () => raw.exec('DROP TRIGGER acrm_audit_people_del');

  const answer = await env.run('fake stage', {}) as { ok: boolean; op?: string };
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const second = raw.prepare('SELECT parent_op FROM audit_op WHERE id = ?').get(answer.op!) as { parent_op: string | null };
  assert.ok(second.parent_op !== null, 'the result operation is in the chain with its parent');
  assert.deepEqual(triggerProblems(raw), ['missing: acrm_audit_people_del']);
  assert.equal(failure(await env.run('person add', { name: 'Ada' })).details!.reason, 'trigger_mismatch');
  raw.close();
});

test('regenerating the triggers makes writes work again', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const raw = rawConnection(env.rt);
  raw.exec('DROP TRIGGER acrm_audit_people_ins');
  assert.equal(failure(await env.run('person add', { name: 'Ada' })).code, 'conflict');
  regenerateTriggers(raw);
  assert.deepEqual(triggerProblems(raw), []);
  raw.close();
  const added = await env.run('person add', { name: 'Ada' });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal((await doctor(env)).by.triggers!.ok, true);
});

test('doctor: the triggers check passes on a healthy database and says how many triggers match', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const d = await doctor(env);
  assert.equal(d.by.triggers!.ok, true);
  assert.match(d.by.triggers!.detail, /^\d+ triggers match this version$/);
});

test('doctor: a database older than the code is not compared', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const v1 = openDb(env.rt, { create: true, migrations: [initial] });
  v1.close();
  const d = await doctor(env);
  assert.equal(d.by.triggers!.ok, true);
  assert.equal(d.by.triggers!.detail, 'not compared: the next command migrates the database and regenerates the triggers');
});

const KEPT = ['audit_op', 'audit_change', 'idempotency', 'agents'] as const;
const counts = (raw: DatabaseSync): number[] => KEPT.map((t) => count(raw, t));
const files = (dir: string): string[] => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((f) => !f.startsWith('crm.db')).sort() : []);

test('a write with an idempotency key, a batch, the first stage of backup and a setup for a new agent are refused and leave every table and file as it was', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Ada' });
  const raw = rawConnection(env.rt);
  rewrite(raw, 'acrm_audit_people_ins', "'insert'", "'inserT'");
  const before = counts(raw);
  const treeBefore = files(dirname(env.home));
  const refusals = [
    await env.run('person add', { name: 'Grace' }, { idempotencyKey: 'key-1' }),
    await env.run('batch', { commands: [{ command: 'person add', args: { name: 'B1' } }, { command: 'person add', args: { name: 'B2' } }] }, { reason: 'test' }),
    await env.run('backup', {}),
    await env.run('setup', { agent_name: 'newcomer', harness: 'generic' }),
  ];
  for (const answer of refusals) {
    const err = failure(answer);
    assert.equal(err.code, 'conflict', JSON.stringify(answer));
    assert.equal(err.details!.reason, 'trigger_mismatch');
    assert.equal('op' in answer, false);
  }
  assert.deepEqual(counts(raw), before, 'audit_op, audit_change, idempotency and agents are unchanged');
  assert.deepEqual(files(dirname(env.home)), treeBefore, 'no backup file and no skill file was written');
  raw.close();
});

test('a table that a tool added is reported as unexpected, with or without an id column; writes are refused and reads answer', async (t) => {
  for (const shape of ['id TEXT PRIMARY KEY, note TEXT', 'note TEXT']) {
    const env = makeEnv();
    t.after(env.dispose);
    await env.ok('person add', { name: 'Ada' });
    const raw = rawConnection(env.rt);
    raw.exec(`CREATE TABLE tool_notes (${shape})`);
    assert.deepEqual(triggerProblems(raw), ['unexpected table: tool_notes'], shape);
    const d = await doctor(env);
    assert.equal(d.by.triggers!.ok, false, shape);
    assert.match(d.by.triggers!.detail, /unexpected table: tool_notes/);
    const err = failure(await env.run('person add', { name: 'Grace' }));
    assert.equal(err.code, 'conflict');
    assert.equal(err.details!.reason, 'trigger_mismatch');
    assert.deepEqual(err.details!.problems, ['unexpected table: tool_notes']);
    assert.equal((await env.ok('person list')).items.length, 1);
    raw.close();
  }
});

test('the what-to-do text says to check a restored copy with doctor and to try an older backup', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const raw = rawConnection(env.rt);
  raw.exec('DROP TRIGGER acrm_audit_people_ins');
  raw.close();
  const fix = (await doctor(env)).by.triggers!.fix!;
  assert.ok(fix.startsWith(MISMATCH), fix);
  assert.match(fix, /doctor.* on a restored copy before writing to it/);
  assert.match(fix, /older backup/);
});

test('the refusal and the doctor fix name the upgrade by hand for this home\'s app directory, and say that acrm update is refused as well', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = join(env.home, 'the app');
  const raw = rawConnection(env.rt);
  raw.exec('DROP TRIGGER acrm_audit_people_ins');
  raw.close();
  const pull = `git -C ${shellWord(env.rt.paths.appDir)} pull --ff-only`;
  const refused = /`acrm update --attest-human "<the person's words>"` is refused as well/;
  const err = failure(await env.run('person add', { name: 'Ada' }));
  assert.ok(err.hint.startsWith(MISMATCH), err.hint);
  assert.ok(err.hint.includes(pull), err.hint);
  assert.match(err.hint, refused);
  const fix = (await doctor(env)).by.triggers!.fix!;
  assert.ok(fix.includes(pull), fix);
  assert.match(fix, refused);
});

// A change here means every existing database will refuse writes until a migration regenerates its triggers,
// so add a migration with a schema step and then update this constant.
test('the generated trigger SQL has not changed without a migration', () => {
  const t = tempRuntime();
  try {
    const db = openDb(t.rt, { create: true });
    const hash = (raw: DatabaseSync): string => createHash('sha256').update(expectedTriggers(raw).map((x) => x.sql).join('\n')).digest('hex');
    const digest = hash(db.raw);
    db.close();
    const old = tempRuntime();
    try {
      openDb(old.rt, { create: true, migrations: [initial] }).close();
      const migrated = openDb(old.rt);
      assert.equal(hash(migrated.raw), digest, 'a database migrated from version 1 generates the same triggers');
      migrated.close();
    } finally { old.dispose(); }
    // Migration 003 added agents.key_hash, 004 agents.scope, 005 agents.limits, 006 the external marks, 007 tasks.repeat and next_task_id, 008 the email_templates table, 009 the inbound email columns, 010 the custom_fields table, 011 the stakeholders and relations tables, 012 the erasures and audit_redaction tables and the redaction-aware log guards, 013 companies.parent_id, 014 the views table, 015 the pipelines table and deals.pipeline_id, 016 the products and line_items tables, 017 the automations table.
    assert.equal(digest, '5b0499d9862016b8901c34fe32a59bb951833e7a14fe2fdeb63239a7b082b86a');
  } finally { t.dispose(); }
});
