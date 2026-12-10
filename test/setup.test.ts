import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeEnv } from './helpers.ts';

type Row = Record<string, unknown>;
const raw = (env: ReturnType<typeof makeEnv>, sql: string, ...params: unknown[]): Row[] => {
  const db = env.openRaw();
  try { return db.raw.prepare(sql).all(...(params as never[])).map((r) => ({ ...r })) as Row[]; } finally { db.close(); }
};
const linkPath = (env: ReturnType<typeof makeEnv>): string => join(env.rt.env.HOME!, '.local', 'bin', 'acrm');
const launcher = (env: ReturnType<typeof makeEnv>): string => join(env.rt.paths.appDir, 'bin', 'acrm');

test('first agent is admin, the second is writer', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const first = await env.ok('setup', { agent_name: 'alpha', harness: 'claude-code', no_link: true });
  assert.deepEqual(first.agent, { name: 'alpha', role: 'admin', created: true });
  assert.equal(first.home, env.home);
  assert.equal(first.db, env.rt.paths.dbPath);
  assert.ok(first.next_steps.length > 0 && first.next_steps.every((s: unknown) => typeof s === 'string'));
  const second = await env.ok('setup', { agent_name: 'beta', harness: 'codex', no_link: true });
  assert.deepEqual(second.agent, { name: 'beta', role: 'writer', created: true });
  const rows = raw(env, "SELECT name, kind, role, disabled FROM agents WHERE id <> 'agt_system' ORDER BY name");
  assert.deepEqual(rows, [{ name: 'alpha', kind: 'claude-code', role: 'admin', disabled: 0 }, { name: 'beta', kind: 'codex', role: 'writer', disabled: 0 }]);
});

test('setup runs as the system agent: an unknown --as does not matter and the op is the system agent\'s', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const out = await env.run('setup', { agent_name: 'alpha', no_link: true }, { as: 'nobody' });
  assert.equal(out.ok, true);
  const ops = raw(env, "SELECT agent_id FROM audit_op WHERE command = 'setup'");
  assert.deepEqual(ops, [{ agent_id: 'agt_system' }]);
});

test('the agent name must match the pattern and the harness is bounded', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  for (const bad of ['', 'Upper', '-lead', 'has space', 'a'.repeat(64), '../x', 'a/b']) {
    const out = await env.run('setup', { agent_name: bad, no_link: true });
    assert.equal(out.ok, false, `name ${JSON.stringify(bad)}`);
    assert.equal((out as { error: { code: string } }).error.code, 'validation');
  }
  assert.equal((await env.run('setup', { agent_name: 'a'.repeat(63), no_link: true })).ok, true);
  assert.equal((await env.run('setup', { agent_name: 'ok', harness: 'h'.repeat(101), no_link: true })).ok, false);
  assert.equal(raw(env, "SELECT * FROM agents WHERE id <> 'agt_system'").length, 1);
});

test('I15: a second identical setup makes zero row changes and leaves the link untouched', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const args = { agent_name: 'alpha', harness: 'generic' };
  const first = await env.ok('setup', args);
  assert.equal(first.link.status, 'created');
  const before = { changes: raw(env, 'SELECT * FROM audit_change'), agents: raw(env, 'SELECT * FROM agents'), policy: raw(env, 'SELECT * FROM policy'), link: lstatSync(linkPath(env)) };
  env.clock.advance(60_000);
  const second = await env.ok('setup', args);
  assert.equal(second.agent.created, false);
  assert.equal(second.link.status, 'exists');
  assert.deepEqual(raw(env, 'SELECT * FROM audit_change'), before.changes);
  assert.deepEqual(raw(env, 'SELECT * FROM agents'), before.agents);
  assert.deepEqual(raw(env, 'SELECT * FROM policy'), before.policy);
  const link = lstatSync(linkPath(env));
  assert.equal(link.ino, before.link.ino);
  assert.equal(link.mtimeMs, before.link.mtimeMs);
});

test('setup again by an existing agent never changes it: role, enabled state and kind stay', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'claude-code', role: 'writer' });
  await env.ok('agent register', { name: 'dina', kind: 'codex', role: 'reader' });
  await env.ok('agent update', { name: 'dina', disabled: true }, { attestHuman: 'the person agreed' });
  const snapshot = (): Row[] => raw(env, 'SELECT * FROM agents ORDER BY id');
  const changesBefore = raw(env, 'SELECT * FROM audit_change').length;
  const agentsBefore = snapshot();

  const wendy = await env.run('setup', { agent_name: 'wendy', harness: 'something-else', no_link: true }, { as: 'wendy' });
  assert.deepEqual((wendy as { data: { agent: unknown } }).data.agent, { name: 'wendy', role: 'writer', created: false });
  const dina = await env.run('setup', { agent_name: 'dina', harness: 'x', no_link: true }, { as: 'dina' });
  assert.deepEqual((dina as { data: { agent: unknown } }).data.agent, { name: 'dina', role: 'reader', created: false });
  const tester = await env.run('setup', { agent_name: 'tester', harness: 'x', no_link: true });
  assert.deepEqual((tester as { data: { agent: unknown } }).data.agent, { name: 'tester', role: 'admin', created: false });

  assert.deepEqual(snapshot(), agentsBefore);
  assert.equal(raw(env, 'SELECT * FROM audit_change').length, changesBefore);
  assert.equal(raw(env, "SELECT disabled FROM agents WHERE name = 'dina'")[0]!.disabled, 1);
});

test('link: created; exists; foreign file is reported and left alone; --no-link skips', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const skipped = await env.ok('setup', { agent_name: 'alpha', no_link: true });
  assert.deepEqual(skipped.link, { path: linkPath(env), status: 'skipped' });
  assert.equal(existsSync(dirname(linkPath(env))), false);

  const created = await env.ok('setup', { agent_name: 'alpha' });
  assert.deepEqual(created.link, { path: linkPath(env), status: 'created' });
  assert.equal(readlinkSync(linkPath(env)), launcher(env));
  assert.equal((await env.ok('setup', { agent_name: 'alpha' })).link.status, 'exists');
});

test('link: a regular file, a link to somewhere else, a broken link and a directory are foreign and untouched', async (t) => {
  for (const kind of ['file', 'other-link', 'broken-link', 'directory'] as const) {
    const env = makeEnv({ setup: false });
    t.after(env.dispose);
    const path = linkPath(env);
    mkdirSync(dirname(path), { recursive: true });
    if (kind === 'file') writeFileSync(path, 'mine');
    if (kind === 'other-link') { writeFileSync(join(dirname(path), 'other'), 'x'); symlinkSync(join(dirname(path), 'other'), path); }
    if (kind === 'broken-link') symlinkSync(join(dirname(path), 'missing'), path);
    if (kind === 'directory') mkdirSync(path);
    const before = lstatSync(path);
    const out = await env.ok('setup', { agent_name: 'alpha' });
    assert.deepEqual(out.link, { path, status: 'foreign' }, kind);
    const after = lstatSync(path);
    assert.equal(after.ino, before.ino, kind);
    assert.equal(after.isSymbolicLink(), before.isSymbolicLink(), kind);
    if (kind === 'file') assert.equal(readFileSync(path, 'utf8'), 'mine');
    if (kind === 'broken-link') assert.equal(readlinkSync(path), join(dirname(path), 'missing'));
    assert.ok(out.next_steps.some((s: string) => s.includes(path)), 'a foreign link is explained in next_steps');
  }
});

test('link: a path that cannot be created is an error that names --no-link, and nothing is registered', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  // HOME/.local is a regular file, so .local/bin cannot be created.
  writeFileSync(join(env.rt.env.HOME!, '.local'), 'a file');
  const out = await env.run('setup', { agent_name: 'alpha' });
  assert.equal(out.ok, false);
  assert.match((out as { error: { hint: string } }).error.hint, /--no-link/);
  assert.equal(raw(env, "SELECT * FROM agents WHERE id <> 'agt_system'").length, 0);
});

test('link: ~/.local/bin being a regular file is reported as foreign, naming the path in the way; setup still registers the agent', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const bin = dirname(linkPath(env));
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, 'a file');
  const out = await env.ok('setup', { agent_name: 'alpha' });
  assert.deepEqual(out.link, { path: linkPath(env), status: 'foreign' });
  assert.ok(out.next_steps.some((s: string) => s.includes(bin) && /not a directory/.test(s)), JSON.stringify(out.next_steps));
  assert.equal(readFileSync(bin, 'utf8'), 'a file');
  assert.equal(out.agent.created, true);
});

test('setup closes a home folder that is open to others (made by git clone, 755) to 0700, and leaves a private one alone', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  mkdirSync(env.home, { recursive: true });
  chmodSync(env.home, 0o755);
  await env.ok('setup', { agent_name: 'alpha', no_link: true });
  assert.equal(statSync(env.home).mode & 0o777, 0o700);
  assert.equal(statSync(env.rt.paths.dbPath).mode & 0o777, 0o600);
  chmodSync(env.home, 0o750);
  await env.ok('setup', { agent_name: 'alpha', no_link: true });
  assert.equal(statSync(env.home).mode & 0o777, 0o700, 'a group-readable home is closed too');
  chmodSync(env.home, 0o700);
  await env.ok('setup', { agent_name: 'alpha', no_link: true });
  assert.equal(statSync(env.home).mode & 0o777, 0o700);
});
