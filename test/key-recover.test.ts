import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { execute } from '../src/core/pipeline.ts';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const ATTEST = { attestHuman: 'the owner said yes' };

function keyDir(env: TestEnv): string {
  const dir = join(dirname(env.home), 'keys');
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

/** Runs one command line with a terminal whose person answers with `reply` (given the question), and returns the parsed answer and every question asked. */
async function atTerminal(env: TestEnv, argv: string[], reply: ((question: string) => string) | null): Promise<{ code: number; envelope: Envelope; questions: string[] }> {
  let stdout = '';
  const questions: string[] = [];
  const io: Io = {
    stdout: (s) => { stdout += s; }, stderr: () => {}, readStdin: async () => '',
    ...(reply === null ? {} : { terminal: { ask: async (q: string) => { questions.push(q); return reply(q); } } }),
  };
  const code = await main(argv, env.rt, io, env.registry);
  return { code, envelope: JSON.parse(stdout) as Envelope, questions };
}
/** The person types back the code the question shows. */
const typesTheCode = (q: string): string => ` ${/Type (\S+) to go on/.exec(q)![1]!.toLowerCase()} \n`;

const lastOp = (env: TestEnv): Record<string, unknown> => {
  const db = env.openRaw();
  try { return { ...db.raw.prepare('SELECT agent_name, interface, command, ok, error_code, evidence, result_summary FROM audit_op ORDER BY seq DESC LIMIT 1').get() }; } finally { db.close(); }
};

test('key recover: the person at a terminal types back the code, and the agent gets a new key that works; the old one stops', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const old = join(keyDir(env), 'tester.key');
  await env.ok('key issue', { name: 'tester', out: old }, ATTEST);
  env.rt.env.ACRM_AGENT_KEY_FILE = old;
  await env.ok('policy set', { key: 'agents.require_key', value: true }, { reason: 'lock down', ...ATTEST });
  // The key file is lost: nothing identifies the only admin any more.
  rmSync(old);
  delete env.rt.env.ACRM_AGENT_KEY_FILE;
  assert.equal((await env.run('agent whoami')).ok, false);

  const out = join(keyDir(env), 'tester-new.key');
  const done = await atTerminal(env, ['key', 'recover', 'tester', '--out', out], typesTheCode);
  assert.equal(done.code, 0, JSON.stringify(done.envelope));
  assert.equal(done.questions.length, 1);
  assert.match(done.questions[0]!, /^This gives the agent "tester" a new key, written to .*tester-new\.key\. If it has a key, that key stops working\.\nType [A-Z2-9]{4}-[A-Z2-9]{4} to go on, or press Enter to stop: $/);
  const data = (done.envelope as { data: { replaced: boolean; key_file: string } }).data;
  assert.deepEqual([data.replaced, data.key_file], [true, out]);
  assert.match(readFileSync(out, 'utf8'), /^acrmk_/);
  const op = lastOp(env);
  assert.deepEqual([op.agent_name, op.interface, op.command, op.ok], ['system', 'cli', 'key recover', 1]);
  assert.equal(JSON.parse(op.evidence as string).terminal, 'confirmed');

  env.rt.env.ACRM_AGENT_KEY_FILE = out;
  assert.equal((await env.ok('agent whoami')).auth, 'key');
  const revert = await env.run('audit revert', { op: (done.envelope as { op: string }).op }, { reason: 'try' });
  assert.equal(revert.ok, false, 'a recovery is not revertible');
});

test('key recover is refused without a terminal, with another code, and from any other front end; each refusal is logged and changes nothing', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = keyDir(env);
  const argv = (file: string): string[] => ['key', 'recover', 'tester', '--out', join(dir, file)];

  const none = await atTerminal(env, argv('a.key'), null);
  assert.equal(none.code, 4);
  const noneErr = (none.envelope as { error: { code: string; message: string; hint: string; details: unknown } }).error;
  assert.deepEqual([noneErr.code, noneErr.details], ['permission_denied', { reason: 'terminal' }]);
  assert.match(noneErr.message, /needs a person at a terminal/);
  assert.match(noneErr.hint, /acrm key recover <name> --out <file>/);
  assert.deepEqual(none.questions, []);
  const logged = lastOp(env);
  assert.deepEqual([logged.agent_name, logged.ok, logged.error_code, JSON.parse(logged.result_summary as string)], ['system', 0, 'permission_denied', { reason: 'terminal' }]);
  assert.equal(JSON.parse(logged.evidence as string).terminal, 'absent');

  const wrong = await atTerminal(env, argv('b.key'), () => 'ABCD-EFGH');
  assert.match((wrong.envelope as { error: { message: string } }).error.message, /did not match/);
  const stop = await atTerminal(env, argv('c.key'), () => '');
  assert.equal(stop.envelope.ok, false);
  for (const f of ['a.key', 'b.key', 'c.key']) assert.equal(existsSync(join(dir, f)), false);

  // An agent cannot hand the pipeline a confirmation: over MCP, or with a terminal field it set itself on the command line, it is refused.
  const mcp = await execute(env.rt, env.registry, { command: 'key recover', args: { name: 'tester', out: join(dir, 'd.key') }, globals: {}, interface: 'mcp' });
  assert.equal(mcp.ok, false);
  const flag = await atTerminal(env, [...argv('e.key'), '--terminal', 'confirmed'], null);
  assert.equal((flag.envelope as { error: { code: string } }).error.code, 'usage');
  assert.equal(existsSync(join(dir, 'd.key')), false);
  const db = env.openRaw();
  try { assert.equal((db.raw.prepare("SELECT key_hash FROM agents WHERE name = 'tester'").get() as { key_hash: string | null }).key_hash, null); } finally { db.close(); }
});

test('key recover checks its arguments only after the person confirmed: an unknown agent, the system agent, an existing file', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = keyDir(env);
  const code = async (argv: string[]): Promise<string> => ((await atTerminal(env, argv, typesTheCode)).envelope as { error: { code: string } }).error.code;
  assert.equal(await code(['key', 'recover', 'nobody', '--out', join(dir, 'x.key')]), 'not_found');
  assert.equal(await code(['key', 'recover', 'system', '--out', join(dir, 'x.key')]), 'permission_denied');
  await atTerminal(env, ['key', 'recover', 'tester', '--out', join(dir, 'y.key')], typesTheCode);
  assert.equal(await code(['key', 'recover', 'tester', '--out', join(dir, 'y.key')]), 'conflict');
});
