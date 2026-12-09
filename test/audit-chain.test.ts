import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyChain } from '../src/core/audit.ts';
import { openDb } from '../src/core/db.ts';
import { rawConnection, tempRuntime, withOp } from './helpers.ts';
import type { Db } from '../src/core/db.ts';
import type { Runtime } from '../src/core/types.ts';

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
    assert.equal(report.ops, 2);
    assert.equal(report.changes, 7);
  } finally { s.done(); }
});

test('seq is gapless and each prev_hash equals the previous hash', () => {
  const s = setup();
  try {
    for (const id of ['com_a', 'com_b', 'com_c']) { s.clock.advance(1000); addCompany(s.rt, s.db, id); }
    const rows = s.db.raw.prepare('SELECT seq, prev_hash, hash FROM audit_op ORDER BY seq').all() as { seq: number; prev_hash: string | null; hash: string }[];
    assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3, 4, 5]);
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
    assert.deepEqual(seqs, [1, 2, 3]);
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
    tamper.exec("UPDATE audit_op SET args = '{\"x\":1}' WHERE seq = 3");
    assert.deepEqual(kinds(), ['hash_mismatch']);
    assert.equal(verifyChain(s.db.raw).problems[0]!.seq, 3);
    tamper.exec("UPDATE audit_op SET args = '{}' WHERE seq = 3");
    assert.deepEqual(kinds(), []);

    // (b) edit one audit_change.after
    const change = s.db.raw.prepare("SELECT id, \"after\" AS a FROM audit_change WHERE row_id = 'com_b'").get() as { id: number; a: string };
    tamper.prepare('UPDATE audit_change SET "after" = ? WHERE id = ?').run(change.a.replace('com_b', 'com_z'), change.id);
    assert.deepEqual(kinds(), ['hash_mismatch']);
    tamper.prepare('UPDATE audit_change SET "after" = ? WHERE id = ?').run(change.a, change.id);
    assert.deepEqual(kinds(), []);

    // (c) delete one op
    tamper.exec('DELETE FROM audit_op WHERE seq = 3');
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
      tamper.exec(`UPDATE audit_op SET ok = ${to} WHERE seq = 3`);
      assert.deepEqual(verifyChain(s.db.raw).problems.map((p) => p.kind), ['hash_mismatch'], `ok 0 -> ${to}`);
    }
    tamper.exec('UPDATE audit_op SET ok = 0 WHERE seq = 3');
    assert.deepEqual(verifyChain(s.db.raw).problems, []);
  } finally { tamper.close(); s.done(); }
});

test('tampering with a change count or the last op is detected', () => {
  const s = setup();
  const tamper = rawConnection(s.rt);
  try {
    addCompany(s.rt, s.db, 'com_a');
    tamper.exec('DROP TRIGGER acrm_audit_op_upd');
    tamper.exec('DROP TRIGGER acrm_audit_op_del');
    tamper.exec('UPDATE audit_op SET change_count = 9 WHERE seq = 3');
    assert.ok(verifyChain(s.db.raw).problems.some((p) => p.kind === 'change_count_mismatch'));
    tamper.exec('UPDATE audit_op SET change_count = 1 WHERE seq = 3');
    tamper.exec('DELETE FROM audit_op WHERE seq = 3');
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
