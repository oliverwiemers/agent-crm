import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { sha256Hex } from '../src/core/json.ts';
import { AcrmError } from '../src/core/errors.ts';
import { openDb } from '../src/core/db.ts';
import { MIGRATIONS } from '../src/core/migrations.ts';
import type { Migration } from '../src/core/migrations.ts';
import { auditedTables } from '../src/core/triggers.ts';
import { makeEnv, rawConnection, tempRuntime, withOp } from './helpers.ts';

/** The newest real schema version; the synthetic migrations below come after it. */
const LATEST = Math.max(...MIGRATIONS.map((m) => m.version));
const NEXT = LATEST + 1;
const MIGRATION_OPS = MIGRATIONS.reduce((n, m) => n + m.steps.length, 0);

function setup(env: Record<string, string> = {}) {
  const t = tempRuntime();
  Object.assign(t.rt.env, env);
  const db = openDb(t.rt, { create: true });
  return { ...t, db, done() { db.close(); t.dispose(); } };
}

const insertCompany = (db: { raw: { prepare(sql: string): { run(...a: unknown[]): unknown } } }, id: string, name: string) =>
  db.raw.prepare('INSERT INTO companies(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(id, name, 't', 't');

test('openDb without create on a missing file throws not_initialized', () => {
  const { rt, dispose } = tempRuntime();
  try {
    assert.throws(() => openDb(rt), (e: unknown) => e instanceof AcrmError && e.code === 'not_initialized' && /acrm setup/.test(e.hint));
  } finally { dispose(); }
});

test('connection pragmas are applied', () => {
  const s = setup({ ACRM_BUSY_TIMEOUT_MS: '1234' });
  try {
    const pragma = (name: string) => Object.values(s.db.raw.prepare(`PRAGMA ${name}`).get() as object)[0];
    assert.equal(pragma('journal_mode'), 'wal');
    assert.equal(pragma('busy_timeout'), 1234);
    assert.equal(pragma('foreign_keys'), 1);
    assert.equal(pragma('synchronous'), 2);
    assert.equal(pragma('recursive_triggers'), 1);
  } finally { s.done(); }
});

test('busy timeout defaults to 5000', () => {
  const s = setup();
  try { assert.equal((s.db.raw.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 5000); } finally { s.done(); }
});

test('fresh database is at the newest schema version with the seeded system agent and six policy rows', () => {
  const s = setup();
  try {
    assert.equal(s.db.schemaVersion(), LATEST);
    const agent = s.db.raw.prepare('SELECT id, name, kind, role FROM agents').all().map((r) => ({ ...r }));
    assert.deepEqual(agent, [{ id: 'agt_system', name: 'system', kind: 'system', role: 'admin' }]);
    const policy = Object.fromEntries((s.db.raw.prepare('SELECT id, value FROM policy').all() as { id: string; value: string }[]).map((r) => [r.id, JSON.parse(r.value)]));
    assert.deepEqual(policy, {
      'email.send_mode': 'ask', 'email.daily_cap': 25, 'email.max_recipients': 5,
      'deals.stages': ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'],
      'deals.default_currency': 'USD', 'audit.read_retention_days': 90,
    });
    // each migration step is one chained system.migrate op, and the seed rows are captured as changes
    const ops = s.db.raw.prepare('SELECT command, agent_id, interface, change_count, args FROM audit_op ORDER BY seq').all() as { command: string; agent_id: string; interface: string; change_count: number; args: string }[];
    assert.deepEqual(ops.map((o) => [o.command, o.agent_id, o.interface, o.change_count]), Array.from({ length: MIGRATION_OPS }, (_, i) => ['system.migrate', 'agt_system', 'system', i === 1 ? 7 : 0]));
    assert.deepEqual(JSON.parse(ops[1]!.args), { kind: 'data', name: 'initial', step: 1, version: 1 });
  } finally { s.done(); }
});

test('every audited table has insert, update and delete triggers covering all its columns', () => {
  const s = setup();
  try {
    const tables = auditedTables(s.db.raw);
    assert.deepEqual(tables, ['activities', 'agents', 'automations', 'companies', 'custom_fields', 'deals', 'email_accounts', 'email_templates', 'emails', 'erasures', 'line_items', 'people', 'pipelines', 'policy', 'products', 'relations', 'stakeholders', 'suppressions', 'tasks', 'tiers', 'views']);
    for (const table of tables) {
      const columns = (s.db.raw.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
      for (const suffix of ['ins', 'upd', 'del']) {
        const row = s.db.raw.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get('trigger', `acrm_audit_${table}_${suffix}`) as { sql: string } | undefined;
        assert.ok(row, `missing trigger acrm_audit_${table}_${suffix}`);
        for (const c of columns) assert.ok(row.sql.includes(`'${c}'`), `${table} ${suffix} trigger misses column ${c}`);
      }
    }
  } finally { s.done(); }
});

test('I5: a write outside an operation fails', () => {
  const s = setup();
  try {
    assert.throws(() => s.db.raw.exec("INSERT INTO companies(id,name,created_at,updated_at) VALUES('com_x','X','t','t')"), /outside an operation/);
    assert.equal((s.db.raw.prepare('SELECT count(*) AS n FROM companies').get() as { n: number }).n, 0);
  } finally { s.done(); }
});

test('I5: a raw second connection cannot write', () => {
  const s = setup();
  const other = rawConnection(s.rt);
  try {
    assert.throws(() => other.exec('DELETE FROM people'), /no such function/);
    // the tiers table and the tier column of a person are written only inside an operation too
    for (const sql of ["INSERT INTO tiers(id,name,cadence_days,created_at,updated_at) VALUES('tier_x','x',1,'t','t')", "UPDATE tiers SET cadence_days = 2", 'DELETE FROM tiers', "UPDATE people SET tier_id = 'tier_x'", 'UPDATE people SET tier_id = NULL']) {
      assert.throws(() => other.exec(sql), /no such function/, sql);
    }
  } finally { other.close(); s.done(); }
});

test('I4: audit rows cannot be updated or deleted, from either connection', () => {
  const s = setup();
  const other = rawConnection(s.rt);
  try {
    for (const conn of [s.db.raw, other]) {
      assert.throws(() => conn.exec("UPDATE audit_op SET command = 'x'"), /append-only/);
      assert.throws(() => conn.exec('DELETE FROM audit_op'), /append-only/);
      assert.throws(() => conn.exec("UPDATE audit_change SET tbl = 'x'"), /append-only/);
      assert.throws(() => conn.exec('DELETE FROM audit_change'), /append-only/);
    }
  } finally { other.close(); s.done(); }
});

test('I4: an audit row cannot be replaced or upserted from a plain second connection; a normal append still works', () => {
  const s = setup();
  const other = rawConnection(s.rt);
  try {
    withOp(s.rt, s.db, () => insertCompany(s.db, 'com_r', 'Replace me'));
    assert.equal((other.prepare('PRAGMA recursive_triggers').get() as { recursive_triggers: number }).recursive_triggers, 0, 'the second connection has recursive_triggers off');
    const snapshot = (): string => JSON.stringify([other.prepare('SELECT * FROM audit_op ORDER BY seq').all(), other.prepare('SELECT * FROM audit_change ORDER BY id').all()]);
    const before = snapshot();
    const op = other.prepare('SELECT * FROM audit_op ORDER BY seq DESC LIMIT 1').get() as Record<string, unknown>;
    const change = other.prepare('SELECT * FROM audit_change ORDER BY id DESC LIMIT 1').get() as Record<string, unknown>;
    const opCols = Object.keys(op);
    const changeCols = Object.keys(change);
    const insertSql = (verb: string, table: string, cols: string[], tail = ''): string =>
      `${verb} INTO ${table}(${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})${tail}`;
    const values = (row: Record<string, unknown>, cols: string[], over: Record<string, unknown>): never[] => cols.map((c) => (Object.hasOwn(over, c) ? over[c] : row[c])) as never[];
    for (const verb of ['INSERT OR REPLACE', 'REPLACE']) {
      // same seq (the primary key), same id (unique), and both
      for (const over of [{ agent_name: 'evil', id: 'op_other' }, { agent_name: 'evil', seq: 999 }, { agent_name: 'evil' }]) {
        assert.throws(() => other.prepare(insertSql(verb, 'audit_op', opCols)).run(...values(op, opCols, over)), /append-only/, `${verb} audit_op ${JSON.stringify(over)}`);
      }
      assert.throws(() => other.prepare(insertSql(verb, 'audit_change', changeCols)).run(...values(change, changeCols, { tbl: 'evil' })), /append-only/, `${verb} audit_change`);
    }
    assert.throws(() => other.prepare(insertSql('INSERT', 'audit_op', opCols, ' ON CONFLICT(seq) DO UPDATE SET agent_name = excluded.agent_name')).run(...values(op, opCols, { agent_name: 'evil', id: 'op_other' })), /append-only/);
    assert.throws(() => other.prepare(insertSql('INSERT', 'audit_change', changeCols, ' ON CONFLICT(id) DO UPDATE SET tbl = excluded.tbl')).run(...values(change, changeCols, { tbl: 'evil' })), /append-only/);
    assert.equal(snapshot(), before, 'every audit row is unchanged');
    withOp(s.rt, s.db, () => insertCompany(s.db, 'com_s', 'Appended'));
    assert.equal((other.prepare('SELECT count(*) AS n FROM audit_op').get() as { n: number }).n, JSON.parse(before)[0].length + 1, 'a normal append still works');
  } finally { other.close(); s.done(); }
});

test('a write inside an operation records full before and after images', () => {
  const s = setup();
  try {
    const { opId } = withOp(s.rt, s.db, () => {
      insertCompany(s.db, 'com_a', 'Acme');
      s.db.raw.prepare("UPDATE companies SET name = 'Acme Inc' WHERE id = 'com_a'").run();
    });
    const changes = s.db.raw.prepare('SELECT tbl, row_id, kind, "before" AS b, "after" AS a FROM audit_change WHERE op_id = ? ORDER BY id').all(opId) as { tbl: string; row_id: string; kind: string; b: string | null; a: string }[];
    assert.deepEqual(changes.map((c) => [c.tbl, c.row_id, c.kind]), [['companies', 'com_a', 'insert'], ['companies', 'com_a', 'update']]);
    assert.equal(changes[0]!.b, null);
    assert.equal(JSON.parse(changes[0]!.a).name, 'Acme');
    assert.equal(JSON.parse(changes[1]!.b!).name, 'Acme');
    assert.equal(JSON.parse(changes[1]!.a).name, 'Acme Inc');
    assert.deepEqual(Object.keys(JSON.parse(changes[1]!.a)).sort(), ['created_at', 'custom', 'domain', 'external', 'id', 'name', 'parent_id', 'tags', 'updated_at']);
    withOp(s.rt, s.db, () => s.db.raw.prepare("DELETE FROM companies WHERE id = 'com_a'").run());
    const del = s.db.raw.prepare("SELECT kind, \"before\" AS b, \"after\" AS a FROM audit_change WHERE kind = 'delete'").get() as { kind: string; b: string; a: string | null };
    assert.equal(JSON.parse(del.b).name, 'Acme Inc');
    assert.equal(del.a, null);
  } finally { s.done(); }
});

test('search_index follows inserts, updates and deletes', () => {
  const s = setup();
  try {
    assert.equal(s.db.fts, true);
    const hits = (term: string) => s.db.raw.prepare('SELECT entity_type, entity_id FROM search_index WHERE search_index MATCH ?').all(term).map((r) => ({ ...r }));
    withOp(s.rt, s.db, () => {
      s.db.raw.prepare("INSERT INTO people(id,name,email,created_at,updated_at) VALUES('per_a','Ada Lovelace','ada@example.com','t','t')").run();
    });
    assert.deepEqual(hits('lovelace'), [{ entity_type: 'people', entity_id: 'per_a' }]);
    withOp(s.rt, s.db, () => s.db.raw.prepare("UPDATE people SET name = 'Ada Byron' WHERE id = 'per_a'").run());
    assert.deepEqual(hits('lovelace'), []);
    assert.deepEqual(hits('byron'), [{ entity_type: 'people', entity_id: 'per_a' }]);
    withOp(s.rt, s.db, () => s.db.raw.prepare("DELETE FROM people WHERE id = 'per_a'").run());
    assert.deepEqual(hits('byron'), []);
    assert.equal((s.db.raw.prepare('SELECT count(*) AS n FROM search_index').get() as { n: number }).n, 0);
  } finally { s.done(); }
});

test('plain-table fallback when FTS5 is unavailable', () => {
  const s = setup({ ACRM_NO_FTS: '1' });
  try {
    assert.equal(s.db.fts, false);
    const row = s.db.raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'search_index'").get() as { sql: string };
    assert.doesNotMatch(row.sql, /VIRTUAL/i);
    withOp(s.rt, s.db, () => insertCompany(s.db, 'com_a', 'Acme Corp'));
    assert.deepEqual(s.db.raw.prepare('SELECT entity_type, entity_id, text FROM search_index').all().map((r) => ({ ...r })), [{ entity_type: 'companies', entity_id: 'com_a', text: 'Acme Corp ' }]);
    withOp(s.rt, s.db, () => s.db.raw.prepare("DELETE FROM companies WHERE id = 'com_a'").run());
    assert.equal((s.db.raw.prepare('SELECT count(*) AS n FROM search_index').get() as { n: number }).n, 0);
    // the mode is stored and read back on a later open
    s.db.close();
    delete s.rt.env.ACRM_NO_FTS;
    const again = openDb(s.rt);
    assert.equal(again.fts, false);
    again.close();
  } finally { s.dispose(); }
});

test('migrating an existing database writes a backup copy first', () => {
  const t = tempRuntime();
  openDb(t.rt, { create: true }).close();
  assert.equal(existsSync(t.rt.paths.backupsDir), false, 'a fresh database needs no backup');
  try {
    const v3: Migration = {
      version: NEXT, name: 'add_note',
      steps: [
        { kind: 'schema', sql: 'ALTER TABLE companies ADD COLUMN note TEXT' },
        { kind: 'data', run: (db, now) => { db.prepare("UPDATE agents SET updated_at = ? WHERE id = 'agt_system'").run(now); } },
      ],
    };
    const db = openDb(t.rt, { migrations: [...MIGRATIONS, v3] });
    assert.equal(db.schemaVersion(), NEXT);
    const backups = readdirSync(t.rt.paths.backupsDir);
    assert.equal(backups.length, 1);
    assert.match(backups[0]!, new RegExp(`^crm-v${LATEST}-.*\\.db$`));
    assert.equal(statSync(t.rt.paths.backupsDir).mode & 0o777, 0o700);
    // generated triggers picked up the new column
    const trig = db.raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'acrm_audit_companies_ins'").get() as { sql: string };
    assert.ok(trig.sql.includes("'note'"));
    db.close();
  } finally { t.dispose(); }
});

test('a failed migration rolls back completely and leaves the version unchanged', () => {
  const t = tempRuntime();
  try {
    openDb(t.rt, { create: true }).close();
    const bad: Migration = {
      version: NEXT, name: 'bad',
      steps: [{ kind: 'schema', sql: 'CREATE TABLE extra (id TEXT PRIMARY KEY)' }, { kind: 'data', run: () => { throw new Error('boom'); } }],
    };
    assert.throws(() => openDb(t.rt, { migrations: [...MIGRATIONS, bad] }), /boom/);
    const db = openDb(t.rt);
    assert.equal(db.schemaVersion(), LATEST);
    assert.equal(db.raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'extra'").get(), undefined);
    db.close();
  } finally { t.dispose(); }
});

test('non-ASCII values survive the change images', () => {
  const s = setup();
  try {
    const { opId } = withOp(s.rt, s.db, () => insertCompany(s.db, 'com_u', 'Zoë Müller 🎉'));
    const row = s.db.raw.prepare('SELECT "after" AS a FROM audit_change WHERE op_id = ?').get(opId) as { a: string };
    assert.equal(JSON.parse(row.a).name, 'Zoë Müller 🎉');
  } finally { s.done(); }
});

test('a database newer than this code is refused with schema_changed and left untouched', () => {
  const t = tempRuntime();
  try {
    const db = openDb(t.rt, { create: true });
    db.raw.exec('PRAGMA user_version = 99');
    db.close();
    const snapshot = () => ({ bytes: readFileSync(t.rt.paths.dbPath).toString('hex'), files: readdirSync(t.rt.paths.home).sort() });
    const before = snapshot();
    assert.throws(() => openDb(t.rt), (e: unknown) => e instanceof AcrmError && e.code === 'schema_changed' && e.hint.includes(`git -C ${t.rt.paths.appDir} pull --ff-only`) && /run the command that failed again/.test(e.hint) && !/acrm update/.test(e.hint));
    assert.deepEqual(snapshot(), before);
    const check = rawConnection(t.rt);
    assert.equal((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 99);
    check.close();
  } finally { t.dispose(); }
});

test('a schema step can drop a column of an audited table after a data step clears it', () => {
  const t = tempRuntime();
  try {
    openDb(t.rt, { create: true }).close();
    const v3: Migration = { version: NEXT, name: 'add_note', steps: [{ kind: 'schema', sql: 'ALTER TABLE companies ADD COLUMN note TEXT' }] };
    const v4: Migration = {
      version: NEXT + 1, name: 'drop_note',
      steps: [
        { kind: 'data', run: (db) => { db.exec('UPDATE companies SET note = NULL'); } },
        { kind: 'schema', sql: 'ALTER TABLE companies DROP COLUMN note' },
      ],
    };
    const db = openDb(t.rt, { migrations: [...MIGRATIONS, v3, v4] });
    assert.equal(db.schemaVersion(), NEXT + 1);
    const trig = db.raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'acrm_audit_companies_upd'").get() as { sql: string };
    assert.ok(!trig.sql.includes("'note'"));
    assert.equal(db.raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'acrm_audit_op_upd'").get() !== undefined, true, 'append-only guards are back');
    db.close();
  } finally { t.dispose(); }
});

test('schema step ops commit to the sql by hash; data step ops do not carry one', () => {
  const s = setup();
  try {
    const args = (s.db.raw.prepare("SELECT args FROM audit_op WHERE command = 'system.migrate' ORDER BY seq").all() as { args: string }[]).map((r) => JSON.parse(r.args));
    assert.equal(args[0].kind, 'schema');
    assert.equal(args[0].sql_sha256, sha256Hex((MIGRATIONS[0]!.steps[0] as { sql: string }).sql));
    assert.equal('sql_sha256' in args[1], false);
  } finally { s.done(); }
});

test('a schema step containing a row-changing statement is rejected and the database is unchanged', () => {
  const t = tempRuntime();
  try {
    openDb(t.rt, { create: true }).close();
    for (const sql of ["ALTER TABLE companies ADD COLUMN note TEXT; UPDATE companies SET name = 'x'", "-- c\n  delete from companies", 'REPLACE INTO policy(id,value,created_at,updated_at) VALUES(1,2,3,4)']) {
      t.clock.advance(1000); // each attempt writes its own backup file
      const bad: Migration = { version: NEXT, name: 'bad', steps: [{ kind: 'schema', sql }] };
      assert.throws(() => openDb(t.rt, { migrations: [...MIGRATIONS, bad] }), (e: unknown) => e instanceof AcrmError && e.code === 'internal' && /data step/.test(e.hint));
    }
    const db = openDb(t.rt);
    assert.equal(db.schemaVersion(), LATEST);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM pragma_table_info('companies') WHERE name = 'note'").get() as { n: number }).n, 0);
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM audit_op').get() as { n: number }).n, MIGRATION_OPS);
    db.close();
  } finally { t.dispose(); }
});

test('a fresh home is created 0700 and the database 0600, with its -wal and -shm files; an existing home is left as it is', (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const db = openDb(env.rt, { create: true });
  try {
    db.raw.exec("INSERT INTO meta(key, value) VALUES ('probe', '1')");
    assert.equal(statSync(env.rt.paths.home).mode & 0o777, 0o700);
    assert.equal(statSync(env.rt.paths.dbPath).mode & 0o777, 0o600);
    for (const suffix of ['-wal', '-shm']) assert.equal(statSync(`${env.rt.paths.dbPath}${suffix}`).mode & 0o777, 0o600, suffix);
  } finally { db.close(); }

  const old = makeEnv({ setup: false });
  t.after(old.dispose);
  mkdirSync(old.rt.paths.home, { mode: 0o755 });
  chmodSync(old.rt.paths.home, 0o755);
  openDb(old.rt, { create: true }).close();
  assert.equal(statSync(old.rt.paths.home).mode & 0o777, 0o755, 'an existing home is not changed');
  assert.equal(dirname(old.rt.paths.dbPath), old.rt.paths.home);
});
