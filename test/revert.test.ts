import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/core/db.ts';
import type { Db } from '../src/core/db.ts';
import { AcrmError } from '../src/core/errors.ts';
import { canonicalJson, sha256Hex } from '../src/core/json.ts';
import { revertOp } from '../src/core/revert.ts';
import { auditedTables } from '../src/core/triggers.ts';
import { tempRuntime, withOp } from './helpers.ts';
import type { Runtime } from '../src/core/types.ts';

function setup() {
  const t = tempRuntime();
  const db = openDb(t.rt, { create: true });
  return { ...t, db, done() { db.close(); t.dispose(); } };
}

const ALL = { revertible: (_command: string) => true };
const opts = (db: Db) => ({ schemaVersion: db.schemaVersion(), ...ALL });
const run = (db: Db, sql: string, ...a: (string | number | null)[]) => db.raw.prepare(sql).run(...a);

function stateHash(db: Db): string {
  const dump = auditedTables(db.raw).map((t) => [t, db.raw.prepare(`SELECT * FROM "${t}" ORDER BY id`).all().map((r) => ({ ...r }))]);
  return sha256Hex(canonicalJson(dump));
}

const revert = (rt: Runtime, db: Db, opId: string, o = opts(db)) => withOp(rt, db, () => revertOp(db.raw, opId, o), { command: 'audit.revert' });

const addCompany = (s: { rt: Runtime; db: Db }, id: string, name = id) =>
  withOp(s.rt, s.db, () => run(s.db, 'INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)', id, name, 't', 't')).opId;

test('I10: reverting an insert deletes the row; an update restores the before image; a delete re-inserts it', () => {
  const s = setup();
  try {
    const base = stateHash(s.db);
    const ins = addCompany(s, 'com_1', 'Acme');
    const afterInsert = stateHash(s.db);
    const res = revert(s.rt, s.db, ins).result;
    assert.deepEqual(res, { reverted: 1, rows: [{ tbl: 'companies', row_id: 'com_1' }] });
    assert.equal(stateHash(s.db), base);

    addCompany(s, 'com_2', 'Beta');
    const before = stateHash(s.db);
    const upd = withOp(s.rt, s.db, () => run(s.db, "UPDATE companies SET name = 'Changed', domain = 'x.test' WHERE id = 'com_2'")).opId;
    revert(s.rt, s.db, upd);
    assert.equal(stateHash(s.db), before);

    const del = withOp(s.rt, s.db, () => run(s.db, "DELETE FROM companies WHERE id = 'com_2'")).opId;
    assert.equal(s.db.raw.prepare("SELECT 1 FROM companies WHERE id = 'com_2'").get(), undefined);
    revert(s.rt, s.db, del);
    assert.equal(stateHash(s.db), before);
    assert.notEqual(afterInsert, base);
  } finally { s.done(); }
});

test('I10: reverting an op that touched three tables restores all of them', () => {
  const s = setup();
  try {
    addCompany(s, 'com_0', 'Zero');
    const before = stateHash(s.db);
    const { opId } = withOp(s.rt, s.db, () => {
      run(s.db, 'INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)', 'com_1', 'One', 't', 't');
      run(s.db, 'INSERT INTO people(id,name,company_id,created_at,updated_at) VALUES(?,?,?,?,?)', 'per_1', 'Ann', 'com_1', 't', 't');
      run(s.db, "INSERT INTO deals(id,title,company_id,person_id,stage,created_at,updated_at) VALUES('deal_1','D','com_1','per_1','lead','t','t')");
      run(s.db, "UPDATE companies SET name = 'Zero!' WHERE id = 'com_0'");
    });
    assert.notEqual(stateHash(s.db), before);
    const res = revert(s.rt, s.db, opId).result;
    assert.equal(res.reverted, 4);
    assert.equal(res.rows.length, 4);
    assert.equal(stateHash(s.db), before);
  } finally { s.done(); }
});

test('I10: conflict when a touched row changed later, and nothing is changed', () => {
  const s = setup();
  try {
    const first = withOp(s.rt, s.db, () => {
      run(s.db, 'INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)', 'com_1', 'One', 't', 't');
      run(s.db, 'INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)', 'com_2', 'Two', 't', 't');
    }).opId;
    withOp(s.rt, s.db, () => run(s.db, "UPDATE companies SET name = 'Later' WHERE id = 'com_2'"));
    const hash = stateHash(s.db);
    const opsBefore = (s.db.raw.prepare('SELECT count(*) AS n FROM audit_change').get() as { n: number }).n;
    assert.throws(() => revert(s.rt, s.db, first), (e: unknown) =>
      e instanceof AcrmError && e.code === 'conflict' && canonicalJson(e.details) === canonicalJson({ rows: [{ tbl: 'companies', row_id: 'com_2' }] }));
    assert.equal(stateHash(s.db), hash);
    assert.equal((s.db.raw.prepare('SELECT count(*) AS n FROM audit_change').get() as { n: number }).n, opsBefore);
  } finally { s.done(); }
});

test('a revert is itself revertible', () => {
  const s = setup();
  try {
    const ins = addCompany(s, 'com_1', 'Acme');
    const withRow = stateHash(s.db);
    const rev = revert(s.rt, s.db, ins).opId;
    assert.equal(s.db.raw.prepare("SELECT 1 FROM companies WHERE id = 'com_1'").get(), undefined);
    revert(s.rt, s.db, rev);
    assert.equal(stateHash(s.db), withRow);
  } finally { s.done(); }
});

test('not_revertible for a failed op, an op with no changes, and a command the predicate rejects', () => {
  const s = setup();
  try {
    const failed = withOp(s.rt, s.db, () => run(s.db, 'INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)', 'com_f', 'F', 't', 't'),
      { ok: false, errorCode: 'internal' }).opId;
    const empty = withOp(s.rt, s.db, () => undefined).opId;
    const sent = addCompany(s, 'com_s', 'S');
    const code = (opId: string, o = opts(s.db)) => {
      try { revert(s.rt, s.db, opId, o); } catch (e) { return e instanceof AcrmError ? e.code : String(e); }
      return 'no error';
    };
    assert.equal(code(failed), 'not_revertible');
    assert.equal(code(empty), 'not_revertible');
    assert.equal(code(sent, { schemaVersion: 1, revertible: (c) => c !== 'test.op' }), 'not_revertible');
    assert.equal(code('op_missing'), 'not_found');
  } finally { s.done(); }
});

test('schema_changed when the op ran under another schema version', () => {
  const s = setup();
  try {
    const opId = addCompany(s, 'com_1');
    assert.throws(() => revert(s.rt, s.db, opId, { schemaVersion: 2, revertible: () => true }),
      (e: unknown) => e instanceof AcrmError && e.code === 'schema_changed');
    assert.ok(s.db.raw.prepare("SELECT 1 FROM companies WHERE id = 'com_1'").get());
  } finally { s.done(); }
});
