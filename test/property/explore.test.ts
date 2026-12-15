import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { buildRegistry } from '../../src/commands/index.ts';
import { makeEnv } from '../helpers.ts';
import { MAX_ACTIONS, actionArb, runCalls, runsFrom } from './arbitraries.ts';

const SEQUENCES = 150;
const SEED = 42;
// Measured at this seed, 150 sequences, with the batch action at weight 7 (2026-12-15, with the key, scope, limit, merge, template, field, stakeholder, relation, erase, view, pipeline, product and line item actions, company parents, deals on a second pipeline, a revert of the newest batch at weight 1, and a field, a stakeholder, a relation, a template, a view, a pipeline, a product and a line item seeded in each sequence): 80 successful batches, 59 of them with 2+ changes, 8 successful reverts of a batch.
const BATCH_FLOOR = 35;
const MULTI_BATCH_FLOOR = 20;
const BATCH_REVERT_FLOOR = 4;

/**
 * Every mutating command this generator drives; the generator must get through each of them. The email and suppression commands have their own generator
 * (email.property.test.ts); the account commands need a provider sign-in and are covered in accounts.test.ts; the shell-only ones (setup, key recover)
 * need a terminal and are covered in their own tests.
 */
const MUTATIONS = buildRegistry().list().filter((c) => c.kind === 'write' && c.shellOnly === undefined && !/^(email|suppression|account) /.test(c.name)).map((c) => c.name);

test('the generator explores: most calls succeed, and multi-row work, reverts and every mutating command are reached', async () => {
  const stats = { calls: 0, ok: 0, multiRowOps: 0, reverts: 0, multiRowReverts: 0, forceMulti: 0, batches: 0, multiChangeBatches: 0, batchReverts: 0 };
  const okBy: Record<string, number> = Object.fromEntries(MUTATIONS.map((n) => [n, 0]));
  const sequences = fc.sample(fc.array(actionArb, { maxLength: MAX_ACTIONS, size: 'max' }), { numRuns: SEQUENCES, seed: SEED });
  for (const actions of sequences) {
    const env = makeEnv();
    const db = env.openRaw();
    try {
      const calls = await runCalls(env, actions);
      const changeCount = (op: string): number => ((db.raw.prepare('SELECT change_count AS n FROM audit_op WHERE id = ?').get(op) as { n: number } | undefined)?.n ?? 0);
      for (const c of calls) {
        stats.calls++;
        if (!c.envelope.ok) continue;
        stats.ok++;
        if (c.command in okBy) okBy[c.command]!++;
        if (!MUTATIONS.includes(c.command)) continue;
        if (changeCount(c.envelope.op!) >= 2) stats.multiRowOps++;
        if (c.command === 'audit revert' && changeCount(c.args.op as string) >= 2) stats.multiRowReverts++;
        if (c.command === 'audit revert') stats.reverts++;
        if (c.command === 'batch') {
          stats.batches++;
          if (changeCount(c.envelope.op!) >= 2) stats.multiChangeBatches++;
        }
        if (c.command === 'audit revert' && (db.raw.prepare('SELECT command FROM audit_op WHERE id = ?').get(c.args.op as string) as { command: string } | undefined)?.command === 'batch') stats.batchReverts++;
        if (/ delete$/.test(c.command) && c.args.force === true && (c.envelope.data as { deleted: string[] }).deleted.length > 1) stats.forceMulti++;
      }
    } finally { db.close(); env.dispose(); }
  }
  // Measured at this seed (150 sequences, 2026-12-15, with the same actions and seeds, and the forced-delete action at weight 6): 3915 calls, 2033 ok (52%), 334 ops with 2+ change rows,
  // 92 successful reverts, 29 of multi-row ops, 87 force deletes removing more than one row, and every mutating command succeeding at least 7 times (company merge, activity update and tier add the fewest).
  const note = JSON.stringify({ stats, okBy });
  assert.ok(stats.ok / stats.calls > 0.5, `ok rate ${stats.ok}/${stats.calls}: ${note}`);
  assert.ok(stats.multiRowOps >= 40, `ops with 2+ change rows: ${note}`);
  assert.ok(stats.reverts >= 40, `successful reverts: ${note}`);
  assert.ok(stats.multiRowReverts >= 5, `successful reverts of multi-row ops: ${note}`);
  assert.ok(stats.forceMulti >= 3, `force deletes removing more than one row: ${note}`);
  assert.ok(stats.batches >= BATCH_FLOOR, `successful batches: ${note}`);
  assert.ok(stats.multiChangeBatches >= MULTI_BATCH_FLOOR, `successful batches with 2+ changes: ${note}`);
  assert.ok(stats.batchReverts >= BATCH_REVERT_FLOOR, `successful reverts of a batch: ${note}`);
  for (const [name, n] of Object.entries(okBy)) assert.ok(n >= 3, `${name} succeeded ${n} times: ${note}`);
});

test('ACRM_PROP_RUNS must be a positive integer; a typo is an error, not the default', () => {
  assert.equal(runsFrom(undefined), 40);
  assert.equal(runsFrom('300'), 300);
  for (const bad of ['', 'abc', '0', '-5', '1.5', '30x', ' 30']) assert.throws(() => runsFrom(bad), /ACRM_PROP_RUNS must be a positive integer/, bad);
});
