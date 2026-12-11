import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { triggerProblems } from '../../src/core/triggers.ts';
import { makeEnv, rawConnection } from '../helpers.ts';
import { RUNS, actionArb, runCalls, transcriptOf } from './arbitraries.ts';

interface Damage { which: number; how: 'drop' | 'alter' }
const damageArb: fc.Arbitrary<Damage> = fc.record({ which: fc.nat(10_000), how: fc.constantFrom('drop', 'alter') });

/** The newest operation, as "seq:hash", and how many there are. */
function headOf(raw: ReturnType<typeof rawConnection>): string {
  const row = raw.prepare('SELECT seq, hash, (SELECT COUNT(*) FROM audit_op) AS n FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string; n: number };
  return `${row.n}:${row.seq}:${row.hash}`;
}

test('I21: while a trigger is missing or changed, no command appends an operation, no write succeeds, and reads still answer', async () => {
  await fc.assert(fc.asyncProperty(damageArb, fc.array(actionArb, { minLength: 1, maxLength: 20 }), async (damage, actions) => {
    const env = makeEnv();
    const raw = rawConnection(env.rt);
    try {
      let before = '';
      await runCalls(env, actions, {
        before(index) {
          if (index !== 0) return;
          const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
          const name = names[damage.which % names.length]!;
          const sql = (raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as { sql: string }).sql;
          raw.exec(`DROP TRIGGER "${name}"`);
          if (damage.how === 'alter') {
            assert.ok(sql.includes('BEGIN'), `${name} has a body`);
            raw.exec(sql.replace('BEGIN', 'BEGIN SELECT 1;'));
          }
          assert.notDeepEqual(triggerProblems(raw), [], `damaging ${name} by ${damage.how} is seen`);
          before = headOf(raw);
        },
        after(call) {
          const def = env.registry.get(call.command);
          assert.equal(headOf(raw), before, `${call.command} appended an operation`);
          const e = call.envelope;
          assert.equal('op' in e, false, `${call.command} answered with an op`);
          if (def !== undefined && (def.kind === 'write' || def.kind === 'staged')) {
            assert.equal(e.ok, false, `${call.command} succeeded on a database with a damaged trigger`);
          }
          if (def !== undefined && def.kind === 'read' && !e.ok) {
            assert.notEqual((e.error.details as { reason?: string } | undefined)?.reason, 'trigger_mismatch', `${call.command} is a read`);
          }
        },
      });
    } catch (e) {
      if (e instanceof Error) e.message += `\nsequence that led here:\n${transcriptOf(env)}`;
      throw e;
    } finally { raw.close(); env.dispose(); }
  }), { numRuns: RUNS });
});
