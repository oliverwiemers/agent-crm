import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chainHash, verifyChain } from '../src/core/audit.ts';
import { openDb } from '../src/core/db.ts';
import { MIGRATIONS } from '../src/core/migrations.ts';
import { makeEnv, mcpSession, rawConnection, tempRuntime, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Db } from '../src/core/db.ts';
import type { Runtime } from '../src/core/types.ts';

/** One op per migration step: a fresh database's log holds these before anything else. */
const MIGRATION_OPS = MIGRATIONS.reduce((n, m) => n + m.steps.length, 0);
/** The seq of the first op after the migrations. */
const FIRST = MIGRATION_OPS + 1;
const seqsUpTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

function setup() {
  const t = tempRuntime();
  const db = openDb(t.rt, { create: true });
  return { ...t, db, done() { db.close(); t.dispose(); } };
}

const addCompany = (rt: Runtime, db: Db, id: string, name = id) =>
  withOp(rt, db, () => db.raw.prepare('INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(id, name, 't', 't'));

test('a fresh database verifies', () => {
  const s = setup();
  try {
    const report = verifyChain(s.db.raw);
    assert.deepEqual(report.problems, []);
    assert.equal(report.ok, true);
    assert.equal(report.ops, MIGRATION_OPS);
    assert.equal(report.changes, 7);
  } finally { s.done(); }
});

test('seq is gapless and each prev_hash equals the previous hash', () => {
  const s = setup();
  try {
    for (const id of ['com_a', 'com_b', 'com_c']) { s.clock.advance(1000); addCompany(s.rt, s.db, id); }
    const rows = s.db.raw.prepare('SELECT seq, prev_hash, hash FROM audit_op ORDER BY seq').all() as { seq: number; prev_hash: string | null; hash: string }[];
    assert.deepEqual(rows.map((r) => r.seq), seqsUpTo(MIGRATION_OPS + 3));
    assert.equal(rows[0]!.prev_hash, null);
    for (let i = 1; i < rows.length; i++) assert.equal(rows[i]!.prev_hash, rows[i - 1]!.hash);
    assert.deepEqual(verifyChain(s.db.raw).problems, []);
  } finally { s.done(); }
});

test('a rolled-back operation leaves no op, no changes and no gap', () => {
  const s = setup();
  try {
    const before = verifyChain(s.db.raw);
    assert.throws(() => withOp(s.rt, s.db, () => {
      s.db.raw.prepare("INSERT INTO companies(id,name,created_at,updated_at) VALUES('com_x','X','t','t')").run();
      throw new Error('handler failed');
    }), /handler failed/);
    const after = verifyChain(s.db.raw);
    assert.deepEqual([after.ops, after.changes, after.head], [before.ops, before.changes, before.head]);
    addCompany(s.rt, s.db, 'com_y');
    const seqs = (s.db.raw.prepare('SELECT seq FROM audit_op ORDER BY seq').all() as { seq: number }[]).map((r) => r.seq);
    assert.deepEqual(seqs, seqsUpTo(FIRST));
    assert.deepEqual(verifyChain(s.db.raw).problems, []);
  } finally { s.done(); }
});

test('I3: tampering is detected', () => {
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    for (const id of ['com_a', 'com_b', 'com_c']) addCompany(s.rt, s.db, id);
    for (const t of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) tamper.exec(`DROP TRIGGER acrm_${t}`);
    const kinds = () => verifyChain(s.db.raw).problems.map((p) => p.kind);

    // (a) edit one audit_op.args
    tamper.exec(`UPDATE audit_op SET args = '{"x":1}' WHERE seq = ${FIRST}`);
    assert.deepEqual(kinds(), ['hash_mismatch']);
    assert.equal(verifyChain(s.db.raw).problems[0]!.seq, FIRST);
    tamper.exec(`UPDATE audit_op SET args = '{}' WHERE seq = ${FIRST}`);
    assert.deepEqual(kinds(), []);

    // (b) edit one audit_change.after
    const change = s.db.raw.prepare("SELECT id, \"after\" AS a FROM audit_change WHERE row_id = 'com_b'").get() as { id: number; a: string };
    tamper.prepare('UPDATE audit_change SET "after" = ? WHERE id = ?').run(change.a.replace('com_b', 'com_z'), change.id);
    assert.deepEqual(kinds(), ['hash_mismatch']);
    tamper.prepare('UPDATE audit_change SET "after" = ? WHERE id = ?').run(change.a, change.id);
    assert.deepEqual(kinds(), []);

    // (c) delete one op
    tamper.exec(`DELETE FROM audit_op WHERE seq = ${FIRST}`);
    assert.ok(kinds().includes('seq_gap'));
    assert.ok(kinds().includes('orphan_change'));

    // (d) a stray change that belongs to no op
    const clean = setup();
    const other = rawConnection(clean.rt);
    try {
      other.exec('DROP TRIGGER acrm_audit_change_upd');
      other.exec("INSERT INTO audit_change(op_id, tbl, row_id, kind, \"before\", \"after\") VALUES ('op_nope', 'companies', 'com_q', 'insert', NULL, '{}')");
      assert.deepEqual(verifyChain(clean.db.raw).problems.map((p) => p.kind), ['orphan_change']);
    } finally { other.close(); clean.done(); }
  } finally { tamper.close(); s.done(); }
});

test('I3: ok must be exactly 0 or 1, since the hash cannot tell 0 from -1 or 2', () => {
  // Found by the property test: a failed op (ok = 0) rewritten to ok = -1 verified clean.
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    withOp(s.rt, s.db, () => undefined, { ok: false, errorCode: 'validation' });
    tamper.exec('DROP TRIGGER acrm_audit_op_upd');
    assert.deepEqual(verifyChain(s.db.raw).problems, []);
    for (const to of [-1, 2, 7]) {
      tamper.exec(`UPDATE audit_op SET ok = ${to} WHERE seq = ${FIRST}`);
      assert.deepEqual(verifyChain(s.db.raw).problems.map((p) => p.kind), ['hash_mismatch'], `ok 0 -> ${to}`);
    }
    tamper.exec(`UPDATE audit_op SET ok = 0 WHERE seq = ${FIRST}`);
    assert.deepEqual(verifyChain(s.db.raw).problems, []);
  } finally { tamper.close(); s.done(); }
});

test('I3: the chain commits to stored text, not to a reading of it', () => {
  // Found by the property sweep: JSON re-serialised, NULL turned into '' and values of another type all verified clean.
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    addCompany(s.rt, s.db, 'com_a');
    for (const t of ['audit_op_upd', 'audit_change_upd']) tamper.exec(`DROP TRIGGER acrm_${t}`);
    const attempts: [string, string][] = [
      [`UPDATE audit_op SET args = ' ' || args WHERE seq = ${FIRST}`, 'args with added whitespace'],
      [`UPDATE audit_op SET result_summary = 'null' WHERE seq = ${FIRST} AND result_summary IS NULL`, 'NULL result_summary as the text null'],
      [`UPDATE audit_op SET reason = '' WHERE seq = ${FIRST}`, 'NULL reason as the empty string'],
      [`UPDATE audit_op SET ts = 5 WHERE seq = ${FIRST}`, 'ts as a number'],
      [`UPDATE audit_op SET ok = 2 WHERE seq = ${FIRST}`, 'ok as 2'],
      ["UPDATE audit_change SET id = id + 1000 WHERE row_id = 'com_a'", 'a change id'],
    ];
    const original = tamper.prepare(`SELECT args, result_summary, reason, ts, ok FROM audit_op WHERE seq = ${FIRST}`).get() as Record<string, never>;
    for (const [sql, what] of attempts) {
      tamper.exec(sql);
      assert.ok(verifyChain(s.db.raw).problems.length > 0, `${what} went unnoticed`);
      tamper.prepare(`UPDATE audit_op SET args = ?, result_summary = ?, reason = ?, ts = ?, ok = ? WHERE seq = ${FIRST}`).run(original.args, original.result_summary, original.reason, original.ts, original.ok);
      tamper.exec("UPDATE audit_change SET id = id % 1000 WHERE row_id = 'com_a'");
    }
    assert.deepEqual(verifyChain(s.db.raw).problems, []);
  } finally { tamper.close(); s.done(); }
});

test('verifyChain reports odd stored values as problems and does not throw', () => {
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    addCompany(s.rt, s.db, 'com_a');
    for (const t of ['audit_op_upd', 'audit_change_upd']) tamper.exec(`DROP TRIGGER acrm_${t}`);
    tamper.exec(`UPDATE audit_op SET args = X'ff00' WHERE seq = ${FIRST}`);
    tamper.exec("UPDATE audit_change SET \"after\" = X'0102' WHERE row_id = 'com_a'");
    tamper.exec("UPDATE audit_op SET reason = 1.5e300 * 1e300 WHERE seq = 2");
    const report = verifyChain(s.db.raw);
    assert.equal(report.ok, false);
    assert.ok(report.problems.length >= 2);
  } finally { tamper.close(); s.done(); }
});

test('verifyChain reports integers outside the safe range and keeps checking the later ops', () => {
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    addCompany(s.rt, s.db, 'com_a');
    addCompany(s.rt, s.db, 'com_b');
    for (const t of ['audit_op_upd', 'audit_change_upd']) tamper.exec(`DROP TRIGGER acrm_${t}`);
    tamper.exec(`UPDATE audit_op SET ok = 9007199254740993 WHERE seq = ${FIRST}`);
    tamper.exec(`UPDATE audit_op SET reason = 'rewritten' WHERE seq = ${FIRST + 1}`);
    const problems = verifyChain(s.db.raw).problems;
    assert.ok(problems.some((p) => p.seq === FIRST && /outside the safe range/.test(p.detail)), JSON.stringify(problems));
    assert.ok(problems.some((p) => p.seq === FIRST + 1 && p.kind === 'hash_mismatch'), 'the next op is still checked');
  } finally { tamper.close(); s.done(); }
});

test('prev_hash links are checked: a middle op without changes removed and the later ops renumbered and rehashed', () => {
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    addCompany(s.rt, s.db, 'com_a');
    withOp(s.rt, s.db, () => undefined, { command: 'test.noop' });
    addCompany(s.rt, s.db, 'com_b');
    addCompany(s.rt, s.db, 'com_c');
    for (const t of ['audit_op_upd', 'audit_op_del']) tamper.exec(`DROP TRIGGER acrm_${t}`);
    const noop = s.db.raw.prepare("SELECT seq FROM audit_op WHERE command = 'test.noop'").get() as { seq: number };
    tamper.exec(`DELETE FROM audit_op WHERE seq = ${noop.seq}`);
    // renumber and rehash every later op from its own stored prev_hash (the forger keeps each op's prev_hash as it was)
    const later = tamper.prepare('SELECT * FROM audit_op WHERE seq > ? ORDER BY seq').all(noop.seq) as Record<string, unknown>[];
    for (const op of later) {
      const seq = (op.seq as number) - 1;
      const changes = tamper.prepare('SELECT id, tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id').all(op.id as string) as Record<string, unknown>[];
      const hash = chainHash(op.prev_hash as string | null, { ...op, seq } as never, changes as never);
      tamper.prepare('UPDATE audit_op SET seq = ?, hash = ? WHERE seq = ?').run(seq, hash, op.seq as number);
    }
    const kinds = verifyChain(s.db.raw).problems.map((p) => p.kind);
    assert.ok(kinds.includes('prev_mismatch'), kinds.join(','));
    assert.ok(!kinds.includes('seq_gap') && !kinds.includes('hash_mismatch'), `only the prev_hash link should be wrong: ${kinds.join(',')}`);
  } finally { tamper.close(); s.done(); }
});

test('tampering with a change count or the last op is detected', () => {
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    addCompany(s.rt, s.db, 'com_a');
    tamper.exec('DROP TRIGGER acrm_audit_op_upd');
    tamper.exec('DROP TRIGGER acrm_audit_op_del');
    tamper.exec(`UPDATE audit_op SET change_count = 9 WHERE seq = ${FIRST}`);
    assert.ok(verifyChain(s.db.raw).problems.some((p) => p.kind === 'change_count_mismatch'));
    tamper.exec(`UPDATE audit_op SET change_count = 1 WHERE seq = ${FIRST}`);
    tamper.exec(`DELETE FROM audit_op WHERE seq = ${FIRST}`);
    assert.deepEqual(verifyChain(s.db.raw).problems.map((p) => p.kind), ['orphan_change']);
  } finally { tamper.close(); s.done(); }
});

test('head is the hash of the last op', () => {
  const s = setup();
  try {
    const { opId } = addCompany(s.rt, s.db, 'com_a');
    const last = s.db.raw.prepare('SELECT hash FROM audit_op WHERE id = ?').get(opId) as { hash: string };
    assert.equal(verifyChain(s.db.raw).head, last.hash);
  } finally { s.done(); }
});

const chainOk = async (env: TestEnv, label: string): Promise<void> => {
  const v = await env.ok('audit verify');
  assert.equal(v.chain_ok, true, `${label}: ${JSON.stringify(v.problems)}`);
};

test('a refused call whose stored text is cut leaves audit verify ok: the cut never splits a character', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent whoami');
  const reason = `${'a'.repeat(199)}🎉${'b'.repeat(2000)}`;
  const refused = await env.cli(['person', 'add', '--name', 'Ada', '--reason', reason]);
  assert.equal(JSON.parse(refused.stdout).ok, false, 'the reason is too long');
  await chainOk(env, 'registered agent, long reason');
  const raw = rawConnection(env.rt);
  try {
    const stored = raw.prepare('SELECT reason FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { reason: string };
    assert.equal(stored.reason, 'a'.repeat(199), 'cut before the emoji, not through it');
  } finally { raw.close(); }
  const ghost = await env.cli(['person', 'add', '--name', 'Ada', '--as', 'ghost', '--reason', `${'a'.repeat(199)}🎉`]);
  assert.equal(JSON.parse(ghost.stdout).ok, false, 'the agent is not registered');
  await chainOk(env, 'unregistered --as');
});

test('over MCP a lone surrogate in the reason or the command name leaves audit verify ok', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'tester' } });
  await env.ok('agent whoami');
  const mcp = mcpSession(env);
  t.after(async () => { await mcp.end(); env.dispose(); });
  await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'person add', args: { name: 'Ada' }, reason: 'half \ud83c of an emoji' } });
  await chainOk(env, 'lone surrogate in reason');
  await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'person \udc00add', args: { name: 'Ada' } } });
  await chainOk(env, 'lone surrogate in the command name');
  await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'person add', args: { name: 'Ada' }, session: '\ud800s' } });
  await chainOk(env, 'lone surrogate in session');
});
