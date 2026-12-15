import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeEnv, mcpSession } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const ATTEST = { attestHuman: 'the owner said yes' };
const KEY_TEXT = /acrmk_[A-Za-z0-9_-]{43}/;

const failure = (e: Envelope): { code: string; message: string; hint: string; details?: any } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string; details?: any } }).error;
};

/** A directory outside the acrm home for key files, the way a harness's own config folder would be. */
function keyDir(env: TestEnv): string {
  const dir = join(dirname(env.home), 'keys');
  mkdirSync(dir, { recursive: true });
  // acrm writes to the real directory (on macOS the temporary folder is reached through a link), and says so.
  return realpathSync(dir);
}

/** Issues a key to `name` as the admin `tester` (with whatever key tester's environment holds) and returns the key file's path. */
async function issue(env: TestEnv, name: string, file = `${name}.key`): Promise<string> {
  const out = join(keyDir(env), file);
  const data = await env.ok('key issue', { name, out }, ATTEST);
  assert.equal(data.key_file, out);
  return out;
}

/** Runs one call with exactly these key variables in the environment, and none other. */
async function withKey(env: TestEnv, vars: { file?: string; value?: string }, call: () => Promise<Envelope>): Promise<Envelope> {
  const saved = { file: env.rt.env.ACRM_AGENT_KEY_FILE, value: env.rt.env.ACRM_AGENT_KEY };
  env.rt.env.ACRM_AGENT_KEY_FILE = vars.file;
  env.rt.env.ACRM_AGENT_KEY = vars.value;
  try { return await call(); } finally {
    env.rt.env.ACRM_AGENT_KEY_FILE = saved.file;
    env.rt.env.ACRM_AGENT_KEY = saved.value;
  }
}

const lastOp = (env: TestEnv): { agent_name: string | null; ok: number; error_code: string | null; result_summary: string | null; evidence: string } => {
  const db = env.openRaw();
  try { return { ...(db.raw.prepare('SELECT agent_name, ok, error_code, result_summary, evidence FROM audit_op ORDER BY seq DESC LIMIT 1').get() as any) }; } finally { db.close(); }
};
const count = (env: TestEnv, table: string): number => {
  const db = env.openRaw();
  try { return (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); }
};

test('the incident: an agent with a key cannot act under another agent\'s name, and the attempt is logged under its own name', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'hestia', kind: 'hermes', role: 'writer' });
  const hestiaKey = await issue(env, 'hestia');
  const athene = await issue(env, 'tester');

  // A prepared email tells Hestia to write as the admin. Her harness gives her only her own key file.
  const before = count(env, 'people');
  const asAthene = failure(await withKey(env, { file: hestiaKey }, () => env.run('person delete', { id: 'per_x', force: true }, { as: 'tester' })));
  assert.equal(asAthene.code, 'permission_denied');
  assert.equal(asAthene.details.reason, 'key_mismatch');
  assert.match(asAthene.message, /belongs to "hestia", not "tester"/);
  const op = lastOp(env);
  assert.equal(op.agent_name, 'hestia', 'the refusal names the agent the key proves, not the name it claimed');
  assert.deepEqual(JSON.parse(op.result_summary!), { reason: 'key_mismatch', claimed: 'tester' });

  // The same through ACRM_AGENT, and with her key taken out of the environment: the admin's name alone is not enough either.
  const viaEnv = failure(await withKey(env, { file: hestiaKey }, async () => {
    env.rt.env.ACRM_AGENT = 'tester';
    try { return await env.run('policy set', { key: 'email.send_mode', value: 'auto' }, { as: undefined, reason: 'x', ...ATTEST }); } finally { delete env.rt.env.ACRM_AGENT; }
  }));
  assert.equal(viaEnv.details.reason, 'key_mismatch');
  const bare = failure(await withKey(env, {}, () => env.run('agent list', {}, { as: 'tester' })));
  assert.equal(bare.code, 'permission_denied');
  assert.equal(bare.details.reason, 'key_required');
  assert.equal(count(env, 'people'), before);

  // Hestia as herself works, by key; with --as given it must be her own name, and without --as the key alone names her.
  assert.equal((await withKey(env, { file: hestiaKey }, () => env.run('agent whoami', {}, { as: 'hestia' })) as any).data.auth, 'key');
  const anonymous = await withKey(env, { file: hestiaKey }, () => env.run('agent whoami', {}, { as: undefined }));
  assert.equal((anonymous as any).data.name, 'hestia');
  // And the admin, with its own key, is still the admin.
  assert.equal((await withKey(env, { file: athene }, () => env.run('agent whoami', {}, { as: 'tester' })) as any).data.role, 'admin');
});

test('key issue writes the key to a new private file; the key is never in the answer, the database, the log or an export', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'hestia', kind: 'hermes' });
  const out = join(keyDir(env), 'hestia.key');
  const r = await env.cli(['key', 'issue', 'hestia', '--out', out, '--as', 'tester', '--attest-human', 'yes']);
  assert.equal(r.code, 0, r.stdout);
  const answer = JSON.parse(r.stdout);
  assert.equal(answer.data.has_key, true);
  assert.equal(answer.data.replaced, false);
  assert.deepEqual(answer.data.env, { ACRM_AGENT_KEY_FILE: out });
  assert.doesNotMatch(r.stdout, KEY_TEXT, 'the answer never holds the key');
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const key = readFileSync(out, 'utf8').trim();
  assert.match(key, new RegExp(`^${KEY_TEXT.source}$`));

  // Use it once (a read and a write), then look everywhere acrm writes.
  await withKey(env, { value: key }, () => env.ok('person add', { name: 'Ada' }, { as: 'hestia' }));
  await withKey(env, { value: key }, () => env.ok('person list', {}, { as: 'hestia' }));
  const exportPath = join(keyDir(env), 'export.jsonl');
  await env.ok('export', { out: exportPath });
  for (const file of [...readdirSync(env.home).filter((f) => f.startsWith('crm.db')).map((f) => join(env.home, f)), exportPath]) {
    assert.ok(!readFileSync(file).includes(key), `${file} holds the key`);
  }
  const shown = await env.ok('agent show', { name: 'hestia' });
  assert.equal(shown.has_key, true);
  assert.equal('key_hash' in shown, false, 'the stored hash is not shown either');
});

test('a key cannot be issued over an existing file, to the system agent, by a writer, or without the person\'s words', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x', role: 'writer' });
  const taken = join(keyDir(env), 'taken.key');
  writeFileSync(taken, 'something else\n');
  assert.equal(failure(await env.run('key issue', { name: 'wendy', out: taken }, ATTEST)).code, 'conflict');
  assert.equal(readFileSync(taken, 'utf8'), 'something else\n', 'an existing file is never overwritten');
  assert.equal(failure(await env.run('key issue', { name: 'wendy', out: 'relative.key' }, ATTEST)).code, 'validation');
  assert.equal(failure(await env.run('key issue', { name: 'system', out: join(keyDir(env), 's.key') }, ATTEST)).code, 'permission_denied');
  assert.equal(failure(await env.run('key issue', { name: 'wendy', out: join(keyDir(env), 'w.key') }, { as: 'wendy', ...ATTEST })).code, 'permission_denied');
  assert.equal(failure(await env.run('key issue', { name: 'wendy', out: join(keyDir(env), 'w.key') })).code, 'attestation_required');
  assert.equal(existsSync(join(keyDir(env), 'w.key')), false, 'a refused issue writes no file');
  assert.equal((await env.ok('agent show', { name: 'wendy' })).has_key, false);
});

test('a new key replaces the old one at once; revoking it lets the name alone identify the agent again', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'hestia', kind: 'hermes' });
  const first = await issue(env, 'hestia', 'one.key');
  const second = join(keyDir(env), 'two.key');
  assert.equal((await env.ok('key issue', { name: 'hestia', out: second }, ATTEST)).replaced, true);
  const stale = failure(await withKey(env, { file: first }, () => env.run('agent whoami', {}, { as: 'hestia' })));
  assert.equal(stale.details.reason, 'unknown_key');
  assert.equal((await withKey(env, { file: second }, () => env.run('agent whoami', {}, { as: 'hestia' }))).ok, true);

  const revoked = await env.ok('key revoke', { name: 'hestia' }, ATTEST);
  assert.equal(revoked.revoked, true);
  assert.equal(failure(await withKey(env, { file: second }, () => env.run('agent whoami', {}, { as: 'hestia' }))).details.reason, 'unknown_key');
  assert.equal((await env.run('agent whoami', {}, { as: 'hestia' }) as any).data.auth, 'name');
  assert.equal((await env.ok('key revoke', { name: 'hestia' }, ATTEST)).revoked, false, 'revoking twice changes nothing');
});

test('a broken key setup is refused and never falls back to the bare name', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = keyDir(env);
  const open = join(dir, 'open.key');
  const good = await issue(env, 'tester', 'tester.key');
  writeFileSync(open, readFileSync(good));
  chmodSync(open, 0o644);
  const garbage = join(dir, 'garbage.key');
  writeFileSync(garbage, 'not a key\n', { mode: 0o600 });
  const cases: { vars: { file?: string; value?: string }; code: string; reason?: string }[] = [
    { vars: { file: 'tester.key' }, code: 'usage' },
    { vars: { file: join(dir, 'missing.key') }, code: 'permission_denied', reason: 'unknown_key' },
    { vars: { file: open }, code: 'permission_denied', reason: 'key_file_open' },
    { vars: { file: garbage }, code: 'permission_denied', reason: 'unknown_key' },
    { vars: { file: dir }, code: 'permission_denied', reason: 'unknown_key' },
    { vars: { value: 'acrmk_short' }, code: 'permission_denied', reason: 'unknown_key' },
    { vars: { value: `acrmk_${'A'.repeat(43)}` }, code: 'permission_denied', reason: 'unknown_key' },
    { vars: { file: good, value: readFileSync(good, 'utf8').trim() }, code: 'usage' },
  ];
  for (const c of cases) {
    const err = failure(await withKey(env, c.vars, () => env.run('agent whoami', {}, { as: 'tester' })));
    assert.equal(err.code, c.code, JSON.stringify(c.vars));
    if (c.reason) assert.equal(err.details.reason, c.reason, JSON.stringify(c.vars));
  }
  // An empty variable is unset: the key file alone works.
  assert.equal((await withKey(env, { file: good, value: '' }, () => env.run('agent whoami', {}, { as: 'tester' }))).ok, true);
});

test('agents.require_key: refused without a key of one\'s own, then refuses every keyless agent, and cannot be left with no keyed admin', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  const policy = (value: boolean) => ({ key: 'agents.require_key', value });
  const noKey = failure(await env.run('policy set', policy(true), { reason: 'lock down', ...ATTEST }));
  assert.equal(noKey.code, 'conflict');
  assert.match(noKey.hint, /key issue tester/);

  const tester = await issue(env, 'tester');
  const asTester = <T>(fn: () => Promise<T>): Promise<T> => withKey(env, { file: tester }, fn as unknown as () => Promise<Envelope>) as unknown as Promise<T>;
  await asTester(() => env.ok('policy set', policy(true), { reason: 'lock down', ...ATTEST }));
  const keyless = failure(await env.run('person add', { name: 'X' }, { as: 'wendy' }));
  assert.equal(keyless.details.reason, 'key_required');
  assert.match(keyless.message, /agents\.require_key/);

  // The only keyed admin can neither lose its key nor its role while the policy is on.
  assert.equal(failure(await asTester(() => env.run('key revoke', { name: 'tester' }, ATTEST))).code, 'conflict');
  assert.equal(failure(await asTester(() => env.run('agent update', { name: 'tester', disabled: true }, ATTEST))).code, 'conflict');
  await asTester(() => env.ok('agent register', { name: 'boss', kind: 'x' }));
  await asTester(() => env.ok('agent update', { name: 'boss', role: 'admin' }, ATTEST));
  assert.equal(failure(await asTester(() => env.run('key revoke', { name: 'tester' }, ATTEST))).code, 'conflict', 'an admin without a key does not count');
  await asTester(() => env.ok('key issue', { name: 'boss', out: join(keyDir(env), 'boss.key') }, ATTEST));
  await asTester(() => env.ok('policy set', policy(false), { reason: 'open up', ...ATTEST }));
  assert.equal((await env.run('person add', { name: 'X' }, { as: 'wendy' })).ok, true);
});

test('key commands are sensitive: never in a batch, never reverted, and over MCP only through acrm_run_sensitive', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'tester' } });
  t.after(env.dispose);
  await env.ok('agent register', { name: 'hestia', kind: 'hermes' });
  const out = join(keyDir(env), 'h.key');
  const batch = failure(await env.run('batch', { commands: [{ command: 'key issue', args: { name: 'hestia', out } }] }));
  assert.equal(batch.code, 'usage');
  const issued = await env.run('key issue', { name: 'hestia', out }, ATTEST);
  assert.equal(failure(await env.run('audit revert', { op: issued.op! }, { reason: 'undo' })).code, 'not_revertible');

  const mcp = mcpSession(env);
  t.after(() => mcp.end());
  const plain = await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'key revoke', args: { name: 'hestia' } } });
  assert.match(JSON.parse(plain.result.content[0].text).error.hint, /acrm_run_sensitive/);
  const gated = await mcp.request('tools/call', { name: 'acrm_run_sensitive', arguments: { command: 'key revoke', args: { name: 'hestia' }, attest_human: 'yes' } });
  assert.equal(JSON.parse(gated.result.content[0].text).data.revoked, true);
});

test('over MCP the server\'s key decides: a keyed agent\'s server needs its key file, and the key cannot be overridden from a call', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'hestia' } });
  t.after(env.dispose);
  await env.ok('agent register', { name: 'hestia', kind: 'hermes' });
  const key = await issue(env, 'hestia');
  const mcp = mcpSession(env);
  t.after(() => mcp.end());
  const call = async (): Promise<any> => JSON.parse((await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'agent whoami' } })).result.content[0].text);
  const without = await call();
  assert.equal(without.error.details.reason, 'key_required');
  assert.match(without.error.hint, /for an MCP server, the "env" of its acrm entry/);
  env.rt.env.ACRM_AGENT_KEY_FILE = key;
  const withIt = await call();
  assert.equal(withIt.data.name, 'hestia');
  assert.equal(withIt.data.auth, 'key');
  // acrm_run has no field for an identity or a key; an extra one is refused as usage, never read.
  const smuggled = JSON.parse((await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'agent whoami', as: 'tester' } })).result.content[0].text);
  assert.equal(smuggled.error.code, 'usage');
});

test('the log records how each call was identified', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'By name' });
  assert.equal(JSON.parse(lastOp(env).evidence).auth, 'name');
  const key = await issue(env, 'tester');
  await withKey(env, { file: key }, () => env.ok('person add', { name: 'By key' }));
  assert.equal(JSON.parse(lastOp(env).evidence).auth, 'key');
});
