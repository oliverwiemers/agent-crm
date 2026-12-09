import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { verifyChain } from '../src/core/audit.ts';
import { openDb } from '../src/core/db.ts';
import { AcrmError, exitCodeFor } from '../src/core/errors.ts';
import { execute } from '../src/core/pipeline.ts';
import { Registry } from '../src/core/registry.ts';
import type { CommandDef } from '../src/core/registry.ts';
import type { Envelope, Globals } from '../src/core/types.ts';
import { rawConnection, tempRuntime, withOp } from './helpers.ts';

const idArgs = { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false } as const;
const noArgs = { type: 'object', additionalProperties: false } as const;

const insertSuppression = (db: { prepare(sql: string): { run(...a: unknown[]): unknown } }, id: string): void => {
  db.prepare('INSERT INTO suppressions(id,reason,created_at,updated_at) VALUES(?,?,?,?)').run(id, null, 't', 't');
};

const counters = { writeRuns: 0 };

function defs(): CommandDef[] {
  return [
    {
      name: 't write', summary: 'insert a suppression', args: idArgs, kind: 'write', role: 'writer',
      handler(ctx, args) { counters.writeRuns++; insertSuppression(ctx.db, args.id ?? ctx.newId('sup')); return { id: args.id ?? 'generated' }; },
    },
    {
      name: 't read', summary: 'read an object', args: noArgs, kind: 'read', role: 'reader',
      handler: () => ({ id: 'x', a: 1, b: 2 }),
    },
    {
      name: 't list', summary: 'read a list', args: noArgs, kind: 'read', role: 'reader',
      handler: () => ({ items: [{ id: 'x', a: 1, b: 2 }, { id: 'y', a: 3, b: 4 }], next: null }),
    },
    {
      name: 't readwrite', summary: 'a read that tries to write', args: noArgs, kind: 'read', role: 'reader',
      handler(ctx) { insertSuppression(ctx.db, 'sneaky'); return { id: 'sneaky' }; },
    },
    {
      name: 't fail', summary: 'writes then fails', args: noArgs, kind: 'write', role: 'writer',
      handler(ctx) { insertSuppression(ctx.db, 'doomed'); throw new AcrmError('not_found', 'nothing here', 'run `acrm t list`'); },
    },
    {
      name: 't crash', summary: 'throws a plain error', args: noArgs, kind: 'write', role: 'writer',
      handler() { throw new Error('kaput'); },
    },
    {
      name: 't dup', summary: 'violates a unique constraint', args: noArgs, kind: 'write', role: 'writer',
      handler(ctx) { insertSuppression(ctx.db, 'same'); insertSuppression(ctx.db, 'same'); return null; },
    },
    {
      name: 't staged', summary: 'two operations around an effect', kind: 'staged', role: 'writer',
      args: { type: 'object', properties: { outcome: { type: 'string', enum: ['ok', 'fail'] } }, additionalProperties: false },
      stages: {
        begin(ctx, args) { insertSuppression(ctx.db, `begun-${args.outcome}`); return { claimed: true }; },
        async effect(effectRt, _begun, args) {
          // A second connection must be able to complete a write while the effect runs.
          const other = openDb(effectRt);
          try { withOp(effectRt, other, () => insertSuppression(other.raw, `during-${args.outcome}`)); } finally { other.close(); }
          return { sent: true };
        },
        end(ctx, _begun, _effect, args) {
          insertSuppression(ctx.db, `ended-${args.outcome}`);
          return args.outcome === 'fail'
            ? { ok: false, error: new AcrmError('provider_error', 'the provider said no', 'run `acrm t staged` again') }
            : { ok: true, data: { id: 'staged-done' } };
        },
      },
    },
    {
      name: 't secret', summary: 'takes a secret', kind: 'write', role: 'writer', secretArgs: ['token'],
      args: { type: 'object', properties: { token: { type: 'string' } }, additionalProperties: false },
      handler: () => ({ id: 'secret-done' }),
    },
    { name: 't admin', summary: 'admins only', args: noArgs, kind: 'write', role: 'admin', handler: () => ({ id: 'admin-done' }) },
    { name: 't reason', summary: 'needs a reason', args: noArgs, kind: 'write', role: 'writer', requiresReason: true, handler: () => ({ id: 'reason-done' }) },
    { name: 't sensitive', summary: 'needs attestation', args: noArgs, kind: 'write', role: 'writer', sensitive: true, handler: () => ({ id: 'sensitive-done' }) },
    {
      name: 't boot', summary: 'creates the database', args: noArgs, kind: 'write', role: 'none', bootstrap: true,
      handler: (ctx) => ({ id: ctx.actor.id }),
    },
    { name: 't meta', summary: 'needs no database', args: noArgs, kind: 'meta', role: 'none', meta: (m) => ({ commands: m.registry.list().length }) },
  ];
}

function fixture(t: TestContext, opts: { initialised?: boolean } = {}) {
  const { rt, dispose } = tempRuntime();
  rt.env.ACRM_BUSY_TIMEOUT_MS = '100';
  counters.writeRuns = 0;
  if (opts.initialised !== false) {
    const db = openDb(rt, { create: true });
    withOp(rt, db, () => {
      const ins = db.raw.prepare('INSERT INTO agents(id,name,kind,role,email_send,disabled,created_at,updated_at) VALUES(?,?,?,?,NULL,?,?,?)');
      ins.run('agt_w', 'wendy', 'ai', 'writer', 0, 't', 't');
      ins.run('agt_r', 'rita', 'ai', 'reader', 0, 't', 't');
      ins.run('agt_a', 'adam', 'ai', 'admin', 0, 't', 't');
      ins.run('agt_d', 'dina', 'ai', 'writer', 1, 't', 't');
    });
    db.close();
  }
  const registry = new Registry(defs());
  t.after(dispose);
  const run = (command: string, args: Record<string, unknown> = {}, globals: Globals = { as: 'wendy' }): Promise<Envelope> =>
    execute(rt, registry, { command, args, globals, interface: 'cli' });
  const query = <T>(sql: string, ...params: unknown[]): T[] => {
    const c = rawConnection(rt);
    try { return c.prepare(sql).all(...(params as never[])) as unknown as T[]; } finally { c.close(); }
  };
  return { rt, registry, run, query };
}

const failure = (env: Envelope) => {
  assert.equal(env.ok, false);
  return (env as Extract<Envelope, { ok: false }>).error;
};

test('Registry rejects duplicate command names', () => {
  const d: CommandDef = { name: 'a b', summary: 's', args: noArgs, kind: 'read', role: 'reader', handler: () => null };
  assert.throws(() => new Registry([d, d]), /duplicate/);
});

test('write: one ok op with the row changes, envelope carries the op id', async (t) => {
  const f = fixture(t);
  const env = await f.run('t write', { id: 'sup1' });
  assert.equal(env.ok, true);
  assert.deepEqual((env as { data: unknown }).data, { id: 'sup1' });
  const ops = f.query<{ id: string; ok: number; change_count: number; agent_id: string; agent_name: string; result_summary: string; interface: string }>(
    "SELECT * FROM audit_op WHERE command = 't write'");
  assert.equal(ops.length, 1);
  assert.equal(ops[0]!.id, env.op);
  assert.equal(ops[0]!.ok, 1);
  assert.equal(ops[0]!.change_count, 1);
  assert.equal(ops[0]!.agent_id, 'agt_w');
  assert.equal(ops[0]!.agent_name, 'wendy');
  assert.equal(ops[0]!.interface, 'cli');
  assert.deepEqual(JSON.parse(ops[0]!.result_summary), { id: 'sup1' });
  assert.equal(f.query('SELECT * FROM audit_change WHERE op_id = ?', env.op).length, 1);
  const c = rawConnection(f.rt);
  try { assert.equal(verifyChain(c).ok, true); } finally { c.close(); }
});

test('write that throws: rolled back, one failed op with error_code, envelope ok:false', async (t) => {
  const f = fixture(t);
  const env = await f.run('t fail');
  assert.equal(failure(env).code, 'not_found');
  assert.equal(f.query('SELECT * FROM suppressions').length, 0);
  assert.equal(f.query("SELECT * FROM audit_change WHERE tbl = 'suppressions'").length, 0);
  const ops = f.query<{ id: string; ok: number; error_code: string; change_count: number }>("SELECT * FROM audit_op WHERE command = 't fail'");
  assert.equal(ops.length, 1);
  assert.equal(ops[0]!.ok, 0);
  assert.equal(ops[0]!.error_code, 'not_found');
  assert.equal(ops[0]!.change_count, 0);
  assert.equal(env.op, ops[0]!.id);
});

test('read: no chain op, one access_log row, envelope has no op', async (t) => {
  const f = fixture(t);
  const before = f.query('SELECT * FROM audit_op').length;
  const env = await f.run('t read');
  assert.deepEqual(env, { ok: true, data: { id: 'x', a: 1, b: 2 } });
  assert.equal(f.query('SELECT * FROM audit_op').length, before);
  const log = f.query<{ agent_name: string; command: string; result_summary: string; evidence: string }>('SELECT * FROM access_log');
  assert.equal(log.length, 1);
  assert.equal(log[0]!.agent_name, 'wendy');
  assert.equal(log[0]!.command, 't read');
  assert.deepEqual(JSON.parse(log[0]!.result_summary), { id: 'x' });
  assert.equal(typeof JSON.parse(log[0]!.evidence).pid, 'number');
});

test('read: synchronous mode is restored to FULL after the access_log write', async (t) => {
  const f = fixture(t);
  // The pragma is per connection and the pipeline closes its own, so observe it through a spy on a handler's connection.
  let seen: number | null = null;
  const reg = new Registry([{
    name: 't sync', summary: 's', args: noArgs, kind: 'read', role: 'reader',
    handler(ctx) { seen = (ctx.db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous; return null; },
  }]);
  await execute(f.rt, reg, { command: 't sync', args: {}, globals: { as: 'wendy' }, interface: 'cli' });
  assert.equal(seen, 2);
});

test('read handler that tries to write fails with internal and changes nothing', async (t) => {
  const f = fixture(t);
  const env = await f.run('t readwrite');
  assert.equal(failure(env).code, 'internal');
  assert.equal(f.query('SELECT * FROM suppressions').length, 0);
  assert.equal(f.query("SELECT * FROM audit_change WHERE tbl = 'suppressions'").length, 0);
});

test('staged: two ops linked by parent_op; a failed outcome still commits end and returns ok:false', async (t) => {
  const f = fixture(t);
  const okEnv = await f.run('t staged', { outcome: 'ok' });
  assert.equal(okEnv.ok, true);
  let ops = f.query<{ id: string; ok: number; parent_op: string | null; seq: number }>("SELECT * FROM audit_op WHERE command = 't staged' ORDER BY seq");
  assert.equal(ops.length, 2);
  assert.equal(ops[0]!.parent_op, null);
  assert.equal(ops[1]!.parent_op, ops[0]!.id);
  assert.equal(okEnv.op, ops[1]!.id);
  assert.ok(ops.every((o) => o.ok === 1));

  const failEnv = await f.run('t staged', { outcome: 'fail' });
  assert.equal(failure(failEnv).code, 'provider_error');
  ops = f.query("SELECT * FROM audit_op WHERE command = 't staged' ORDER BY seq");
  assert.equal(ops.length, 4);
  assert.equal(ops[3]!.ok, 0);
  assert.equal(ops[3]!.parent_op, ops[2]!.id);
  assert.equal(failEnv.op, ops[3]!.id);
  assert.equal(f.query<{ error_code: string }>('SELECT error_code FROM audit_op WHERE id = ?', ops[3]!.id)[0]!.error_code, 'provider_error');
  // The end stage's row change is committed even though the outcome failed.
  assert.equal(f.query('SELECT * FROM audit_change WHERE op_id = ?', ops[3]!.id).length, 1);
});

test('staged: no transaction is open during effect', async (t) => {
  const f = fixture(t);
  const env = await f.run('t staged', { outcome: 'ok' });
  assert.equal(env.ok, true);
  const ids = f.query<{ id: string }>('SELECT id FROM suppressions ORDER BY id').map((r) => r.id);
  assert.deepEqual(ids, ['begun-ok', 'during-ok', 'ended-ok']);
  // One from the fixture's agent inserts, one from the second connection during the effect.
  assert.equal(f.query("SELECT * FROM audit_op WHERE command = 'test.op'").length, 2);
});

test('I6: no identity -> agent_required, unknown -> unknown_agent, disabled -> agent_disabled; each is a failed op in the chain with evidence', async (t) => {
  const f = fixture(t);
  const none = await f.run('t write', { id: 'a' }, {});
  const unknown = await f.run('t write', { id: 'a' }, { as: 'nobody' });
  const disabled = await f.run('t write', { id: 'a' }, { as: 'dina' });
  assert.equal(failure(none).code, 'agent_required');
  assert.equal(failure(unknown).code, 'unknown_agent');
  assert.equal(failure(disabled).code, 'agent_disabled');
  for (const env of [none, unknown, disabled]) assert.ok(failure(env).hint.length > 0);
  f.rt.env.ACRM_AGENT = 'wendy';
  assert.equal((await f.run('t write', { id: 'a' }, {})).ok, true);
  assert.equal(counters.writeRuns, 1);
  const ops = f.query<{ id: string; ok: number; error_code: string | null; agent_id: string | null; agent_name: string | null; evidence: string }>(
    "SELECT * FROM audit_op WHERE command = 't write' ORDER BY seq");
  assert.deepEqual(ops.map((o) => o.error_code), ['agent_required', 'unknown_agent', 'agent_disabled', null]);
  assert.deepEqual(ops.map((o) => o.id).slice(0, 3), [none.op, unknown.op, disabled.op]);
  assert.deepEqual(ops.slice(0, 3).map((o) => o.agent_id), [null, null, 'agt_d']);
  assert.deepEqual(ops.slice(0, 3).map((o) => o.agent_name), [null, 'nobody', 'dina']);
  for (const o of ops) {
    const ev = JSON.parse(o.evidence);
    assert.equal(ev.pid, process.pid);
    assert.equal(typeof ev.hostname, 'string');
  }
  const c = rawConnection(f.rt);
  try { assert.equal(verifyChain(c).ok, true); } finally { c.close(); }
});

test('role too low -> permission_denied', async (t) => {
  const f = fixture(t);
  assert.equal(failure(await f.run('t admin')).code, 'permission_denied');
  assert.equal(failure(await f.run('t write', { id: 'a' }, { as: 'rita' })).code, 'permission_denied');
  assert.equal((await f.run('t read', {}, { as: 'rita' })).ok, true);
  assert.equal((await f.run('t admin', {}, { as: 'adam' })).ok, true);
  assert.equal(counters.writeRuns, 0);
  const denied = f.query<{ error_code: string; agent_id: string }>("SELECT * FROM audit_op WHERE error_code = 'permission_denied' ORDER BY seq");
  assert.deepEqual(denied.map((o) => o.agent_id), ['agt_w', 'agt_r']);
});

test('validation error lists paths in details', async (t) => {
  const f = fixture(t);
  const err = failure(await f.run('t write', { id: 5, extra: true }));
  assert.equal(err.code, 'validation');
  assert.equal(exitCodeFor(err.code), 2);
  const details = err.details as { path: string; message: string }[];
  assert.deepEqual(details.map((d) => d.path).sort(), ['extra', 'id']);
  assert.equal(f.query("SELECT * FROM audit_op WHERE error_code = 'validation'").length, 1);
});

test('unknown command -> usage, logged as a failed op', async (t) => {
  const f = fixture(t);
  const env = await f.run('nope nope');
  assert.equal(failure(env).code, 'usage');
  assert.equal(f.query("SELECT * FROM audit_op WHERE error_code = 'usage'").length, 1);
});

test('meta command runs without a database and logs nothing', async (t) => {
  const f = fixture(t, { initialised: false });
  const env = await f.run('t meta', {}, {});
  assert.deepEqual(env, { ok: true, data: { commands: defs().length } });
  assert.equal(existsSync(f.rt.paths.dbPath), false);
});

test('reason_required and attestation_required', async (t) => {
  const f = fixture(t);
  assert.equal(failure(await f.run('t reason')).code, 'reason_required');
  assert.equal(failure(await f.run('t sensitive')).code, 'attestation_required');
  const withReason = await f.run('t reason', {}, { as: 'wendy', reason: 'because' });
  const withAttest = await f.run('t sensitive', {}, { as: 'wendy', attestHuman: 'the person said yes', session: 's1' });
  assert.equal(withReason.ok, true);
  assert.equal(withAttest.ok, true);
  const ops = f.query<{ command: string; reason: string | null; attest_human: string | null; session: string | null; ok: number }>(
    "SELECT * FROM audit_op WHERE command IN ('t reason','t sensitive') ORDER BY seq");
  assert.deepEqual(ops.map((o) => o.ok), [0, 0, 1, 1]);
  assert.equal(ops[2]!.reason, 'because');
  assert.equal(ops[3]!.attest_human, 'the person said yes');
  assert.equal(ops[3]!.session, 's1');
});

test('I11: same key and args returns the stored envelope and runs the handler once; same key, different args -> idempotency_conflict', async (t) => {
  const f = fixture(t);
  const g: Globals = { as: 'wendy', idempotencyKey: 'k1' };
  const first = await f.run('t write', { id: 'a' }, g);
  const second = await f.run('t write', { id: 'a' }, g);
  assert.equal(first.ok, true);
  assert.deepEqual(second, first);
  assert.equal(counters.writeRuns, 1);
  assert.equal(f.query('SELECT * FROM suppressions').length, 1);
  const ops = f.query<{ id: string; ok: number; result_summary: string; change_count: number }>("SELECT * FROM audit_op WHERE command = 't write' ORDER BY seq");
  assert.equal(ops.length, 2);
  assert.deepEqual(JSON.parse(ops[1]!.result_summary), { idempotent_replay: true });
  assert.equal(ops[1]!.change_count, 0);
  assert.equal(ops[1]!.ok, 1);
  const conflict = await f.run('t write', { id: 'b' }, g);
  assert.equal(failure(conflict).code, 'idempotency_conflict');
  assert.equal(counters.writeRuns, 1);
});

test('idempotency stores only successes', async (t) => {
  const f = fixture(t);
  const g: Globals = { as: 'wendy', idempotencyKey: 'k2' };
  assert.equal((await f.run('t fail', {}, g)).ok, false);
  assert.equal(f.query('SELECT * FROM idempotency').length, 0);
});

test('secret args are redacted in audit_op.args', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run('t secret', { token: 'hunter2' })).ok, true);
  assert.equal((await f.run('t secret', { token: 5 })).ok, false);
  const rows = f.query<{ args: string }>("SELECT args FROM audit_op WHERE command = 't secret' ORDER BY seq");
  assert.deepEqual(JSON.parse(rows[0]!.args), { token: '[redacted]' });
  assert.deepEqual(JSON.parse(rows[1]!.args), { token: '[redacted]' });
  assert.equal(JSON.stringify(f.query('SELECT * FROM audit_op')).includes('hunter2'), false);
});

test('fields projection on objects and on items', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.run('t read', {}, { as: 'wendy', fields: ['id', 'b'] }), { ok: true, data: { id: 'x', b: 2 } });
  assert.deepEqual(await f.run('t list', {}, { as: 'wendy', fields: ['a'] }), { ok: true, data: { items: [{ a: 1 }, { a: 3 }], next: null } });
});

test('uncaught exception -> internal, exit-code family 1, no stack in the envelope', async (t) => {
  const f = fixture(t);
  const env = await f.run('t crash');
  const err = failure(env);
  assert.equal(err.code, 'internal');
  assert.equal(exitCodeFor(err.code), 1);
  assert.equal(err.message, 'kaput');
  assert.equal(JSON.stringify(env).includes('pipeline.test'), false);
  assert.equal(f.query<{ error_code: string }>('SELECT error_code FROM audit_op WHERE id = ?', env.op)[0]!.error_code, 'internal');
});

test('a UNIQUE violation becomes conflict', async (t) => {
  const f = fixture(t);
  const err = failure(await f.run('t dup'));
  assert.equal(err.code, 'conflict');
  assert.ok(err.hint.length > 0);
  assert.equal(f.query('SELECT * FROM suppressions').length, 0);
});

test('not_initialized before setup; bootstrap command creates the database', async (t) => {
  const f = fixture(t, { initialised: false });
  const err = failure(await f.run('t write', { id: 'a' }));
  assert.equal(err.code, 'not_initialized');
  assert.equal(existsSync(f.rt.paths.dbPath), false);
  const env = await f.run('t boot', {}, {});
  assert.deepEqual(env.ok && env.data, { id: 'agt_system' });
  assert.equal(existsSync(f.rt.paths.dbPath), true);
  const ops = f.query<{ command: string; agent_id: string; ok: number }>("SELECT * FROM audit_op WHERE command = 't boot'");
  assert.deepEqual(ops.map((o) => [o.command, o.agent_id, o.ok]), [['t boot', 'agt_system', 1]]);
});

test('access_log rows older than the retention are pruned', async (t) => {
  const f = fixture(t);
  const c = rawConnection(f.rt);
  try {
    const ins = c.prepare("INSERT INTO access_log(ts, command) VALUES(?, 'old')");
    ins.run('2025-06-01T00:00:00.000Z');
    ins.run('2025-12-31T00:00:00.000Z');
  } finally { c.close(); }
  await f.run('t read');
  const left = f.query<{ ts: string; command: string }>('SELECT ts, command FROM access_log ORDER BY id');
  assert.deepEqual(left.map((r) => r.command), ['old', 't read']);
  assert.equal(left[0]!.ts, '2025-12-31T00:00:00.000Z');
});

test('evidence never contains values outside the allowlist', async (t) => {
  const f = fixture(t);
  f.rt.env.SECRET_TOKEN = 'abc-secret-value';
  f.rt.env.CLAUDECODE = '1';
  await f.run('t write', { id: 'a' });
  await f.run('t read');
  await f.run('t write', { id: 'a' }, {});
  await f.run('t crash');
  const all = JSON.stringify([...f.query<{ evidence: string }>('SELECT evidence FROM audit_op'), ...f.query<{ evidence: string }>('SELECT evidence FROM access_log')]);
  assert.equal(all.includes('abc-secret-value'), false);
  const ev = JSON.parse(f.query<{ evidence: string }>("SELECT evidence FROM audit_op WHERE command = 't write' LIMIT 1")[0]!.evidence);
  assert.equal(ev.harness.CLAUDECODE, '1');
  assert.equal(ev.harness.SECRET_TOKEN, undefined);
  assert.equal(typeof ev.acrm_version, 'string');
  assert.equal(typeof ev.node, 'string');
});

test('database locked by another connection past the busy timeout -> conflict with a retry hint', async (t) => {
  const f = fixture(t);
  const other = rawConnection(f.rt);
  other.exec('BEGIN IMMEDIATE');
  try {
    const err = failure(await f.run('t write', { id: 'a' }));
    assert.equal(err.code, 'conflict');
    assert.equal(err.hint, 'retry in a moment');
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
  assert.equal(f.query('SELECT * FROM suppressions').length, 0);
});
