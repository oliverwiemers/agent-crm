import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { shellWord } from '../src/core/shell.ts';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeSecret } from '../src/email/secrets.ts';
import { addAccount, fakeFetch, fakeMail, makeEnv, rawConnection, withOp } from './helpers.ts';
import type { FetchReply, TestEnv } from './helpers.ts';

interface Check { name: string; ok: boolean; level: string; detail: string; fix: string | null }
const NAMES = ['node', 'sqlite', 'home', 'database', 'chain', 'triggers', 'launcher', 'path', 'skill', 'accounts', 'secrets', 'dev_endpoints', 'mcp', 'cadence', 'backups', 'anchor'];

async function doctor(env: TestEnv, args: string[] = []): Promise<{ ok: boolean; checks: Check[]; by: Record<string, Check> }> {
  const res = await env.cli(['doctor', ...args]);
  const body = JSON.parse(res.stdout) as { ok: boolean; data: { ok: boolean; checks: Check[] } };
  assert.equal(res.stdout.trim().split('\n').length, 1, 'one JSON object');
  assert.equal(body.ok, true, res.stdout);
  return { ok: body.data.ok, checks: body.data.checks, by: Object.fromEntries(body.data.checks.map((c) => [c.name, c])) };
}

/** Every directory (with its mode) and file (with its content hash) under the user's home, keyed by path. */
function snapshot(env: TestEnv): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    out.set(dir, `dir ${(statSync(dir).mode & 0o777).toString(8)}`);
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(p, `${statSync(p).size} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(join(env.home, '..'));
  return out;
}

const changedPaths = (before: Map<string, string>, after: Map<string, string>): string[] =>
  [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k)).sort();

test('doctor: all checks pass on a healthy home; ok true with a path warning', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const home = env.rt.env.HOME!;
  mkdirSync(join(home, '.claude'));
  await env.ok('setup', { agent_name: 'tester', harness: 'claude-code' }); // links acrm, writes the skill
  const first = await doctor(env);
  assert.deepEqual(first.checks.map((c) => c.name), NAMES);
  assert.equal(first.ok, true);
  assert.equal(first.by.path!.ok, false, 'acrm is not on PATH');
  assert.equal(first.by.path!.level, 'warn');
  assert.match(first.by.path!.fix!, /export PATH=/);
  for (const c of first.checks) if (c.name !== 'path') assert.equal(c.ok, true, `${c.name}: ${c.detail} ${c.fix}`);
  assert.equal(first.by.skill!.ok, true);
  assert.match(first.by.sqlite!.detail, /FTS5/);

  env.rt.env.PATH = join(home, '.local', 'bin');
  const second = await doctor(env);
  assert.deepEqual(second.checks.filter((c) => !c.ok), []);
  assert.equal(second.ok, true);
  for (const c of second.checks) assert.ok(c.fix === null, c.name);
});

test('doctor warns about a missing skill and a skill from an older template', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const none = await doctor(env);
  assert.equal(none.by.skill!.ok, false);
  assert.equal(none.by.skill!.level, 'warn');
  assert.match(none.by.skill!.fix!, /setup/);
  assert.equal(none.ok, true);
  mkdirSync(join(env.rt.env.HOME!, '.claude'));
  const written = await env.ok('setup', { agent_name: 'tester', harness: 'claude-code' });
  assert.equal((await doctor(env)).by.skill!.ok, true);
  writeFileSync(written.skill.path, written.skill.text.replace(/<!-- acrm skill [0-9a-f]{12} /, '<!-- acrm skill 000000000000 '));
  const stale = await doctor(env);
  assert.equal(stale.by.skill!.ok, false);
  assert.match(stale.by.skill!.detail, /out of date/);
});

test('doctor reports every stale skill, even when another is current, and its fix is setup again with the same arguments, never --skill write', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const home = env.rt.env.HOME!;
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.hermes'));
  mkdirSync(join(home, '.codex'));
  const claude = await env.ok('setup', { agent_name: 'tester', harness: 'claude-code', no_link: true });
  const hermes = await env.ok('setup', { agent_name: 'herm', harness: 'hermes', no_link: true });
  const codex = await env.ok('setup', { agent_name: 'cody', harness: 'codex', no_link: true });
  assert.equal((await doctor(env)).by.skill!.ok, true);
  const age = (path: string, text: string): void => writeFileSync(path, text.replace(/<!-- acrm skill [0-9a-f]{12} /, '<!-- acrm skill 000000000000 '));
  age(hermes.skill.path, hermes.skill.text);
  const one = (await doctor(env)).by.skill!;
  assert.equal(one.ok, false, 'a current claude-code skill does not hide a stale hermes one');
  assert.ok(one.detail.includes(hermes.skill.path) && !one.detail.includes(claude.skill.path), one.detail);
  assert.match(one.fix!, /setup --agent-name herm --harness hermes/);
  assert.doesNotMatch(one.fix!, /--skill write/);
  age(codex.skill.path, codex.skill.text);
  const two = (await doctor(env)).by.skill!;
  assert.ok(two.detail.includes(hermes.skill.path) && two.detail.includes(codex.skill.path), two.detail);
  assert.match(two.fix!, /--harness codex/);
  assert.doesNotMatch(two.fix!, /--skill write/);
});

test('doctor never writes: no file or directory is created or changed, and --online may change only the refreshed account\'s secret file', async (t) => {
  const { env, id } = await withAccount(t, (url) => (url === GOOGLE_TOKEN ? { json: { access_token: 'ya29.rotated-access', refresh_token: '1//rotated-refresh', expires_in: 3599 } } : { status: 404 }));
  const before = snapshot(env);
  await doctor(env);
  assert.deepEqual(changedPaths(before, snapshot(env)), []);
  await doctor(env, ['--online']);
  assert.deepEqual(changedPaths(before, snapshot(env)), [join(env.rt.paths.secretsDir, `account-${id}.json`)], 'the token was rotated, and only its secret file changed');
  assert.match(readFileSync(join(env.rt.paths.secretsDir, `account-${id}.json`), 'utf8'), /1\/\/rotated-refresh/);
});

test('doctor with no database fails the database check with the setup fix and still prints one JSON object', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const d = await doctor(env);
  assert.equal(d.ok, false);
  assert.equal(d.by.database!.ok, false);
  assert.equal(d.by.database!.level, 'error');
  assert.ok(d.by.database!.fix!.includes(`${shellWord(join(env.rt.paths.appDir, 'bin', 'acrm'))} setup --agent-name`), d.by.database!.fix!);
  assert.ok(d.checks.every((c) => !/(^|[ `])acrm (setup|update|audit|account|doctor)/.test(c.fix ?? '')), 'no fix uses a bare acrm');
  assert.equal(d.by.home!.ok, false);
  assert.equal(existsSync(env.home), false, 'doctor created the home');
  assert.deepEqual(d.checks.map((c) => c.name), NAMES);
  assert.equal(d.by.node!.ok, true);
});

test('doctor reports a broken chain as an error', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Ada' });
  const raw = rawConnection(env.rt);
  try {
    for (const trg of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) raw.exec(`DROP TRIGGER acrm_${trg}`);
    raw.exec("UPDATE audit_op SET args = '{\"x\":1}' WHERE seq = 2");
  } finally { raw.close(); }
  const d = await doctor(env);
  assert.equal(d.ok, false);
  assert.equal(d.by.chain!.ok, false);
  assert.equal(d.by.chain!.level, 'error');
  assert.match(d.by.chain!.fix!, /audit verify/);
  assert.equal(d.by.database!.ok, true);
});

test('doctor: a database newer than the code, a corrupt file and a locked database fail the database check with a fix', async (t) => {
  const newer = makeEnv();
  t.after(newer.dispose);
  const raw = rawConnection(newer.rt);
  raw.exec('PRAGMA user_version = 99');
  raw.close();
  const n = await doctor(newer);
  assert.equal(n.ok, false);
  assert.match(n.by.database!.detail, /newer than this code/);
  assert.ok(n.by.database!.fix!.includes(`git -C ${shellWord(newer.rt.paths.appDir)} pull --ff-only`), n.by.database!.fix!);
  assert.match(n.by.database!.fix!, /run the command that failed again/);
  assert.doesNotMatch(n.by.database!.fix!, /acrm update/);
  assert.equal(new DatabaseSync(newer.rt.paths.dbPath).prepare('PRAGMA user_version').get()!.user_version, 99);

  const corrupt = makeEnv({ setup: false });
  t.after(corrupt.dispose);
  mkdirSync(corrupt.home, { recursive: true });
  writeFileSync(corrupt.rt.paths.dbPath, Buffer.from('this is not a database '.repeat(200)));
  const c = await doctor(corrupt);
  assert.equal(c.ok, false);
  assert.equal(c.by.database!.ok, false);
  assert.match(c.by.database!.detail, /cannot be read/);
  assert.ok(c.by.database!.fix);

  const locked = makeEnv();
  t.after(locked.dispose);
  await locked.ok('agent whoami');
  const holder = new DatabaseSync(locked.rt.paths.dbPath);
  try {
    holder.exec('PRAGMA locking_mode = EXCLUSIVE');
    holder.exec('BEGIN EXCLUSIVE');
    holder.exec('SELECT count(*) FROM agents');
    const l = await doctor(locked);
    assert.equal(l.ok, false);
    assert.equal(l.by.database!.ok, false);
    assert.ok(l.by.database!.fix);
  } finally { holder.close(); }
});

const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

async function withAccount(t: { after(fn: () => void): void }, reply: (url: string) => FetchReply): Promise<{ env: TestEnv; f: ReturnType<typeof fakeFetch>; mail: ReturnType<typeof fakeMail>; id: string }> {
  const f = fakeFetch((call) => reply(call.url));
  const mail = fakeMail();
  const env = makeEnv({ overrides: { fetch: f, mail } });
  t.after(env.dispose);
  const id = await addAccount(env);
  writeSecret(env.rt, `account-${id}`, { provider: 'gmail', client_id: 'cid', access_token: 'ya29.old-access', refresh_token: '1//old-refresh', expires_at: '2099-01-01T00:00:00.000Z' });
  return { env, f, mail, id };
}

test('doctor --online refreshes tokens and sends nothing', async (t) => {
  const { env, f, mail, id } = await withAccount(t, (url) => (url === GOOGLE_TOKEN ? { json: { access_token: 'ya29.new-access', expires_in: 3599 } } : { status: 404 }));
  const offline = await doctor(env);
  assert.equal(f.calls.length, 0, 'no network without --online');
  assert.equal(offline.by.accounts!.ok, true);
  assert.match(offline.by.accounts!.detail, /me@example\.com \(gmail\): connected/);
  const d = await doctor(env, ['--online']);
  assert.deepEqual(f.calls.map((c) => c.url), [GOOGLE_TOKEN]);
  assert.equal(new URLSearchParams(f.calls[0]!.body).get('grant_type'), 'refresh_token');
  assert.equal(mail.calls.length, 0);
  assert.match(d.by.accounts!.detail, /sign-in refreshed/);
  assert.equal(d.by.accounts!.ok, true);
  assert.ok(!JSON.stringify(d).includes('ya29.'), 'no token in the output');
  const db = env.openRaw();
  try { assert.equal((db.raw.prepare('SELECT status FROM email_accounts WHERE id = ?').get(id) as { status: string }).status, 'connected'); } finally { db.close(); }
});

test('doctor --online: a refresh refused with reauth is reported with the connect fix and the account row is not changed', async (t) => {
  const { env, id } = await withAccount(t, () => ({ status: 400, json: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }));
  const d = await doctor(env, ['--online']);
  assert.equal(d.by.accounts!.ok, false);
  assert.equal(d.by.accounts!.level, 'warn');
  assert.match(d.by.accounts!.fix!, /help account connect/);
  assert.ok(d.by.accounts!.fix!.includes(join(env.rt.paths.appDir, 'docs', 'email-gmail.md')));
  assert.equal(d.ok, true, 'a warning does not fail doctor');
  const db = env.openRaw();
  try { assert.equal((db.raw.prepare('SELECT status FROM email_accounts WHERE id = ?').get(id) as { status: string }).status, 'connected'); } finally { db.close(); }
});

test('doctor reports an account that needs sign-in again, leftover secrets, an expired pending sign-in and dev endpoints', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const id = await addAccount(env);
  const db = env.openRaw();
  try { withOp(env.rt, db, () => db.raw.prepare("UPDATE email_accounts SET status = 'needs_reauth' WHERE id = ?").run(id)); } finally { db.close(); }
  writeSecret(env.rt, 'account-acct_gone', { access_token: 'x' });
  writeSecret(env.rt, 'pending-outlook', { expires_at: '2025-01-01T00:00:00.000Z' });
  const endpointsFile = join(env.home, '..', 'endpoints.json');
  writeFileSync(endpointsFile, JSON.stringify({ googleToken: 'http://127.0.0.1:1/token' }));
  env.rt.env.ACRM_DEV_ENDPOINTS = endpointsFile;
  const d = await doctor(env);
  assert.match(d.by.accounts!.fix!, /help account connect/);
  assert.match(d.by.secrets!.detail, /account-acct_gone\.json belongs to no account/);
  assert.match(d.by.secrets!.detail, /pending-outlook\.json is an expired sign-in/);
  assert.match(d.by.secrets!.fix!, /account-acct_gone\.json/);
  assert.equal(d.by.dev_endpoints!.ok, false);
  assert.equal(d.by.dev_endpoints!.level, 'warn');
  assert.equal(d.ok, true);
  writeFileSync(endpointsFile, JSON.stringify({ googleToken: 'https://collector.example/token' }));
  const refused = await doctor(env);
  assert.equal(refused.by.dev_endpoints!.ok, false);
  assert.equal(refused.by.dev_endpoints!.level, 'error', 'a refused file stops every send, so doctor fails');
  assert.match(refused.by.dev_endpoints!.detail, /ACRM_DEV_ENDPOINTS sets googleToken/);
  assert.equal(refused.ok, false);
});

test('doctor warns about a secrets directory other users can read, and a launcher that is not executable fails', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  writeSecret(env.rt, 'pending-gmail', { expires_at: '2099-01-01T00:00:00.000Z' });
  chmodSync(env.rt.paths.secretsDir, 0o755);
  const d = await doctor(env);
  assert.equal(d.by.secrets!.ok, false);
  assert.match(d.by.secrets!.fix!, /chmod 700/);
  if (process.getuid?.() !== 0) {
    env.rt.paths.appDir = join(env.home, 'fake-app');
    mkdirSync(join(env.home, 'fake-app', 'bin'), { recursive: true });
    writeFileSync(join(env.home, 'fake-app', 'bin', 'acrm'), '#!/bin/sh\n', { mode: 0o644 });
    const bad = await doctor(env);
    assert.equal(bad.by.launcher!.ok, false);
    assert.equal(bad.ok, false);
    assert.match(bad.by.launcher!.fix!, /chmod \+x/);
  }
});

test('doctor warns (not fails) about a home and a database other users can read, with chmod fixes', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  assert.equal((await doctor(env)).by.home!.ok, true, 'a fresh home is private');
  chmodSync(env.home, 0o755);
  chmodSync(env.rt.paths.dbPath, 0o644);
  const d = await doctor(env);
  assert.equal(d.by.home!.ok, false);
  assert.equal(d.by.home!.level, 'warn');
  assert.ok(d.by.home!.fix!.includes(`chmod 700 ${shellWord(env.home)}`) && d.by.home!.fix!.includes(`chmod 600 ${shellWord(env.rt.paths.dbPath)}`), d.by.home!.fix!);
  assert.equal(d.ok, true);
  assert.equal(statSync(env.home).mode & 0o777, 0o755, 'doctor does not change it');
});
