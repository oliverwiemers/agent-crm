import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { verifyChain } from '../../src/core/audit.ts';
import { canonicalJson } from '../../src/core/json.ts';
import { diffAudited, replayInto } from '../../src/core/replay.ts';
import { auditedTables } from '../../src/core/triggers.ts';
import type { Envelope } from '../../src/core/types.ts';
import { makeEnv } from '../helpers.ts';
import type { TestEnv } from '../helpers.ts';
import { MAX_ACTIONS, RUNS, actionArb, runActions, runCalls, transcriptOf } from './arbitraries.ts';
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

async function assertVerifyCommand(env: TestEnv): Promise<void> {
  const verify = await env.run('audit verify');
  assert.ok(verify.ok, JSON.stringify(verify));
  const data = verify.data as { ok: boolean; chain_ok: boolean; replay: { ok: boolean; differences: string[] } };
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.chain_ok, true);
  assert.deepEqual(data.replay.differences, []);
}

test('I1: every audit_change belongs to an existing op, and change_count matches', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      await runActions(env, actions);
      const orphans = db.prepare('SELECT count(*) AS n FROM audit_change c LEFT JOIN audit_op o ON o.id = c.op_id WHERE o.id IS NULL').get() as { n: number };
      assert.equal(orphans.n, 0, 'audit_change rows without an op');
      const off = db.prepare('SELECT o.seq, o.change_count, (SELECT count(*) FROM audit_change c WHERE c.op_id = o.id) AS n FROM audit_op o WHERE o.change_count != (SELECT count(*) FROM audit_change c WHERE c.op_id = o.id)').all();
      assert.deepEqual(off, [], 'ops whose change_count differs from their change rows');
      // Exactly one change row per row change: replaying the changes must give the live rows (I2), and no change is recorded twice.
      const dup = db.prepare('SELECT op_id, tbl, row_id, kind, "before", "after", count(*) AS n FROM audit_change GROUP BY op_id, tbl, row_id, kind, "before", "after", id HAVING n > 1').all();
      assert.deepEqual(dup, []);
      assert.equal(verifyChain(db).ok, true);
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
      await assertVerifyCommand(env);
    });
  }), params);
});

test('I3: the chain verifies after any sequence', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      const envelopes = await runActions(env, actions);
      const report = verifyChain(db);
      assert.deepEqual(report.problems, []);
      assert.equal(report.ops, (db.prepare('SELECT count(*) AS n FROM audit_op').get() as { n: number }).n);
      // every call, including failures and refusals the pipeline could attribute, left an op; gapless seq is part of verifyChain
      assert.ok(report.ops >= envelopes.filter((e) => e.op !== undefined).length);
      const head = await env.run('audit head');
      assert.ok(head.ok, JSON.stringify(head));
      assert.equal((head.data as { hash: string }).hash, report.head);
      await assertVerifyCommand(env);
    });
  }), params);
});

interface Tamper { table: 'op' | 'change'; how: 'edit' | 'delete' | 'swap'; row: number; col: number; other: number; variant: number }
const tamperArb: fc.Arbitrary<Tamper> = fc.record({
  table: fc.constantFrom('op', 'change'), how: fc.constantFrom('edit', 'delete', 'swap'),
  row: fc.nat(10_000), col: fc.nat(40), other: fc.nat(10_000), variant: fc.nat(3),
});

const OP_COLUMNS = ['seq', 'id', 'ts', 'agent_id', 'agent_name', 'session', 'interface', 'command', 'args', 'reason', 'attest_human', 'ok', 'error_code', 'result_summary', 'parent_op', 'evidence', 'schema_version', 'change_count', 'prev_hash', 'hash'];
// audit_change.id is not a content column: changing it only matters through ordering, which the swap case covers.
const CHANGE_COLUMNS = ['op_id', 'tbl', 'row_id', 'kind', 'before', 'after'];
const JSON_COLUMNS = ['args', 'result_summary', 'evidence', 'before', 'after'];

/** A different value for the cell: never one that breaks a NOT NULL or UNIQUE constraint, so the tamper itself always applies. */
function otherValue(column: string, value: unknown, variant: number): unknown {
  const candidates: unknown[] = [];
  if (typeof value === 'number') candidates.push(...(column === 'seq' ? [value + 1000, value + 2000] : [value + 1, value - 1, 0, 7]));
  else if (typeof value === 'string') {
    candidates.push(`${value}x`, `x${value}`);
    if (JSON_COLUMNS.includes(column)) candidates.push('{"tampered":true}', 'null', '[]');
    candidates.push(value.toUpperCase(), value.slice(0, -1));
  } else candidates.push('x', '{"tampered":true}');
  const nullable = !['seq', 'id', 'ts', 'interface', 'command', 'ok', 'schema_version', 'change_count', 'hash', 'op_id', 'tbl', 'row_id', 'kind'].includes(column);
  if (nullable && value !== null && variant % 2 === 1) candidates.unshift(null);
  const differing = candidates.filter((c) => c !== value && !(typeof c === 'string' && typeof value === 'string' && JSON_COLUMNS.includes(column) && sameJson(c, value)));
  return differing[variant % differing.length];
}

function sameJson(a: string, b: string): boolean {
  try { return canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b)); } catch { return false; }
}

test('I3: flipping any one field of any one audit row makes verify fail', async () => {
  await fc.assert(fc.asyncProperty(fc.array(actionArb, { maxLength: 25, size: 'max' }), tamperArb, async (actions, t) => {
    await withEnv(async (env, db) => {
      await runActions(env, actions);
      assert.equal(verifyChain(db).ok, true, 'the chain must be clean before tampering');
      const tamper = new DatabaseSync(env.rt.paths.dbPath);
      try {
        for (const trigger of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) tamper.exec(`DROP TRIGGER acrm_${trigger}`);
        const table = t.table === 'op' ? 'audit_op' : 'audit_change';
        const key = t.table === 'op' ? 'seq' : 'id';
        const rows = tamper.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all().map((r) => ({ ...r })) as Record<string, unknown>[];
        const row = rows[t.row % rows.length]!;
        const describe = `${t.how} ${table} ${key}=${String(row[key])}`;
        if (t.how === 'edit') {
          // fast-check picks the row; every column of that row is then flipped in turn, in every way otherValue knows, and restored
          const columns = t.table === 'op' ? OP_COLUMNS : CHANGE_COLUMNS;
          let at = row[key] as number; // where the row currently is; flipping the key column itself moves it
          const flip = (column: string, value: unknown): void => {
            tamper.prepare(`UPDATE ${table} SET "${column}" = ? WHERE ${key} = ?`).run(value as null, at);
            if (column === key) at = value as number;
          };
          for (const column of columns) {
            for (let variant = 0; variant < 8; variant++) {
              const value = otherValue(column, row[column], variant);
              if (value === row[column]) continue;
              flip(column, value);
              assertDetected(db, `${describe} column ${column}: ${String(row[column])} -> ${String(value)}`);
              flip(column, row[column]);
            }
          }
          assert.equal(verifyChain(db).ok, true, 'the restored chain must verify again');
          const column = columns[t.col % columns.length]!;
          flip(column, otherValue(column, row[column], t.variant));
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
            // two changes of different ops exchange ops (swapping their ids alone would change no op's ordered list)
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
      if (opId === undefined) return;
      const revert = await env.run('audit revert', { op: opId }, { reason: 'property revert' });
      const now = snapshot(db);
      if (revert.ok) {
        assert.equal(now, before, `revert of ${last.command} did not restore the previous state`);
      } else {
        assert.equal(now, after, `a refused revert of ${last.command} changed audited tables: ${JSON.stringify(revert)}`);
        const row = db.prepare('SELECT ok, change_count FROM audit_op WHERE id = ?').get(opId) as { ok: number; change_count: number };
        const def = env.registry.get(last.command);
        const never = def !== undefined && (def.sensitive === true || def.revertible === false);
        assert.ok(never || !(row.ok === 1 && row.change_count > 0), `the last op changed rows, nothing came after it, and revert still refused: ${JSON.stringify(revert)}`);
      }
      assertFaithful(db, 'after revert: ');
      await assertVerifyCommand(env);
    });
  }), params);
});

test('I11: repeating any successful write with the same idempotency key returns the same envelope and adds no changes', async () => {
  await fc.assert(fc.asyncProperty(sequence, async (actions) => {
    await withEnv(async (env, db) => {
      const count = (): number => (db.prepare('SELECT count(*) AS n FROM audit_change').get() as { n: number }).n;
      await runCalls(env, actions, { after: async (call) => {
        if (!call.envelope.ok || call.globals.idempotencyKey === undefined || /^(person|company|deal|activity|task) (get|list)$|^(search|brief)$/.test(call.command)) return;
        const changes = count();
        const state = snapshot(db);
        const again = await env.run(call.command, call.args, call.globals);
        assert.deepEqual(again, call.envelope, `repeating ${call.command} with key ${call.globals.idempotencyKey} gave another result`);
        assert.equal(count(), changes, 'the repeat added audit_change rows');
        assert.equal(snapshot(db), state, 'the repeat changed audited tables');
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
