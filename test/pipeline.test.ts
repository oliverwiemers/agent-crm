import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../src/core/audit.ts';
import { openDb } from '../src/core/db.ts';
import { canonicalJson, sha256Hex } from '../src/core/json.ts';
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
const hooks: { writeHook?: () => void; effectHook?: () => Promise<void>; afterEffect?: () => void; effectRuns: number; beginRuns: number; effectThrows: boolean; endThrows: boolean } =
  { effectRuns: 0, beginRuns: 0, effectThrows: false, endThrows: false };

function defs(): CommandDef[] {
  return [
    {
      name: 't write', summary: 'insert a suppression', args: idArgs, kind: 'write', role: 'writer',
      handler(ctx, args) { counters.writeRuns++; hooks.writeHook?.(); insertSuppression(ctx.db, args.id ?? ctx.newId('sup')); return { id: args.id ?? 'generated' }; },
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
        begin(ctx, args) { hooks.beginRuns++; insertSuppression(ctx.db, `begun-${args.outcome ?? 'ok'}-${hooks.beginRuns}`); return { claimed: true }; },
        async effect(effectRt, _begun, args) {
          hooks.effectRuns++;
          await hooks.effectHook?.();
          if (hooks.effectThrows) throw new Error('network died');
          // A second connection must be able to complete a write while the effect runs.
          const other = openDb(effectRt);
          try { withOp(effectRt, other, () => insertSuppression(other.raw, `during-${args.outcome ?? 'ok'}-${hooks.beginRuns}`)); } finally { other.close(); }
          hooks.afterEffect?.();
          return { sent: true };
        },
        end(ctx, _begun, _effect, args) {
          insertSuppression(ctx.db, `ended-${args.outcome ?? 'ok'}-${hooks.beginRuns}`);
          if (hooks.endThrows) throw new Error('end blew up');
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
    {
      name: 't readsecret', summary: 'a read with a secret arg', kind: 'read', role: 'reader', secretArgs: ['token'],
      args: { type: 'object', properties: { token: { type: 'string' } }, additionalProperties: false },
      handler: () => ({ id: 'rs' }),
    },
    { name: 't readmeta', summary: 'a read that writes an unaudited table', args: noArgs, kind: 'read', role: 'reader', handler(ctx) { ctx.db.exec("INSERT INTO meta(key,value) VALUES('k','v')"); return null; } },
    { name: 't admin', summary: 'admins only', args: noArgs, kind: 'write', role: 'admin', handler: () => ({ id: 'admin-done' }) },
    { name: 't reason', summary: 'needs a reason', args: noArgs, kind: 'write', role: 'writer', requiresReason: true, handler: () => ({ id: 'reason-done' }) },
    { name: 't sensitive', summary: 'needs attestation', args: noArgs, kind: 'write', role: 'writer', sensitive: true, handler: () => ({ id: 'sensitive-done' }) },
    {
      name: 't boot', summary: 'creates the database', args: noArgs, kind: 'write', role: 'none', bootstrap: true,
      handler: (ctx) => ({ id: ctx.actor.id }),
    },
    { name: 't meta', summary: 'needs no database', args: noArgs, kind: 'meta', role: 'none', meta: (m) => ({ commands: m.registry.list().length }) },
    // Each records what its handler was given as the attestation.
    { name: 't seen', summary: 'an ordinary write', args: noArgs, kind: 'write', role: 'writer', handler(ctx) { seen.push(['t seen', ctx.globals.attestHuman]); return null; } },
    { name: 't seenread', summary: 'an ordinary read', args: noArgs, kind: 'read', role: 'reader', handler(ctx) { seen.push(['t seenread', ctx.globals.attestHuman]); return null; } },
    { name: 't seensensitive', summary: 'a sensitive write', args: noArgs, kind: 'write', role: 'writer', sensitive: true, handler(ctx) { seen.push(['t seensensitive', ctx.globals.attestHuman]); return null; } },
    {
      name: 't seensend', summary: 'a send', args: noArgs, kind: 'staged', role: 'writer', sends: true,
      stages: {
        begin(ctx) { seen.push(['t seensend', ctx.globals.attestHuman]); return {}; },
        effect: async () => ({}),
        end(ctx) { seen.push(['t seensend', ctx.globals.attestHuman]); return { ok: true, data: null }; },
      },
    },
  ];
}

const seen: [string, string | undefined][] = [];

function fixture(t: TestContext, opts: { initialised?: boolean } = {}) {
  const { rt, dispose } = tempRuntime();
  rt.env.ACRM_BUSY_TIMEOUT_MS = '100';
  counters.writeRuns = 0;
  Object.assign(hooks, { writeHook: undefined, effectHook: undefined, afterEffect: undefined, effectRuns: 0, beginRuns: 0, effectThrows: false, endThrows: false });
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

test('read: synchronous is NORMAL only around the access_log insert and FULL afterwards; writes never touch it', async (t) => {
  const f = fixture(t);
  const log: string[] = [];
  const proto = DatabaseSync.prototype;
  const exec = proto.exec;
  const prepare = proto.prepare;
  t.mock.method(proto, 'exec', function (this: DatabaseSync, sql: string) {
    if (/^PRAGMA synchronous/.test(sql)) log.push(sql.replace('PRAGMA synchronous = ', 'sync '));
    return exec.call(this, sql);
  });
  t.mock.method(proto, 'prepare', function (this: DatabaseSync, sql: string) {
    if (/^INSERT INTO access_log/.test(sql)) log.push('insert access_log');
    return prepare.call(this, sql);
  });
  await f.run('t read');
  await f.run('t read');
  assert.deepEqual(log, ['sync FULL', 'sync NORMAL', 'insert access_log', 'sync FULL', 'sync FULL', 'sync NORMAL', 'insert access_log', 'sync FULL']);
  log.length = 0;
  await f.run('t write', { id: 'w' });
  assert.deepEqual(log, ['sync FULL']);
});

test('read handler writing to an unaudited table fails (query_only)', async (t) => {
  const f = fixture(t);
  assert.equal(failure(await f.run('t readmeta')).code, 'internal');
  assert.equal(f.query('SELECT * FROM meta WHERE key = ?', 'k').length, 0);
  // The read connection is writable again for the access_log insert afterwards.
  assert.equal((await f.run('t read')).ok, true);
  assert.equal(f.query('SELECT * FROM access_log').length, 1);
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
  assert.deepEqual(ids, ['begun-ok-1', 'during-ok-1', 'ended-ok-1']);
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
  assert.deepEqual(await f.run('t read', {}, { as: 'wendy', fields: ['constructor', 'toString'] }), { ok: true, data: {} });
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

const g = (key: string): Globals => ({ as: 'wendy', idempotencyKey: key });
const dumpAll = (f: ReturnType<typeof fixture>): string => JSON.stringify(
  ['audit_op', 'audit_change', 'access_log', 'idempotency'].map((tbl) => f.query(`SELECT * FROM ${tbl}`)));

test('staged idempotency: replay after success returns the stored envelope and runs effect once', async (t) => {
  const f = fixture(t);
  const first = await f.run('t staged', { outcome: 'ok' }, g('sk1'));
  const second = await f.run('t staged', { outcome: 'ok' }, g('sk1'));
  assert.equal(first.ok, true);
  assert.deepEqual(second, first);
  assert.equal(hooks.effectRuns, 1);
  const ops = f.query<{ result_summary: string; change_count: number }>("SELECT * FROM audit_op WHERE command = 't staged' ORDER BY seq");
  assert.equal(ops.length, 3);
  assert.deepEqual(JSON.parse(ops[2]!.result_summary), { idempotent_replay: true });
  assert.equal(ops[2]!.change_count, 0);
  assert.equal(failure(await f.run('t staged', { outcome: 'fail' }, g('sk1'))).code, 'idempotency_conflict');
});

test('staged idempotency: a second call with the same key while the first is inside effect gets conflict', async (t) => {
  const f = fixture(t);
  let inner: Envelope | null = null;
  hooks.effectHook = async () => { if (inner === null) inner = await f.run('t staged', { outcome: 'ok' }, g('sk2')); };
  const outer = await f.run('t staged', { outcome: 'ok' }, g('sk2'));
  assert.equal(outer.ok, true);
  const err = failure(inner!);
  assert.equal(err.code, 'conflict');
  assert.match(err.hint, /not finished or its outcome is unknown/);
  assert.match(err.hint, /new --idempotency-key/);
  assert.equal(hooks.effectRuns, 1);
  assert.equal(f.query('SELECT * FROM suppressions').length, 3);
});

test('staged idempotency: after a failed outcome the same key runs again', async (t) => {
  const f = fixture(t);
  assert.equal(failure(await f.run('t staged', { outcome: 'fail' }, g('sk3'))).code, 'provider_error');
  assert.equal(f.query('SELECT * FROM idempotency').length, 0);
  assert.equal(failure(await f.run('t staged', { outcome: 'fail' }, g('sk3'))).code, 'provider_error');
  assert.equal(hooks.effectRuns, 2);
});

test('staged idempotency: if begin throws no marker is left', async (t) => {
  const f = fixture(t);
  const reg = new Registry([{
    name: 't badbegin', summary: 's', args: noArgs, kind: 'staged', role: 'writer',
    stages: { begin() { throw new AcrmError('not_found', 'no', 'x'); }, effect: async () => null, end: () => ({ ok: true, data: null }) },
  }]);
  const env = await execute(f.rt, reg, { command: 't badbegin', args: {}, globals: g('sk4'), interface: 'cli' });
  assert.equal(failure(env).code, 'not_found');
  assert.equal(f.query('SELECT * FROM idempotency').length, 0);
});

test('refusesIdempotencyKey: a key is refused with usage before begin runs and before anything is stored; without a key the command runs', async (t) => {
  const f = fixture(t);
  let begins = 0;
  const reg = new Registry([{
    name: 't signin', summary: 's', args: noArgs, kind: 'staged', role: 'writer', refusesIdempotencyKey: true,
    stages: { begin() { begins++; return {}; }, effect: async () => null, end: () => ({ ok: true, data: { authorize_url: 'https://x.test/?state=s3cr3t' } }) },
  }]);
  const env = await execute(f.rt, reg, { command: 't signin', args: {}, globals: g('sk9'), interface: 'cli' });
  const err = failure(env);
  assert.equal(err.code, 'usage');
  assert.match(err.hint, /--idempotency-key/);
  assert.equal(begins, 0);
  assert.equal(f.query('SELECT * FROM idempotency').length, 0);
  const ok = await execute(f.rt, reg, { command: 't signin', args: {}, globals: { as: 'wendy' }, interface: 'cli' });
  assert.equal(ok.ok, true);
  assert.equal(begins, 1);
  assert.ok(!dumpAll(f).includes('s3cr3t'));
});

test('staged: effect throws -> failed op with parent_op, begin rows kept, marker stays', async (t) => {
  const f = fixture(t);
  hooks.effectThrows = true;
  const env = await f.run('t staged', { outcome: 'ok' }, g('sk5'));
  assert.equal(failure(env).code, 'internal');
  assert.equal(failure(env).message, 'network died');
  const ops = f.query<{ id: string; ok: number; parent_op: string | null; error_code: string | null }>("SELECT * FROM audit_op WHERE command = 't staged' ORDER BY seq");
  assert.equal(ops.length, 2);
  assert.equal(ops[0]!.ok, 1);
  assert.equal(ops[1]!.ok, 0);
  assert.equal(ops[1]!.parent_op, ops[0]!.id);
  assert.equal(env.op, ops[1]!.id);
  assert.deepEqual(f.query<{ id: string }>('SELECT id FROM suppressions').map((r) => r.id), ['begun-ok-1']);
  const again = failure(await f.run('t staged', { outcome: 'ok' }, g('sk5')));
  assert.equal(again.code, 'conflict');
  assert.equal(hooks.effectRuns, 1);
});

test('staged: end throws -> failed op with parent_op, end rows rolled back', async (t) => {
  const f = fixture(t);
  hooks.endThrows = true;
  const env = await f.run('t staged', { outcome: 'ok' });
  assert.equal(failure(env).message, 'end blew up');
  const ops = f.query<{ id: string; ok: number; parent_op: string | null }>("SELECT * FROM audit_op WHERE command = 't staged' ORDER BY seq");
  assert.equal(ops.length, 2);
  assert.equal(ops[1]!.ok, 0);
  assert.equal(ops[1]!.parent_op, ops[0]!.id);
  assert.deepEqual(f.query<{ id: string }>('SELECT id FROM suppressions ORDER BY id').map((r) => r.id), ['begun-ok-1', 'during-ok-1']);
});

test('write idempotency: two same-key writes run the handler once; the second gets the stored envelope', async (t) => {
  const f = fixture(t);
  const [a, b] = await Promise.all([f.run('t write', { id: 'a' }, g('wk1')), f.run('t write', { id: 'a' }, g('wk1'))]);
  assert.equal(a.ok, true);
  assert.deepEqual(b, a);
  assert.equal(counters.writeRuns, 1);
});

test('write idempotency: a same-key call arriving while the first holds the write lock gets a retry conflict, never the UNIQUE hint, and is not logged', async (t) => {
  const f = fixture(t);
  let inner: Promise<Envelope> | null = null;
  hooks.writeHook = () => { if (inner === null) inner = f.run('t write', { id: 'a' }, g('wk2')); };
  const outer = await f.run('t write', { id: 'a' }, g('wk2'));
  assert.equal(outer.ok, true);
  const err = failure(await inner!);
  assert.equal(err.code, 'conflict');
  assert.equal(err.hint, 'retry in a moment');
  assert.equal(counters.writeRuns, 1);
  assert.equal(f.query("SELECT * FROM audit_op WHERE error_code = 'conflict'").length, 0);
  // A retry now replays the stored envelope.
  assert.deepEqual(await f.run('t write', { id: 'a' }, g('wk2')), outer);
});

test('refusals never store unvalidated values: unknown command with a secret arg', async (t) => {
  const f = fixture(t);
  const env = await f.run('account conect', { client_secret: 'S3CRET', client_id: 'x' });
  assert.equal(failure(env).code, 'usage');
  assert.equal(dumpAll(f).includes('S3CRET'), false);
  const row = f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', env.op)[0]!;
  assert.deepEqual(JSON.parse(row.args), { _arg_names: ['client_id', 'client_secret'] });
});

test('refusals never store unvalidated values: misspelled secret arg name on a known command', async (t) => {
  const f = fixture(t);
  const env = await f.run('t secret', { tokne: 'S3CRET' });
  assert.equal(failure(env).code, 'validation');
  assert.equal(dumpAll(f).includes('S3CRET'), false);
  const row = f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', env.op)[0]!;
  assert.deepEqual(JSON.parse(row.args), { tokne: '[redacted]' });
});

test('refusals never store unvalidated values: declared non-secret args are kept for an identified agent', async (t) => {
  const f = fixture(t);
  const env = await f.run('t write', { id: 5 }, { as: 'rita' });
  assert.equal(failure(env).code, 'permission_denied');
  assert.deepEqual(JSON.parse(f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', env.op)[0]!.args), { id: 5 });
});

test('a 1 MB unknown command name and agent name are stored cut to 100 characters', async (t) => {
  const f = fixture(t);
  const big = 'x'.repeat(1_000_000);
  const env = await f.run(big);
  assert.equal(failure(env).code, 'usage');
  const env2 = await f.run('t write', {}, { as: big });
  assert.equal(failure(env2).code, 'unknown_agent');
  const rows = f.query<{ command: string; agent_name: string | null }>('SELECT command, agent_name FROM audit_op WHERE error_code IN (?, ?)', 'usage', 'unknown_agent');
  assert.equal(rows[0]!.command.length, 100);
  assert.equal(rows[1]!.agent_name!.length, 100);
  assert.ok(failure(env).message.length < 300);
  assert.ok(dumpAll(f).length < 20_000);
});

test('an unidentified call with a 1 MB arg stores only arg names (sorted, at most 50, each cut to 100)', async (t) => {
  const f = fixture(t);
  const args: Record<string, unknown> = { big: 'x'.repeat(1_000_000) };
  for (let i = 0; i < 60; i++) args[`k${String(i).padStart(2, '0')}`] = i;
  args['y'.repeat(500)] = 1;
  const env = await f.run('t write', args, {});
  assert.equal(failure(env).code, 'agent_required');
  const stored = JSON.parse(f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', env.op)[0]!.args) as { _arg_names: string[] };
  assert.equal(stored._arg_names.length, 50);
  assert.deepEqual(stored._arg_names, [...stored._arg_names].sort());
  assert.ok(stored._arg_names.every((n) => n.length <= 100));
  assert.ok(dumpAll(f).length < 20_000);
  // A disabled agent is not identified either.
  const disabled = await f.run('t write', { id: 'v' }, { as: 'dina' });
  assert.deepEqual(JSON.parse(f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', disabled.op)[0]!.args), { _arg_names: ['id'] });
});

test('access_log.args redacts secretArgs and undeclared args', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run('t readsecret', { token: 'S3CRET' })).ok, true);
  assert.equal((await f.run('t readsecret', { tokne: 'S3CRET' })).ok, false);
  assert.equal(dumpAll(f).includes('S3CRET'), false);
  const row = f.query<{ args: string }>('SELECT args FROM access_log')[0]!;
  assert.deepEqual(JSON.parse(row.args), { token: '[redacted]' });
});

test('a malformed audit.read_retention_days falls back to 90 days and reads still work', async (t) => {
  const f = fixture(t);
  const db = openDb(f.rt);
  withOp(f.rt, db, () => db.raw.prepare("UPDATE policy SET value = 'not json' WHERE id = 'audit.read_retention_days'").run());
  db.close();
  const c = rawConnection(f.rt);
  try {
    const ins = c.prepare("INSERT INTO access_log(ts, command) VALUES(?, 'old')");
    ins.run('2025-06-01T00:00:00.000Z');
    ins.run('2025-12-31T00:00:00.000Z');
  } finally { c.close(); }
  assert.equal((await f.run('t read')).ok, true);
  assert.deepEqual(f.query<{ command: string }>('SELECT command FROM access_log ORDER BY id').map((r) => r.command), ['old', 't read']);
});

test('staged: end hits busy after effect ran -> the hint says the effect may have happened, not retry; effect ran once', async (t) => {
  const f = fixture(t);
  const other = rawConnection(f.rt);
  hooks.afterEffect = () => other.exec('BEGIN IMMEDIATE');
  let env: Envelope;
  try { env = await f.run('t staged', { outcome: 'ok' }, g('sk9')); } finally { other.exec('ROLLBACK'); other.close(); }
  const err = failure(env);
  assert.equal(err.code, 'conflict');
  assert.match(err.hint, /effect may already have happened/);
  assert.match(err.hint, /check the record's state/);
  assert.doesNotMatch(err.hint, /retry in a moment/);
  assert.deepEqual(err.details, { busy: true });
  assert.equal(hooks.effectRuns, 1);
  assert.equal(f.query('SELECT * FROM idempotency WHERE envelope IS NULL').length, 1);
});

test('identified failures are bounded: a 1 MB declared value is stored as "[too large]", undeclared names are capped', async (t) => {
  const f = fixture(t);
  const env = await f.run('t write', { id: 'x'.repeat(1_000_000), extra: 1 });
  assert.equal(failure(env).code, 'validation');
  assert.deepEqual(JSON.parse(f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', env.op)[0]!.args), { id: '[too large]', extra: '[redacted]' });
  const many: Record<string, unknown> = {};
  for (let i = 0; i < 200; i++) many[`${'u'.repeat(300)}${i}`] = i;
  const env2 = await f.run('t write', many);
  const stored = JSON.parse(f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', env2.op)[0]!.args) as Record<string, unknown>;
  assert.ok(Object.keys(stored).length <= 50);
  assert.ok(Object.keys(stored).every((k) => k.length <= 100));
  assert.ok(f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', env2.op)[0]!.args.length < 10_000);
  // A successful op stores its declared args in full.
  const big = 'y'.repeat(20_000);
  const ok = await f.run('t write', { id: big });
  assert.equal(ok.ok, true);
  assert.equal((JSON.parse(f.query<{ args: string }>('SELECT args FROM audit_op WHERE id = ?', ok.op)[0]!.args) as { id: string }).id, big);
});

test('idempotency hash ignores secret args: calls differing only in a secret are the same call', async (t) => {
  const f = fixture(t);
  const first = await f.run('t secret', { token: 'one' }, g('sk10'));
  const second = await f.run('t secret', { token: 'two' }, g('sk10'));
  assert.equal(first.ok, true);
  assert.deepEqual(second, first);
  const rows = f.query<{ args_hash: string; envelope: string }>('SELECT args_hash, envelope FROM idempotency');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.args_hash, sha256Hex(canonicalJson({})));
  assert.equal(dumpAll(f).includes('"one"'), false);
  assert.equal(f.query("SELECT * FROM audit_op WHERE result_summary LIKE '%idempotent_replay%'").length, 1);
});

test('free-text globals are bounded: oversize reason, attestation and session are validation errors for identified callers', async (t) => {
  const f = fixture(t);
  const big = 'r'.repeat(1_000_000);
  const env = await f.run('t write', { id: 'a' }, { as: 'wendy', reason: big });
  assert.equal(failure(env).code, 'validation');
  assert.match(failure(env).hint, /2000/);
  assert.equal(failure(await f.run('t write', { id: 'a' }, { as: 'wendy', attestHuman: big })).code, 'validation');
  const sess = await f.run('t write', { id: 'a' }, { as: 'wendy', session: 's'.repeat(201) });
  assert.equal(failure(sess).code, 'validation');
  assert.match(failure(sess).hint, /200/);
  for (const row of f.query<Record<string, unknown>>('SELECT * FROM audit_op')) {
    for (const v of Object.values(row)) assert.ok(String(v ?? '').length <= 8192);
  }
  assert.equal(counters.writeRuns, 0);
  assert.equal((await f.run('t write', { id: 'a' }, { as: 'wendy', reason: 'r'.repeat(2000), session: 's'.repeat(200) })).ok, true);
});

test('an idempotency key over 200 characters is a validation error and is never stored', async (t) => {
  const f = fixture(t);
  const env = await f.run('t write', { id: 'a' }, { as: 'wendy', idempotencyKey: 'k'.repeat(201) });
  assert.equal(failure(env).code, 'validation');
  assert.match(failure(env).hint, /200/);
  assert.equal(counters.writeRuns, 0);
  assert.equal(f.query('SELECT * FROM idempotency').length, 0);
  assert.equal((await f.run('t write', { id: 'a' }, { as: 'wendy', idempotencyKey: 'k'.repeat(200) })).ok, true);
});

test('the system agent cannot be claimed: --as system and ACRM_AGENT=system are refused and logged, bootstrap commands still run', async (t) => {
  const f = fixture(t);
  const secret = 'secret-value-xyz';
  for (const command of ['t read', 't write', 't admin']) {
    const env = await f.run(command, { id: secret }, { as: 'system' });
    assert.equal(failure(env).code, 'permission_denied', command);
    assert.match(failure(env).hint, /setup/);
    assert.match(failure(env).message, /system/);
    const row = f.query<{ ok: number; error_code: string; agent_id: string | null; args: string }>('SELECT * FROM audit_op WHERE id = ?', env.op)[0]!;
    assert.deepEqual([row.ok, row.error_code, row.agent_id], [0, 'permission_denied', null], command);
    assert.deepEqual(JSON.parse(row.args), { _arg_names: ['id'] });
    assert.ok(!JSON.stringify(row).includes(secret));
  }
  f.rt.env.ACRM_AGENT = 'system';
  assert.equal(failure(await f.run('t read', {}, {})).code, 'permission_denied');
  delete f.rt.env.ACRM_AGENT;
  assert.equal(counters.writeRuns, 0);
  assert.equal(f.query("SELECT * FROM suppressions").length, 0);
  assert.equal((await f.run('t boot', {}, {})).ok, true);
  assert.equal((await f.run('t boot', {}, { as: 'system' })).ok, true, 'a bootstrap command ignores any claimed identity');
});

test('an unidentified call with a 1 MB reason stores at most 200 characters of it', async (t) => {
  const f = fixture(t);
  const env = await f.run('t write', { id: 'a' }, { reason: 'r'.repeat(1_000_000), attestHuman: 'a'.repeat(1_000_000), session: 's'.repeat(1_000_000) });
  assert.equal(failure(env).code, 'agent_required');
  const row = f.query<{ reason: string; attest_human: string; session: string }>('SELECT reason, attest_human, session FROM audit_op WHERE id = ?', env.op)[0]!;
  assert.ok(row.reason.length <= 200 && row.attest_human.length <= 200 && row.session.length <= 200);
});

test('inv.evidence is merged under one extra key and replaced by "[too large]" past 2000 characters', async (t) => {
  const f = fixture(t);
  const run = (evidence: Record<string, unknown>) => execute(f.rt, f.registry, { command: 't write', args: { id: 'a' }, globals: {}, interface: 'mcp', evidence });
  const small = await run({ client: 'c', version: '1' });
  const large = await run({ client: 'c'.repeat(5000), pid: 'spoofed' });
  const ev = (op: string | undefined) => JSON.parse(f.query<{ evidence: string }>('SELECT evidence FROM audit_op WHERE id = ?', op)[0]!.evidence) as Record<string, unknown>;
  assert.deepEqual(ev(small.op).extra, { client: 'c', version: '1' });
  assert.equal(ev(large.op).extra, '[too large]');
  assert.equal(ev(large.op).pid, process.pid);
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
    assert.deepEqual(err.details, { busy: true }, 'a busy refusal is machine-readable');
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
  assert.equal(f.query('SELECT * FROM suppressions').length, 0);
});

test('an ordinary command given an attestation logs it, but its handler never sees it; a sensitive command and a send do', async (t) => {
  const f = fixture(t);
  seen.length = 0;
  const g: Globals = { as: 'wendy', attestHuman: 'the person said yes' };
  for (const command of ['t seen', 't seenread', 't seensensitive', 't seensend']) assert.equal((await f.run(command, {}, g)).ok, true, command);
  assert.deepEqual(seen, [
    ['t seen', undefined], ['t seenread', undefined],
    ['t seensensitive', 'the person said yes'], ['t seensend', 'the person said yes'], ['t seensend', 'the person said yes'],
  ]);
  const logged = f.query<{ command: string; attest_human: string | null }>("SELECT command, attest_human FROM audit_op WHERE command IN ('t seen', 't seensensitive', 't seensend') ORDER BY seq");
  assert.deepEqual(logged.map((o) => o.attest_human), ['the person said yes', 'the person said yes', 'the person said yes', 'the person said yes'], 'the attestation is recorded for every command');
});

test('I11: an idempotency key belongs to the agent that used it: another agent repeating it is a conflict and gets nothing replayed', async (t) => {
  const f = fixture(t);
  const first = await f.run('t write', { id: 'a' }, { as: 'wendy', idempotencyKey: 'shared' });
  assert.equal(first.ok, true);
  const other = await f.run('t write', { id: 'a' }, { as: 'adam', idempotencyKey: 'shared' });
  assert.equal(failure(other).code, 'idempotency_conflict');
  assert.equal(JSON.stringify(other).includes(String(first.op)), false, 'the first agent\'s envelope is not replayed');
  assert.equal(counters.writeRuns, 1);
});
