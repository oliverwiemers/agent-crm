import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../src/core/audit.ts';
import { openDb } from '../src/core/db.ts';
import type { Db } from '../src/core/db.ts';
import { AcrmError } from '../src/core/errors.ts';
import { MIGRATIONS } from '../src/core/migrations.ts';
import type { Migration } from '../src/core/migrations.ts';
import { initial } from '../src/core/schema/001_initial.ts';
import { diffAudited, replayInto } from '../src/core/replay.ts';
import { rawConnection, tempRuntime, withOp } from './helpers.ts';

function setup(migrations?: Migration[]) {
  const t = tempRuntime();
  const db = openDb(t.rt, { create: true, ...(migrations ? { migrations } : {}) });
  return { ...t, db, done() { db.close(); t.dispose(); } };
}

const replayed = (db: Db, migrations?: Migration[]): DatabaseSync => {
  const target = new DatabaseSync(':memory:');
  replayInto(db.raw, target, migrations);
  return target;
};

test('I2: replay of a fresh database equals the database', () => {
  const s = setup();
  try {
    assert.deepEqual(diffAudited(s.db.raw, replayed(s.db)), []);
  } finally { s.done(); }
});

test('I2: replay reproduces inserts, updates and deletes across several tables', () => {
  const s = setup();
  try {
    const run = (sql: string, ...a: (string | number | null)[]) => s.db.raw.prepare(sql).run(...a);
    withOp(s.rt, s.db, () => {
      run('INSERT INTO companies(id,name,domain,created_at,updated_at) VALUES(?,?,?,?,?)', 'com_1', 'Acme', 'acme.test', 't', 't');
      run('INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)', 'com_2', 'Zoë 🎉', 't', 't');
      run('INSERT INTO people(id,name,email,company_id,created_at,updated_at) VALUES(?,?,?,?,?,?)', 'per_1', 'Ann', 'ann@acme.test', 'com_1', 't', 't');
      run('INSERT INTO deals(id,title,company_id,person_id,stage,amount,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', 'deal_1', 'Big', 'com_1', 'per_1', 'lead', 1234.5, 't', 't');
      run('INSERT INTO suppressions(id,reason,created_at,updated_at) VALUES(?,?,?,?)', 'bad@x.test', 'bounced', 't', 't');
    });
    withOp(s.rt, s.db, () => {
      run("UPDATE deals SET stage = 'won', amount = 99, updated_at = 'u' WHERE id = 'deal_1'");
      run("UPDATE companies SET name = 'Acme Inc' WHERE id = 'com_1'");
      run("UPDATE policy SET value = '30' WHERE id = 'email.daily_cap'");
    });
    withOp(s.rt, s.db, () => {
      run("DELETE FROM deals WHERE id = 'deal_1'");
      run("DELETE FROM companies WHERE id = 'com_2'");
    });
    assert.deepEqual(diffAudited(s.db.raw, replayed(s.db)), []);
  } finally { s.done(); }
});

test('diffAudited reports a row that differs', () => {
  const s = setup();
  try {
    withOp(s.rt, s.db, () => s.db.raw.prepare('INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('com_1', 'Acme', 't', 't'));
    const target = replayed(s.db);
    const raw = rawConnection(s.rt);
    for (const row of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'acrm_%'").all() as { name: string }[]) raw.exec(`DROP TRIGGER "${row.name}"`);
    raw.exec("UPDATE companies SET name = 'Changed' WHERE id = 'com_1'");
    raw.exec("DELETE FROM suppressions");
    raw.exec("INSERT INTO suppressions(id,reason,created_at,updated_at) VALUES('extra','r','t','t')");
    raw.close();
    const diff = diffAudited(s.db.raw, target);
    assert.ok(diff.some((d) => d.includes('companies') && d.includes('com_1')), diff.join('\n'));
    assert.ok(diff.some((d) => d.includes('suppressions') && d.includes('extra')), diff.join('\n'));
    assert.equal(diff.some((d) => d.includes('people')), false);
  } finally { s.done(); }
});

const synth = (version: number): Migration => ({
  version, name: 'note_and_rebuild_suppressions',
  steps: [
    { kind: 'schema', sql: 'ALTER TABLE companies ADD COLUMN note TEXT' },
    { kind: 'schema', sql: 'CREATE TABLE suppressions_new (id TEXT PRIMARY KEY, reason TEXT, source TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)' },
    { kind: 'data', run: (db) => {
      db.exec("INSERT INTO suppressions_new(id, reason, source, created_at, updated_at) SELECT id, reason, 'migrated', created_at, updated_at FROM suppressions");
      db.exec('DELETE FROM suppressions');
      db.exec("UPDATE companies SET note = 'from v1'");
    } },
    { kind: 'schema', sql: 'DROP TABLE suppressions; ALTER TABLE suppressions_new RENAME TO suppressions' },
  ],
});

// The migration alone on top of version 1, and on top of the real list: both must keep I1 to I3 and replay.
for (const [label, lists] of [['on version 1', (m: Migration) => [initial, m]], ['after the real migrations', (m: Migration) => [...MIGRATIONS, m]]] as const) {
test(`I18: invariants hold across a migration that adds a column and rebuilds a table, ${label}`, () => {
  const t = tempRuntime();
  try {
    const migrations = lists(synth(label === 'on version 1' ? 2 : MIGRATIONS.length + 1));
    const v1 = openDb(t.rt, { create: true, migrations: migrations.slice(0, -1) });
    withOp(t.rt, v1, () => {
      v1.raw.prepare('INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('com_1', 'Acme', 't', 't');
      v1.raw.prepare('INSERT INTO suppressions(id,reason,created_at,updated_at) VALUES(?,?,?,?)').run('a@x.test', 'bounced', 't', 't');
      v1.raw.prepare('INSERT INTO suppressions(id,reason,created_at,updated_at) VALUES(?,?,?,?)').run('b@x.test', 'asked', 't', 't');
    });
    v1.close();
    const db = openDb(t.rt, { migrations });
    try {
      assert.equal(db.schemaVersion(), migrations.length);
      withOp(t.rt, db, () => {
        db.raw.prepare('INSERT INTO companies(id,name,note,created_at,updated_at) VALUES(?,?,?,?,?)').run('com_2', 'Beta', 'new', 't', 't');
        db.raw.prepare('INSERT INTO suppressions(id,reason,source,created_at,updated_at) VALUES(?,?,?,?,?)').run('c@x.test', 'manual', 'cli', 't', 't');
        db.raw.prepare("UPDATE suppressions SET reason = 'changed' WHERE id = 'a@x.test'").run();
      });
      assert.equal(verifyChain(db.raw).ok, true);
      const rows = db.raw.prepare('SELECT id, source FROM suppressions ORDER BY id').all().map((r) => ({ ...r }));
      assert.deepEqual(rows, [{ id: 'a@x.test', source: 'migrated' }, { id: 'b@x.test', source: 'migrated' }, { id: 'c@x.test', source: 'cli' }]);
      assert.deepEqual(diffAudited(db.raw, replayed(db, migrations)), []);
    } finally { db.close(); }
  } finally { t.dispose(); }
});
}

test('replay refuses when a migration that already ran was edited', () => {
  const s = setup();
  try {
    const edited: Migration = {
      ...MIGRATIONS[0]!,
      steps: MIGRATIONS[0]!.steps.map((st) => (st.kind === 'schema' ? { kind: 'schema', sql: st.sql + '\nCREATE TABLE sneaky (id TEXT PRIMARY KEY);' } as const : st)),
    };
    assert.throws(() => replayInto(s.db.raw, new DatabaseSync(':memory:'), [edited]),
      (e: unknown) => e instanceof AcrmError && e.code === 'internal' && /already ran was edited/.test(e.hint));
  } finally { s.done(); }
});

test('replay refuses a logged step the migration list does not contain', () => {
  const s = setup();
  try {
    assert.throws(() => replayInto(s.db.raw, new DatabaseSync(':memory:'), []),
      (e: unknown) => e instanceof AcrmError && e.code === 'internal');
  } finally { s.done(); }
});

test('diffAudited reports storage-type drift: a value stored as a blob instead of text', () => {
  const s = setup();
  try {
    withOp(s.rt, s.db, () => s.db.raw.prepare('INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('com_1', '5', 't', 't'));
    const target = replayed(s.db);
    assert.deepEqual(diffAudited(s.db.raw, target), []);
    const raw = rawConnection(s.rt);
    for (const row of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'acrm_%'").all() as { name: string }[]) raw.exec(`DROP TRIGGER "${row.name}"`);
    raw.exec("UPDATE companies SET name = CAST(name AS BLOB) WHERE id = 'com_1'");
    raw.close();
    const diff = diffAudited(s.db.raw, target);
    assert.ok(diff.some((d) => d.includes('companies') && d.includes('com_1')), diff.join('\n'));
  } finally { s.done(); }
});

test('replay reproduces rows touched more than once in one op', () => {
  const s = setup();
  try {
    withOp(s.rt, s.db, () => {
      const run = (sql: string) => s.db.raw.exec(sql);
      run("INSERT INTO companies(id,name,created_at,updated_at) VALUES('com_1','One','t','t')");
      run("UPDATE companies SET name = 'One!' WHERE id = 'com_1'");
      run("INSERT INTO companies(id,name,created_at,updated_at) VALUES('com_2','Two','t','t')");
    });
    withOp(s.rt, s.db, () => {
      s.db.raw.exec("UPDATE companies SET name = 'Two!' WHERE id = 'com_2'");
      s.db.raw.exec("DELETE FROM companies WHERE id = 'com_2'");
    });
    assert.deepEqual(diffAudited(s.db.raw, replayed(s.db)), []);
  } finally { s.done(); }
});

test('replay refuses a target that is not empty', () => {
  const s = setup();
  try {
    const target = new DatabaseSync(':memory:');
    target.exec('CREATE TABLE companies (id TEXT PRIMARY KEY)');
    assert.throws(() => replayInto(s.db.raw, target),
      (e: unknown) => e instanceof AcrmError && e.code === 'internal' && e.hint.length > 0);
  } finally { s.done(); }
});
