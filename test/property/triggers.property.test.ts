import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { seededIds } from '../../src/core/ids.ts';
import { execute } from '../../src/core/pipeline.ts';
import { Registry } from '../../src/core/registry.ts';
import type { CommandDef } from '../../src/core/registry.ts';
import { createRuntime } from '../../src/core/runtime.ts';
import { triggerProblems } from '../../src/core/triggers.ts';
import type { Envelope } from '../../src/core/types.ts';
import { makeEnv, rawConnection } from '../helpers.ts';
import type { TestEnv } from '../helpers.ts';
import { RUNS, actionArb, runCalls, transcriptOf } from './arbitraries.ts';
import type { Call } from './arbitraries.ts';

interface Damage { which: number; how: 'drop' | 'alter' }
const damageArb: fc.Arbitrary<Damage> = fc.record({ which: fc.nat(10_000), how: fc.constantFrom('drop', 'alter') });

/** The newest operation, as "seq:hash", and how many there are. */
function headOf(raw: ReturnType<typeof rawConnection>): string {
  const row = raw.prepare('SELECT seq, hash, (SELECT COUNT(*) FROM audit_op) AS n FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string; n: number };
  return `${row.n}:${row.seq}:${row.hash}`;
}

/**
 * The registry with every write and staged command marked when the pipeline asks its `readOnlyWhen`, which it does right after the last check
 * it makes before the transaction (agent, role, arguments, reason, attestation) and right before the transaction, where the trigger check runs.
 * A staged command gets a handler it never uses, because the registry wants one next to `readOnlyWhen`.
 */
function markingRegistry(registry: Registry, mark: () => void): Registry {
  return new Registry(registry.list().map((d): CommandDef => (d.kind !== 'write' && d.kind !== 'staged' ? d : {
    ...d,
    handler: d.handler ?? (() => { throw new Error('unused'); }),
    readOnlyWhen: (args) => { mark(); return d.readOnlyWhen?.(args) === true; },
  })));
}

/**
 * The same call on a copy of the database as it was just before the damage, in a home of its own that is thrown away afterwards.
 * The damaged database does not change after the damage (nothing is appended, no write succeeds), so that copy is the state the call met.
 * `reached` says whether the call got past every check made before the transaction.
 */
async function onHealthyCopy(env: TestEnv, healthy: string, scratch: string, call: Call): Promise<{ answer: Envelope; reached: boolean }> {
  const home = mkdtempSync(join(scratch, 'h-'));
  try {
    copyFileSync(healthy, join(home, 'crm.db'));
    const rt = createRuntime({ ACRM_HOME: home, HOME: scratch }, { clock: env.clock, ids: seededIds(97) });
    let reached = false;
    const answer = await execute(rt, markingRegistry(env.registry, () => { reached = true; }), { command: call.command, args: call.args, globals: { as: 'tester', ...call.globals }, interface: 'cli' });
    return { answer, reached };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const codeOf = (e: Envelope): string | null => (e.ok ? null : e.error.code);
const reasonOf = (e: Envelope): unknown => (e.ok ? undefined : (e.error.details as { reason?: unknown } | undefined)?.reason);

test('I21: while a trigger is missing or changed, no command appends an operation, every write is refused for the triggers, and reads answer as on a healthy copy', async () => {
  await fc.assert(fc.asyncProperty(damageArb, fc.array(actionArb, { minLength: 1, maxLength: 20 }), async (damage, actions) => {
    const env = makeEnv();
    const raw = rawConnection(env.rt);
    const scratch = mkdtempSync(join(tmpdir(), 'acrm-i21-'));
    const healthy = join(scratch, 'healthy.db');
    try {
      let before = '';
      await runCalls(env, actions, {
        before(index) {
          if (index !== 0) return;
          raw.exec(`VACUUM INTO '${healthy.replace(/'/g, "''")}'`);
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
        async after(call) {
          const def = env.registry.get(call.command);
          assert.equal(headOf(raw), before, `${call.command} appended an operation`);
          const e = call.envelope;
          assert.equal('op' in e, false, `${call.command} answered with an op`);
          if (def === undefined || def.kind === 'meta') return;
          const asRead = def.kind === 'read' || def.readOnlyWhen?.(call.args) === true;
          const { answer: h, reached } = await onHealthyCopy(env, healthy, scratch, call);
          if (asRead) {
            assert.equal(e.ok, h.ok, `${call.command} is a read: ok as on a healthy copy (${JSON.stringify(e)} vs ${JSON.stringify(h)})`);
            assert.equal(codeOf(e), codeOf(h), `${call.command} is a read: the same error as on a healthy copy`);
            return;
          }
          assert.equal(e.ok, false, `${call.command} succeeded on a database with a damaged trigger`);
          if (reached) {
            // It got as far as the transaction, so the trigger check is what refused it, whatever the command would have done there.
            assert.equal(codeOf(e), 'conflict', `${call.command}: ${JSON.stringify(e)}`);
            assert.equal(reasonOf(e), 'trigger_mismatch', `${call.command}: ${JSON.stringify(e)}`);
          } else {
            // A refusal made before the transaction (the agent, the role, the arguments) comes first, the same as on a healthy copy.
            assert.equal(codeOf(e), codeOf(h), `${call.command}: refused with ${codeOf(e)} before the transaction; a healthy copy says ${codeOf(h)}`);
          }
        },
      });
    } catch (e) {
      if (e instanceof Error) e.message += `\nsequence that led here:\n${transcriptOf(env)}`;
      throw e;
    } finally { raw.close(); env.dispose(); rmSync(scratch, { recursive: true, force: true }); }
  }), { numRuns: RUNS });
});
