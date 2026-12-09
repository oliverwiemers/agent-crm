import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../../src/core/audit.ts';
import { diffAudited, replayInto } from '../../src/core/replay.ts';
import { makeEnv } from '../helpers.ts';

const LAUNCHER = join(import.meta.dirname, '..', '..', 'bin', 'acrm');
const PROCESSES = 6;
const COMMANDS_EACH = 40;

interface Result { argv: string[]; code: number | null; stdout: string; stderr: string }

function acrm(childEnv: Record<string, string>, argv: string[]): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(LAUNCHER, argv, { env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ argv, code, stdout, stderr }));
  });
}

/** The i-th command of worker w: adds, updates, moves, deletes, a few reads and a few calls that must fail, on records shared by every worker. */
function commandFor(w: number, i: number, ids: { company: string[]; deal: string[] }): string[] {
  const as = ['--as', `w${w}`];
  switch (i % 8) {
    case 0: return ['person', 'add', '--name', `P${w}-${i}`, '--email', `p${w}-${i}@c.example`, ...as];
    case 1: return ['company', 'upsert', '--domain', `shared${i % 5}.example`, '--name', `S${w}`, ...as];
    case 2: return ['deal', 'add', '--title', `D${w}-${i}`, '--company-id', ids.company[i % ids.company.length]!, ...as];
    case 3: return ['deal', 'move', ids.deal[i % ids.deal.length]!, '--stage', ['lead', 'qualified', 'proposal', 'won'][(w + i) % 4]!, ...as];
    case 4: return ['person', 'upsert', '--email', `shared${i % 3}@c.example`, '--name', `U${w}`, ...as];
    case 5: return ['audit', 'verify', ...as];
    case 6: return ['person', 'add', ...as];
    default: return ['task', 'add', '--title', `T${w}-${i}`, ...as, '--idempotency-key', `w${w}-${i}`];
  }
}

test('I3: 6 processes each running 40 CLI commands against one home leave a valid chain and a faithful replay', { timeout: 120_000 }, async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  // Children get a clean environment of their own: a temp ACRM_HOME and HOME, never the real ones.
  const childEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', ACRM_HOME: env.home, HOME: env.rt.env.HOME! };

  const setup = await acrm(childEnv, ['setup', '--agent-name', 'tester', '--harness', 'generic', '--no-link']);
  assert.equal(setup.code, 0, setup.stdout + setup.stderr);
  for (let w = 0; w < PROCESSES; w++) {
    const r = await acrm(childEnv, ['agent', 'register', '--name', `w${w}`, '--kind', 'test', '--as', 'tester']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  }
  const ids = { company: [] as string[], deal: [] as string[] };
  for (let i = 0; i < 3; i++) {
    const c = JSON.parse((await acrm(childEnv, ['company', 'add', '--name', `Seed${i}`, '--as', 'tester'])).stdout);
    ids.company.push(c.data.id);
    ids.deal.push(JSON.parse((await acrm(childEnv, ['deal', 'add', '--title', `Seed${i}`, '--company-id', c.data.id, '--as', 'tester'])).stdout).data.id);
  }

  const outcomes = await Promise.all(Array.from({ length: PROCESSES }, async (_, w) => {
    const results: Result[] = [];
    for (let i = 0; i < COMMANDS_EACH; i++) results.push(await acrm(childEnv, commandFor(w, i, ids)));
    return results;
  }));

  const unexpected: string[] = [];
  let busy = 0;
  for (const r of outcomes.flat()) {
    const lines = r.stdout.split('\n');
    let parsed: { ok: boolean; error?: { code: string; message: string } } | null = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* reported below */ }
    if (parsed === null || lines.length !== 2 || lines[1] !== '' || typeof parsed.ok !== 'boolean') unexpected.push(`not exactly one JSON object: ${r.argv.join(' ')} -> ${r.stdout}`);
    else if (r.stderr !== '') unexpected.push(`stderr output: ${r.argv.join(' ')} -> ${r.stderr}`);
    else if (!parsed.ok && parsed.error!.code === 'conflict') busy++;
    else if (!parsed.ok) {
      // the calls built to fail (`person add` with no name) and nothing else
      if (!(r.argv[0] === 'person' && r.argv[1] === 'add' && !r.argv.includes('--name') && parsed.error!.code === 'validation')) unexpected.push(`${r.argv.join(' ')} -> ${r.stdout}`);
    } else if (r.code !== 0) unexpected.push(`ok envelope but exit code ${String(r.code)}: ${r.argv.join(' ')}`);
  }
  assert.deepEqual(unexpected, [], `${busy} busy (conflict) outcomes were tolerated`);

  const db = env.openRaw();
  const replica = new DatabaseSync(':memory:');
  try {
    const report = verifyChain(db.raw);
    assert.deepEqual(report.problems, []);
    // every non-read command leaves an op in the chain, a failure or a refusal included; a busy one may not get to write it
    const writers = outcomes.flat().filter((r) => r.argv[0] !== 'audit').length;
    assert.ok(report.ops >= writers - busy, `only ${report.ops} ops for ${writers} writing commands (${busy} busy)`);
    replayInto(db.raw, replica);
    assert.deepEqual(diffAudited(db.raw, replica), []);
  } finally { replica.close(); db.close(); }

  const verify = JSON.parse((await acrm(childEnv, ['audit', 'verify', '--as', 'tester'])).stdout);
  assert.equal(verify.ok, true);
  assert.equal(verify.data.ok, true, JSON.stringify(verify.data));
});
