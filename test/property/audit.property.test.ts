import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { verifyChain } from '../../src/core/audit.ts';
import { canonicalJson } from '../../src/core/json.ts';
import { diffAudited, replayInto } from '../../src/core/replay.ts';
import { auditedTables, triggerProblems } from '../../src/core/triggers.ts';
import type { Envelope } from '../../src/core/types.ts';
import { makeEnv } from '../helpers.ts';
import type { TestEnv } from '../helpers.ts';
import { MAX_ACTIONS, RUNS, actionArb, runActions, runCalls, seedFixture, transcriptOf } from './arbitraries.ts';
import { columnsOf, sweepRow } from './tamper.ts';
import type { Action } from './arbitraries.ts';

const sequence = fc.array(actionArb, { maxLength: MAX_ACTIONS, size: 'max' });
const params = { numRuns: RUNS };

/** Runs `body` in a fresh environment and always cleans it up. */
async function withEnv(body: (env: TestEnv, db: DatabaseSync) => Promise<void>): Promise<void> {
  const env = makeEnv();
  const db = env.openRaw();
  try { await body(env, db.raw); } catch (e) {
    if (e instanceof Error) e.message += `\nsequence that led here:\n${transcriptOf(env)}`;
    throw e;
  } finally { db.close(); env.dispose(); }
}

/** Every audited table, rows in id order, as one comparable string. */
function snapshot(db: DatabaseSync): string {
  const out: Record<string, unknown[]> = {};
  for (const table of auditedTables(db)) {
    const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => `quote("${c.name}") AS "${c.name}"`);
    out[table] = db.prepare(`SELECT ${columns.join(', ')} FROM "${table}" ORDER BY id`).all().map((r) => ({ ...r }));
  }
  return canonicalJson(out);
}

/** The pure core: the chain verifies and a replay into an empty database reproduces every audited table. */
function assertFaithful(db: DatabaseSync, label = ''): void {
  const chain = verifyChain(db);
  assert.deepEqual(chain.problems, [], `${label}chain problems`);
  const target = new DatabaseSync(':memory:');
  try {
    replayInto(db, target);
    assert.deepEqual(diffAudited(db, target), [], `${label}replay differences`);
  } finally { target.close(); }
}

/** Random command sequences never change a trigger: the database still holds exactly the triggers this version generates. */
function assertTriggers(db: DatabaseSync): void {
  assert.deepEqual(triggerProblems(db), [], 'trigger problems');
}

async function assertVerifyCommand(env: TestEnv): Promise<void> {
  const verify = await env.run('audit verify');
  assert.ok(verify.ok, JSON.stringify(verify));
  const data = verify.data as { ok: boolean; chain_ok: boolean; replay: { ok: boolean; differences: string[] } };
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.chain_ok, true);
  assert.deepEqual(data.replay.differences, []);
}

/** Per row, in log order: the first change is an insert with no before image, every later one starts from the previous after image, and nothing follows a delete except an insert. */
function assertRowHistories(db: DatabaseSync): void {
  const rows = db.prepare('SELECT c.id, c.tbl, c.row_id, c.kind, c."before" AS before, c."after" AS after FROM audit_change c JOIN audit_op o ON o.id = c.op_id ORDER BY o.seq, c.id').all() as
    { id: number; tbl: string; row_id: string; kind: string; before: string | null; after: string | null }[];
  const image = (text: string | null): string | null => (text === null ? null : canonicalJson(JSON.parse(text)));
  const last = new Map<string, string | null>(); // null: the row does not exist now
  for (const c of rows) {
    const key = `${c.tbl} ${c.row_id}`;
    const now = last.get(key) ?? null;
    const where = `change ${c.id} (${c.kind} of ${key})`;
    if (c.kind === 'insert') {
      assert.equal(now, null, `${where}: the row already exists`);
      assert.equal(c.before, null, `${where}: an insert has a before image`);
      assert.notEqual(c.after, null, `${where}: an insert has no after image`);
    } else {
      assert.notEqual(now, null, `${where}: the row does not exist`);
      assert.equal(image(c.before), now, `${where}: the before image is not the previous after image`);
      if (c.kind === 'delete') assert.equal(c.after, null, `${where}: a delete has an after image`);
      else assert.notEqual(c.after, null, `${where}: an update has no after image`);
    }
    last.set(key, c.kind === 'delete' ? null : image(c.after));
  }
}

test('I1: every audit_change belongs to an existing op, and change_count matches', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      await runActions(env, actions);
      const orphans = db.prepare('SELECT count(*) AS n FROM audit_change c LEFT JOIN audit_op o ON o.id = c.op_id WHERE o.id IS NULL').get() as { n: number };
      assert.equal(orphans.n, 0, 'audit_change rows without an op');
      const off = db.prepare('SELECT o.seq, o.change_count, (SELECT count(*) FROM audit_change c WHERE c.op_id = o.id) AS n FROM audit_op o WHERE o.change_count != (SELECT count(*) FROM audit_change c WHERE c.op_id = o.id)').all();
      assert.deepEqual(off, [], 'ops whose change_count differs from their change rows');
      // Exactly one change row per row change, each continuing from the one before it: a duplicated, missing or misordered change breaks the chain of images.
      assertRowHistories(db);
      assert.equal(verifyChain(db).ok, true);
      assertTriggers(db);
      await assertVerifyCommand(env);
    });
  }), params);
});

test('I2: replaying the log reproduces every audited table exactly', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      await runActions(env, actions);
      const target = new DatabaseSync(':memory:');
      try {
        replayInto(db, target);
        assert.deepEqual(diffAudited(db, target), []);
      } finally { target.close(); }
      assertTriggers(db);
      await assertVerifyCommand(env);
    });
  }), params);
});

test('I3: the chain verifies after any sequence', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      const calls = await runCalls(env, actions);
      const envelopes = calls.map((c) => c.envelope);
      const report = verifyChain(db);
      assert.deepEqual(report.problems, []);
      assertTriggers(db);
      assert.equal(report.ops, (db.prepare('SELECT count(*) AS n FROM audit_op').get() as { n: number }).n);
      // every write call, refusals and failures included, returns an op id and has a row in audit_op; ids are distinct, except that
      // a repeated idempotency key answers with the stored envelope of the first call
      const seen = new Set<string>();
      for (const [i, e] of envelopes.entries()) {
        const call = calls[i]!;
        const def = env.registry.get(call.command);
        if (def === undefined || (def.kind !== 'write' && def.kind !== 'staged')) continue;
        assert.ok(e.op !== undefined, `${call.command} returned no op id: ${JSON.stringify(e)}`);
        assert.ok(db.prepare('SELECT 1 AS x FROM audit_op WHERE id = ?').get(e.op), `op ${e.op} of ${call.command} is not in audit_op`);
        if (call.globals.idempotencyKey === undefined) {
          assert.ok(!seen.has(e.op), `op ${e.op} returned twice`);
          seen.add(e.op);
        }
      }
      const head = await env.run('audit head');
      assert.ok(head.ok, JSON.stringify(head));
      assert.equal((head.data as { hash: string }).hash, report.head);
      await assertVerifyCommand(env);
    });
  }), params);
});

interface Tamper { table: 'op' | 'change'; how: 'edit' | 'delete' | 'swap'; row: number; other: number }
const tamperArb: fc.Arbitrary<Tamper> = fc.record({
  table: fc.constantFrom('op', 'change'), how: fc.constantFrom('edit', 'delete', 'swap'), row: fc.nat(10_000), other: fc.nat(10_000),
});

const DROP = ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del'];

test('I3: flipping any one field of any one audit row makes verify fail', async () => {
  await fc.assert(fc.asyncProperty(fc.array(actionArb, { maxLength: 15, size: 'max' }), tamperArb, async (actions, t) => {
    await withEnv(async (env, db) => {
      await runActions(env, actions);
      assert.equal(verifyChain(db).ok, true, 'the chain must be clean before tampering');
      const tamper = new DatabaseSync(env.rt.paths.dbPath);
      try {
        for (const trigger of DROP) tamper.exec(`DROP TRIGGER acrm_${trigger}`);
        const table = t.table === 'op' ? 'audit_op' : 'audit_change';
        const key = t.table === 'op' ? 'seq' : 'id';
        const rows = tamper.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all().map((r) => ({ ...r })) as Record<string, unknown>[];
        const row = rows[t.row % rows.length]!;
        const describe = `${t.how} ${table} ${key}=${String(row[key])}`;
        if (t.how === 'edit') {
          // fast-check picks the row; every column of it (from the schema) is then overwritten with every kind of candidate, and restored
          const report = sweepRow(tamper, db, table, key, row);
          assert.deepEqual(report.undetected, [], `${describe}: edits verifyChain did not notice`);
          assert.equal(verifyChain(db).ok, true, 'the restored chain must verify again');
          tamper.prepare(`UPDATE ${table} SET ${t.table === 'op' ? 'hash' : '"after"'} = coalesce(${t.table === 'op' ? 'hash' : '"after"'}, '') || 'x' WHERE ${key} = ?`).run(row[key] as number);
        } else if (t.how === 'delete') {
          // The one documented limit: deleting the LAST op when it has no change rows leaves a shorter but internally valid
          // chain; only an external anchor (`audit head`) can reveal it. Everything else must be detected.
          const lastOpWithoutChanges = t.table === 'op' && row === rows[rows.length - 1] && row.change_count === 0;
          fc.pre(!lastOpWithoutChanges);
          tamper.prepare(`DELETE FROM ${table} WHERE ${key} = ?`).run(row[key] as number);
          assertDetected(db, describe);
        } else {
          const other = rows[t.other % rows.length]!;
          const same = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => Object.keys(a).filter((k) => k !== key).every((k) => a[k] === b[k]);
          fc.pre(row !== other && !same(row, other));
          if (t.table === 'change' && row.op_id !== other.op_id) {
            // two changes of different ops exchange ops
            tamper.prepare('UPDATE audit_change SET op_id = ? WHERE id = ?').run(other.op_id as string, row.id as number);
            tamper.prepare('UPDATE audit_change SET op_id = ? WHERE id = ?').run(row.op_id as string, other.id as number);
          } else {
            tamper.exec(`UPDATE ${table} SET ${key} = -1 WHERE ${key} = ${String(row[key])}`);
            tamper.exec(`UPDATE ${table} SET ${key} = ${String(row[key])} WHERE ${key} = ${String(other[key])}`);
            tamper.exec(`UPDATE ${table} SET ${key} = ${String(other[key])} WHERE ${key} = -1`);
          }
          assertDetected(db, `swap ${table} ${key}=${String(row[key])} with ${key}=${String(other[key])}`);
        }
        const verify = await env.run('audit verify');
        assert.ok(verify.ok && (verify.data as { ok: boolean }).ok === false, `audit verify still passes after the tamper: ${JSON.stringify(verify)}`);
      } finally { tamper.close(); }
    });
  }), params);
});

test('I4: replacing any audit row from a plain connection (INSERT OR REPLACE, REPLACE, upsert) is refused and leaves the log as it was', async () => {
  const replaceArb = fc.record({ table: fc.constantFrom('audit_op', 'audit_change'), verb: fc.constantFrom('INSERT OR REPLACE', 'REPLACE', 'UPSERT'), row: fc.nat(10_000), column: fc.nat(100) });
  await fc.assert(fc.asyncProperty(fc.array(actionArb, { maxLength: 15, size: 'max' }), replaceArb, async (actions, r) => {
    await withEnv(async (env, db) => {
      await runActions(env, actions);
      const plain = new DatabaseSync(env.rt.paths.dbPath);
      try {
        const key = r.table === 'audit_op' ? 'seq' : 'id';
        const rows = plain.prepare(`SELECT * FROM ${r.table} ORDER BY ${key}`).all().map((x) => ({ ...x })) as Record<string, unknown>[];
        const row = rows[r.row % rows.length]!;
        const columns = Object.keys(row);
        const changed = columns.filter((c) => c !== key)[r.column % (columns.length - 1)]!;
        const values = columns.map((c) => (c === changed ? 'tampered' : row[c])) as never[];
        const list = columns.map((c) => `"${c}"`).join(', ');
        const marks = columns.map(() => '?').join(', ');
        const sql = r.verb === 'UPSERT'
          ? `INSERT INTO ${r.table}(${list}) VALUES (${marks}) ON CONFLICT(${key}) DO UPDATE SET "${changed}" = excluded."${changed}"`
          : `${r.verb} INTO ${r.table}(${list}) VALUES (${marks})`;
        const before = snapshotLog(plain);
        assert.throws(() => plain.prepare(sql).run(...values), /append-only/, `${r.verb} on ${r.table} ${key}=${String(row[key])} (${changed})`);
        assert.equal(snapshotLog(plain), before, 'the log is unchanged');
      } finally { plain.close(); }
      assert.equal(verifyChain(db).ok, true);
    });
  }), params);
});

function snapshotLog(db: DatabaseSync): string {
  return canonicalJson([db.prepare('SELECT * FROM audit_op ORDER BY seq').all(), db.prepare('SELECT * FROM audit_change ORDER BY id').all()]);
}

test('I3: every column of audit_op and audit_change is covered by the chain (a column added later cannot slip outside it)', async () => {
  const env = makeEnv();
  const db = env.openRaw();
  const tamper = new DatabaseSync(env.rt.paths.dbPath);
  try {
    const fx = await seedFixture(env, 'cover');
    await env.run('person add', {});
    await env.ok('company delete', { id: fx.company, force: true });
    await env.ok('audit revert', { op: ((await env.ok('audit log', { command: 'company delete' })).items[0] as { op: string }).op }, { reason: 'cover' });
    for (const trigger of DROP) tamper.exec(`DROP TRIGGER acrm_${trigger}`);
    for (const [table, key] of [['audit_op', 'seq'], ['audit_change', 'id']] as const) {
      const rows = tamper.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all().map((r) => ({ ...r })) as Record<string, unknown>[];
      const picks = new Set<Record<string, unknown>>([rows[0]!, rows[Math.floor(rows.length / 2)]!, rows[rows.length - 1]!]);
      if (table === 'audit_op') picks.add(rows.find((r) => r.ok === 0)!);
      else picks.add(rows.find((r) => r.kind === 'update')!);
      const columns = columnsOf(tamper, table);
      const applied = new Set<string>();
      for (const row of picks) {
        const report = sweepRow(tamper, db.raw, table, key, row, columns);
        assert.deepEqual(report.undetected, [], `${table}: edits verifyChain did not notice`);
        for (const name of Object.keys(report.applied)) applied.add(name);
      }
      assert.deepEqual(columns.map((c) => c.name).filter((c) => !applied.has(c)), [], `${table}: columns for which no tamper could be applied (the check would be vacuous)`);
    }
  } finally { tamper.close(); db.close(); env.dispose(); }
});

function assertDetected(db: DatabaseSync, what: string): void {
  assert.equal(verifyChain(db).ok, false, `verifyChain did not notice: ${what}`);
}

test('I10: reverting the last write op restores the exact previous state of all audited tables', async () => {
  await fc.assert(fc.asyncProperty(fc.array(actionArb, { minLength: 1, maxLength: MAX_ACTIONS, size: 'max' }), async (actions) => {
    await withEnv(async (env, db) => {
      let before = '';
      const calls = await runCalls(env, actions, { before: (i) => { if (i === actions.length - 1) before = snapshot(db); } });
      const last = calls[calls.length - 1]!;
      const after = snapshot(db);
      const opId = last.envelope.op;
      if (opId !== undefined) {
        const revert = await env.run('audit revert', { op: opId }, { reason: 'property revert' });
        const now = snapshot(db);
        if (revert.ok) {
          assert.equal(now, before, `revert of ${last.command} did not restore the previous state`);
        } else {
          assert.equal(now, after, `a refused revert of ${last.command} changed audited tables: ${JSON.stringify(revert)}`);
          const row = db.prepare('SELECT ok, change_count FROM audit_op WHERE id = ?').get(opId) as { ok: number; change_count: number };
          const def = env.registry.get(last.command);
          // An op that put an address on the never-email list is never reverted either (I19: only suppression remove lifts it).
          const suppresses = db.prepare("SELECT 1 FROM audit_change WHERE op_id = ? AND tbl = 'suppressions' AND kind = 'insert'").get(opId) !== undefined;
          const never = suppresses || (def !== undefined && (def.sensitive === true || def.revertible === false));
          assert.ok(never || !(row.ok === 1 && row.change_count > 0), `the last op changed rows, nothing came after it, and revert still refused: ${JSON.stringify(revert)}`);
        }
      }

      // Sensitive and non-revertible commands are never reverted: every successful one in the sequence is refused as not_revertible, and nothing changes.
      const never = new Set<string>();
      for (const c of calls) {
        const def = env.registry.get(c.command);
        if (c.envelope.ok && c.envelope.op !== undefined && def !== undefined && (def.sensitive === true || def.revertible === false)) never.add(c.envelope.op);
      }
      for (const op of never) {
        const state = snapshot(db);
        const refused = await env.run('audit revert', { op }, { reason: 'property revert' });
        assert.ok(!refused.ok && refused.error.code === 'not_revertible', `revert of a sensitive or non-revertible op ${op} was not refused as not_revertible: ${JSON.stringify(refused)}`);
        assert.equal(snapshot(db), state, 'a refused revert changed audited tables');
      }

      // A multi-row operation, whatever state the sequence left: a company with a person, deal, task and activity is force-deleted, then reverted.
      const fx = await seedFixture(env, 'forced');
      const beforeDelete = snapshot(db);
      const deleted = await env.run('company delete', { id: fx.company, force: true });
      assert.ok(deleted.ok, JSON.stringify(deleted));
      const rowsChanged = (db.prepare('SELECT change_count AS n FROM audit_op WHERE id = ?').get(deleted.op!) as { n: number }).n;
      assert.ok(rowsChanged >= 5, `the forced delete changed only ${rowsChanged} rows`);
      const undone = await env.run('audit revert', { op: deleted.op! }, { reason: 'property revert' });
      assert.ok(undone.ok, `reverting a multi-row op failed: ${JSON.stringify(undone)}`);
      assert.equal(snapshot(db), beforeDelete, 'reverting the multi-row forced delete did not restore the previous state');
      assertFaithful(db, 'after revert: ');
      await assertVerifyCommand(env);
    });
  }), params);
});

/** Failures that come before an idempotency key is looked at: the call never reached the key. */
const BEFORE_THE_KEY = new Set(['usage', 'unknown_agent', 'agent_disabled', 'permission_denied', 'validation', 'reason_required', 'attestation_required']);

test('I11: repeating any successful write with the same idempotency key returns the same envelope and adds no changes', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      const count = (): number => (db.prepare('SELECT count(*) AS n FROM audit_change').get() as { n: number }).n;
      // The pipeline claims a key only when a write command succeeds (auth, validation and the handler all passed): the key then
      // belongs to that agent, command and validated arguments. Later calls with the key must repeat exactly that call or be an idempotency_conflict.
      const claimed = new Map<string, { as: string; command: string; args: string; envelope: Envelope; erasures: number }>();
      // An erasure blanks stored answers that name the person: the key stays claimed, and a repeat replays the blanked answer.
      let erasures = 0;
      let stateBefore = '';
      await runCalls(env, actions, { before: () => { stateBefore = snapshot(db); }, after: async (call) => {
        if (call.command === 'person erase' && call.envelope.ok) erasures++;
        const key = call.globals.idempotencyKey;
        const def = env.registry.get(call.command);
        if (key === undefined || def === undefined || def.kind !== 'write') return;
        const mine = { as: call.globals.as ?? 'tester', command: call.command, args: canonicalJson(call.args) };
        const owner = claimed.get(key);
        if (owner !== undefined) {
          if (owner.as === mine.as && owner.command === mine.command && owner.args === mine.args) {
            // the claiming agent may have been disabled or demoted since: that is refused before the key is looked up
            const e = call.envelope;
            if (owner.erasures < erasures) assert.ok(e.ok === owner.envelope.ok || (!e.ok && BEFORE_THE_KEY.has(e.error.code)), `reusing key ${key} for the same call after an erasure gave ${JSON.stringify(e)}`);
            else if (e.ok || !BEFORE_THE_KEY.has(e.error.code)) assert.deepEqual(e, owner.envelope, `reusing key ${key} for the same call gave another result`);
          } else {
            const e = call.envelope;
            assert.ok(!e.ok, `key ${key} was claimed by ${owner.command} ${owner.args} as ${owner.as} and reused by ${call.command} ${mine.args} as ${mine.as}, and the call succeeded`);
            assert.ok(e.error.code === 'idempotency_conflict' || BEFORE_THE_KEY.has(e.error.code), `reusing key ${key} for another call gave ${e.error.code}`);
            assert.equal(snapshot(db), stateBefore, 'the call that reused the key changed audited tables');
          }
          return;
        }
        if (!call.envelope.ok) return;
        claimed.set(key, { ...mine, envelope: call.envelope, erasures });

        const changes = count();
        const state = snapshot(db);
        const again = await env.run(call.command, call.args, call.globals);
        assert.deepEqual(again, call.envelope, `repeating ${call.command} with key ${key} gave another result`);
        assert.equal(count(), changes, 'the repeat added audit_change rows');
        assert.equal(snapshot(db), state, 'the repeat changed audited tables');

        // the same key for a different command is a conflict and changes nothing
        const probe = call.command === 'company add' ? ['task add', { title: 'conflict probe' }] as const : ['company add', { name: 'conflict probe' }] as const;
        const clash = await env.run(probe[0], { ...probe[1] }, call.globals);
        assert.ok(!clash.ok && clash.error.code === 'idempotency_conflict', `key ${key} reused for ${probe[0]}: ${JSON.stringify(clash)}`);
        assert.equal(snapshot(db), state, 'the conflicting call changed audited tables');
      } });
      assertFaithful(db);
      await assertVerifyCommand(env);
    });
  }), params);
});

test('I13: no two people share an email and no two companies share a domain', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      await runActions(env, actions);
      const people = db.prepare('SELECT lower(email) AS e, count(*) AS n FROM people WHERE email IS NOT NULL GROUP BY lower(email) HAVING n > 1').all();
      const companies = db.prepare('SELECT lower(domain) AS d, count(*) AS n FROM companies WHERE domain IS NOT NULL GROUP BY lower(domain) HAVING n > 1').all();
      assert.deepEqual(people, []);
      assert.deepEqual(companies, []);
      await assertVerifyCommand(env);
    });
  }), params);
});

test('I16: every envelope round-trips through JSON and has ok plus data or error', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env) => {
      const envelopes = await runActions(env, actions);
      for (const e of envelopes) {
        assert.deepEqual(JSON.parse(JSON.stringify(e)), e);
        assert.equal(typeof e.ok, 'boolean');
        if (e.ok) assert.ok('data' in e, JSON.stringify(e));
        else {
          assert.equal(typeof e.error.code, 'string');
          assert.equal(typeof e.error.message, 'string');
          assert.equal(typeof e.error.hint, 'string');
        }
      }
      // the front end prints exactly one JSON object, for a success and for a failure
      for (const argv of [['audit', 'verify', '--as', 'tester'], ['person', 'add', '--as', 'ghost'], ['person', 'add', '--as', 'tester']]) {
        const r = await env.cli(argv);
        assert.ok(r.stdout.endsWith('\n') && !r.stdout.slice(0, -1).includes('\n'), `${argv.join(' ')}: ${r.stdout}`);
        const parsed = JSON.parse(r.stdout) as { ok: boolean };
        assert.equal(typeof parsed.ok, 'boolean');
      }
      await assertVerifyCommand(env);
    });
  }), params);
});

test('failed commands leave audited tables untouched', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      let state = '';
      await runCalls(env, actions, {
        before: () => { state = snapshot(db); },
        after: (call) => {
          if (!call.envelope.ok) assert.equal(snapshot(db), state, `${call.command} ${JSON.stringify(call.args)} failed (${JSON.stringify(call.envelope)}) but changed audited tables`);
        },
      });
      assertFaithful(db);
      await assertVerifyCommand(env);
    });
  }), params);
});

// Text around every place where stored text is cut (names 100, refusals 200, sessions and keys 200, reasons 2000): an astral
// character or a lone surrogate sits just before, on or just after the cut, in each text field a caller controls.
const CUTS = [100, 200, 2000];
const SPECIALS = ['🎉', '\ud83c', '\udc00', '\udc00\ud83c', 'é'];
const awkwardText = fc.record({ cut: fc.constantFrom(...CUTS), offset: fc.integer({ min: -2, max: 1 }), special: fc.constantFrom(...SPECIALS), tail: fc.integer({ min: 0, max: 3 }) })
  .map(({ cut, offset, special, tail }) => `${'a'.repeat(Math.max(0, cut + offset))}${special}${'b'.repeat(tail)}`);
const FIELDS = ['reason', 'session', 'idempotencyKey', 'attestHuman', 'as', 'command', 'arg name', 'arg value'] as const;

test('I3: a refused or accepted call with awkward text in any caller field leaves audit verify ok', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...FIELDS), awkwardText, fc.boolean(), async (field, text, short) => {
    await withEnv(async (env, db) => {
      await env.ok('agent whoami');
      const value = short ? text.slice(-3) : text;
      const command = field === 'command' ? `person ${value}` : 'person add';
      const args: Record<string, unknown> = field === 'arg name' ? { name: 'Ada', [value]: 1 } : { name: field === 'arg value' ? value : 'Ada' };
      const globals = field === 'command' || field.startsWith('arg') ? {} : { [field]: value };
      await env.run(command, args, globals);
      assert.deepEqual(verifyChain(db).problems, [], `${field} ${JSON.stringify(value.slice(-6))}`);
    });
  }), params);
});
