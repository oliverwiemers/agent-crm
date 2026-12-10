import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESSES, renderSkill, SHARED_AGENT_NAME, shellWord } from '../src/commands/install.ts';
import { realGateway } from '../src/email/gateway.ts';
import { readSecret, writeSecret } from '../src/email/secrets.ts';
import { addAccount, fakeFetch, fakeMail, idToken, makeEnv } from './helpers.ts';
import type { FetchReply, TestEnv } from './helpers.ts';

const SKILL_TEMPLATE = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
const userHome = (env: TestEnv): string => env.rt.env.HOME!;

/** Every file under `dir`, relative, sorted. */
function filesUnder(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`])).sort();
}

test('renderSkill fills both placeholders and leaves none', () => {
  const out = renderSkill(SKILL_TEMPLATE, { agentName: 'wendy', acrmBin: '/opt/acrm/bin/acrm' });
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(out), 'a placeholder is left');
  assert.ok(out.includes('--as wendy') && out.includes('/opt/acrm/bin/acrm brief'));
  // A replacement text that looks like a replacement pattern is inserted literally.
  assert.equal(renderSkill('{{AGENT_NAME}}', { agentName: "$&$1'", acrmBin: 'x' }), "$&$1'");
  assert.ok(SKILL_TEMPLATE.split('\n').length < 120, 'the skill stays under 120 lines');
  assert.match(SKILL_TEMPLATE, /^---\nname: agent-crm\ndescription: .+\n---\n/);
});

test('shellWord leaves plain paths alone and quotes the rest', () => {
  assert.equal(shellWord('/a/b/acrm'), '/a/b/acrm');
  assert.equal(shellWord('/a b/acrm'), "'/a b/acrm'");
  assert.equal(shellWord("/it's/acrm"), "'/it'\\''s/acrm'");
});

/** Splits a command line the way a shell would for plain words, single quotes and double quotes. */
function words(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) { if (started || cur) out.push(cur); cur = ''; started = false; continue; }
    cur += ch;
  }
  if (started || cur) out.push(cur);
  return out;
}

test('every command line in skill/SKILL.md runs against a seeded environment without a usage or validation error', async (t) => {
  const mail = fakeMail();
  const env = makeEnv({ overrides: { mail } });
  t.after(env.dispose);
  await addAccount(env);
  const dir = mkdtempSync(join(tmpdir(), 'acrm-skill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const people = join(dir, 'people.jsonl');
  writeFileSync(people, `${JSON.stringify({ command: 'person upsert', args: { email: 'bo@example.com', name: 'Bo' } })}\n`);
  const stdinFor: Record<string, string> = { 'draft.json': JSON.stringify({ to: ['ada@example.com'], subject: 'Quote', body_text: 'Hi Ada, the quote is attached.' }) };

  const rendered = renderSkill(SKILL_TEMPLATE, { agentName: 'tester', acrmBin: '{{BIN}}' });
  const fenced: string[] = [];
  let inside = false;
  for (const line of rendered.split('\n')) {
    if (line.startsWith('```')) { inside = !inside; continue; }
    if (inside && line.startsWith('{{BIN}} ')) fenced.push(line.slice('{{BIN}} '.length));
  }
  assert.ok(fenced.length >= 15, `only ${fenced.length} example lines were found`);

  const ids: Record<string, string> = {};
  let ran = 0;
  for (const line of fenced) {
    let text = line;
    let stdin = '';
    const redirect = /\s<\s(\S+)$/.exec(text);
    if (redirect) { stdin = stdinFor[redirect[1]!] ?? assert.fail(`no stdin for ${redirect[1]}`); text = text.slice(0, redirect.index); }
    const argv = words(text).map((w) => w
      .replace('people.jsonl', people)
      .replace(/^(per|eml|op)_<id>$/, (m, p: string) => ids[p] ?? m)
      .replace(/^<code>$/, 'not-a-code'));
    const res = await env.cli(argv, stdin);
    const body = JSON.parse(res.stdout) as { ok: boolean; op?: string; data?: { id?: string }; error?: { code: string; message: string } };
    if (!body.ok) assert.ok(!['usage', 'validation'].includes(body.error!.code), `${line}\n=> ${res.stdout}`);
    const id = body.data?.id;
    if (typeof id === 'string') ids[id.split('_')[0]!] = id;
    if (argv[0] === 'person' && body.op) ids.op = body.op;
    ran++;
  }
  assert.equal(ran, fenced.length);
  assert.equal(mail.calls.length, 0, 'no example sends an email');
  assert.ok(ids.eml && ids.per && ids.op, `the examples did not seed ${JSON.stringify(ids)}`);
});

const setupArgs = (harness: string, extra: Record<string, unknown> = {}) => ({ agent_name: 'alpha', harness, no_link: true, ...extra });

test('setup writes the skill for claude-code when ~/.claude exists, and only returns text when it does not', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const home = userHome(env);
  const absent = await env.ok('setup', setupArgs('claude-code'));
  assert.equal(absent.skill.status, 'skipped');
  assert.equal(absent.skill.path, undefined);
  assert.match(absent.skill.text, /--as alpha/);
  assert.ok(!/\{\{/.test(absent.skill.text));
  assert.deepEqual(filesUnder(home), [], 'nothing is written without the harness directory');
  assert.ok(absent.next_steps.some((s: string) => /skill\.text/.test(s) && /persistent instructions/.test(s)));
  assert.match(absent.mcp.snippet, /^claude mcp add --scope user --env ACRM_AGENT=alpha --transport stdio acrm --\S+ mcp$/);

  mkdirSync(join(home, '.claude'));
  const present = await env.ok('setup', setupArgs('claude-code'));
  const path = join(home, '.claude', 'skills', 'agent-crm', 'SKILL.md');
  assert.deepEqual({ status: present.skill.status, path: present.skill.path }, { status: 'written', path });
  assert.equal(readFileSync(path, 'utf8'), present.skill.text);
  assert.ok(present.skill.text.includes(`${env.rt.paths.appDir}/bin/acrm brief --as alpha`));
});

test('I15: second setup reports skill unchanged and rewrites nothing', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const home = userHome(env);
  mkdirSync(join(home, '.claude'));
  const first = await env.ok('setup', { agent_name: 'alpha', harness: 'claude-code' });
  assert.equal(first.skill.status, 'written');
  const path = first.skill.path as string;
  const old = new Date('2020-01-01T00:00:00Z');
  utimesSync(path, old, old);
  const before = lstatSync(path);
  env.clock.advance(60_000);
  const second = await env.ok('setup', { agent_name: 'alpha', harness: 'claude-code' });
  assert.equal(second.skill.status, 'unchanged');
  assert.equal(second.skill.path, path);
  const after = lstatSync(path);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ino, before.ino);
  assert.deepEqual(filesUnder(join(home, '.claude')), ['skills/agent-crm/SKILL.md']);
  // A changed file is put right.
  writeFileSync(path, 'stale');
  assert.equal((await env.ok('setup', { agent_name: 'alpha', harness: 'claude-code' })).skill.status, 'written');
  assert.equal(readFileSync(path, 'utf8'), first.skill.text);
});

test('each harness: with its directory present setup writes exactly one file at the documented path (0644 or stricter); with it absent nothing is written', async (t) => {
  for (const name of Object.keys(HARNESSES)) {
    const harness = HARNESSES[name]!;
    const env = makeEnv({ setup: false });
    t.after(env.dispose);
    const home = userHome(env);
    const absent = await env.ok('setup', setupArgs(name));
    assert.equal(absent.skill.status, 'skipped', name);
    assert.deepEqual(filesUnder(home), [], `${name}: absent`);
    mkdirSync(harness.configDir(home, env.rt.env), { recursive: true });
    const out = await env.ok('setup', setupArgs(name));
    assert.equal(out.skill.status, 'written', name);
    assert.equal(out.skill.path, harness.skillPath(home, env.rt.env), name);
    const files = filesUnder(home);
    assert.equal(files.length, 1, `${name}: ${files.join(', ')}`);
    assert.equal(join(home, files[0]!), harness.skillPath(home, env.rt.env));
    assert.equal(statSync(out.skill.path).mode & ~0o644 & 0o777, 0, `${name}: mode`);
    assert.equal(out.skill.path.endsWith('/agent-crm/SKILL.md'), true);
  }
});

test('a skill in a location several harnesses read carries a placeholder name; one only its harness reads carries the agent name', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const home = userHome(env);
  mkdirSync(join(home, '.codex'));
  mkdirSync(join(home, '.hermes'));
  const codex = await env.ok('setup', setupArgs('codex'));
  assert.equal(codex.skill.path, join(home, '.agents', 'skills', 'agent-crm', 'SKILL.md'));
  assert.ok(codex.skill.text.includes(`--as ${SHARED_AGENT_NAME}`) && !codex.skill.text.includes('--as alpha'));
  assert.match(codex.mcp.snippet, /ACRM_AGENT=alpha/);
  const hermes = await env.ok('setup', setupArgs('hermes'));
  assert.ok(hermes.skill.text.includes('--as alpha'));
  // Setup for one harness never writes into another's directory.
  assert.deepEqual(filesUnder(home), ['.agents/skills/agent-crm/SKILL.md', '.hermes/skills/agent-crm/SKILL.md']);
});

test('documented relocation variables move the harness directory, read through rt.env', async (t) => {
  const env = makeEnv({ setup: false, env: {} });
  t.after(env.dispose);
  const elsewhere = mkdtempSync(join(tmpdir(), 'acrm-reloc-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  env.rt.env.CLAUDE_CONFIG_DIR = join(elsewhere, 'claude');
  env.rt.env.HERMES_HOME = join(elsewhere, 'hermes');
  mkdirSync(env.rt.env.CLAUDE_CONFIG_DIR);
  mkdirSync(env.rt.env.HERMES_HOME);
  assert.equal((await env.ok('setup', setupArgs('claude-code'))).skill.path, join(elsewhere, 'claude', 'skills', 'agent-crm', 'SKILL.md'));
  assert.equal((await env.ok('setup', setupArgs('hermes'))).skill.path, join(elsewhere, 'hermes', 'skills', 'agent-crm', 'SKILL.md'));
  assert.deepEqual(filesUnder(userHome(env)), []);
});

test('skill write creates the directory; skip writes nothing; an unknown harness is returned text only, and write for it is refused', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const home = userHome(env);
  const skip = await env.ok('setup', setupArgs('claude-code', { skill: 'skip' }));
  assert.equal(skip.skill.status, 'skipped');
  assert.deepEqual(filesUnder(home), []);
  const generic = await env.ok('setup', setupArgs('some-new-harness'));
  assert.equal(generic.skill.status, 'skipped');
  assert.match(generic.mcp.snippet, /"ACRM_AGENT":"alpha"/);
  const refused = await env.run('setup', setupArgs('some-new-harness', { skill: 'write' }));
  assert.equal(refused.ok, false);
  assert.equal((refused as { error: { code: string } }).error.code, 'validation');
  const written = await env.ok('setup', setupArgs('claude-code', { skill: 'write' }));
  assert.equal(written.skill.status, 'written');
  assert.deepEqual(filesUnder(home), ['.claude/skills/agent-crm/SKILL.md']);
});

test('a harness directory that is a file, or read-only, is reported as skipped with the reason; setup still succeeds', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const home = userHome(env);
  writeFileSync(join(home, '.claude'), 'a file');
  const asFile = await env.ok('setup', setupArgs('claude-code'));
  assert.equal(asFile.skill.status, 'skipped');
  assert.equal(readFileSync(join(home, '.claude'), 'utf8'), 'a file');
  const forced = await env.run('setup', setupArgs('claude-code', { skill: 'write' }));
  assert.equal(forced.ok, false);
  assert.match((forced as { error: { hint: string } }).error.hint, /skill skip|permissions/);

  if (process.getuid?.() === 0) return; // root can write anywhere
  const env2 = makeEnv({ setup: false });
  t.after(() => { chmodSync(join(userHome(env2), '.codex'), 0o700); env2.dispose(); });
  mkdirSync(join(userHome(env2), '.hermes'));
  chmodSync(join(userHome(env2), '.hermes'), 0o500);
  const readOnly = await env2.ok('setup', setupArgs('hermes'));
  assert.equal(readOnly.skill.status, 'skipped');
  assert.match(readOnly.next_steps.join('\n'), /could not write/);
  chmodSync(join(userHome(env2), '.hermes'), 0o700);
  mkdirSync(join(userHome(env2), '.codex'));
});

test('a home with a space in its path: next steps and the skill quote the launcher', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const spaced = join(userHome(env), 'h ome');
  mkdirSync(join(spaced, '.claude'), { recursive: true });
  env.rt.env.HOME = spaced;
  const app = join(userHome(env), 'an app');
  mkdirSync(join(app, 'skill'), { recursive: true });
  writeFileSync(join(app, 'skill', 'SKILL.md'), SKILL_TEMPLATE);
  env.rt.paths.appDir = app;
  const out = await env.ok('setup', setupArgs('claude-code'));
  assert.ok(out.skill.path.startsWith(spaced));
  const quoted = `'${join(app, 'bin', 'acrm')}'`;
  assert.ok(out.skill.text.includes(`${quoted} brief --as alpha`));
  assert.ok(out.next_steps.some((s: string) => s.includes(`${quoted} doctor`)), JSON.stringify(out.next_steps));
  assert.ok(out.next_steps.some((s: string) => s.includes(`${quoted} agent whoami`)));
  assert.equal(readFileSync(join(spaced, '.claude', 'skills', 'agent-crm', 'SKILL.md'), 'utf8'), out.skill.text);
});

test('setup names doctor, the MCP server and both email guides; help names acrm mcp and acrm doctor', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const out = await env.ok('setup', setupArgs('generic'));
  const steps = out.next_steps.join('\n');
  assert.match(steps, / doctor/);
  assert.match(steps, /docs\/email-gmail\.md/);
  assert.match(steps, /docs\/email-outlook\.md/);
  assert.match(steps, /mcp/);
  const help = await env.ok('help');
  assert.ok(help.also.join('\n').includes('acrm mcp') && help.also.join('\n').includes('acrm doctor'));
  assert.ok(help.commands.some((c: { name: string }) => c.name === 'doctor'));
});

// ---- export ----

test('export writes 0600 JSONL with every table and no secret values', async (t) => {
  const env = makeEnv({ overrides: { fetch: undefined as never } });
  t.after(env.dispose);
  const secretValues = ['ya29.leak-access', '1//leak-refresh', 'GOCSPX-leak-client-secret'];
  const id = await addAccount(env);
  writeSecret(env.rt, `account-${id}`, { provider: 'gmail', client_id: 'client-id', client_secret: secretValues[2], access_token: secretValues[0], refresh_token: secretValues[1], expires_at: '2027-01-01T00:00:00.000Z' });
  writeSecret(env.rt, 'pending-gmail', { verifier: 'pkce-verifier-leak', state: 'state-leak' });
  await env.ok('person upsert', { email: 'ada@example.com', name: 'Ada' }, { reason: 'test' });
  await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hi', body_text: 'Hello' });
  const out = await env.ok('export');
  assert.equal(out.path.startsWith(join(env.home, 'exports')), true);
  assert.equal(statSync(out.path).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.home, 'exports')).mode & 0o777, 0o700);
  const lines = readFileSync(out.path, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> });
  const counts: Record<string, number> = {};
  for (const l of lines) counts[l.table] = (counts[l.table] ?? 0) + 1;
  for (const table of Object.keys(out.counts)) counts[table] ??= 0;
  assert.deepEqual(counts, out.counts);
  for (const table of ['agents', 'people', 'emails', 'email_accounts', 'policy', 'audit_op', 'audit_change']) assert.ok(counts[table]! > 0, table);
  for (const table of ['idempotency', 'access_log', 'meta', 'search_index']) assert.equal(counts[table], undefined, table);
  const text = readFileSync(out.path, 'utf8');
  for (const v of [...secretValues, 'pkce-verifier-leak', 'state-leak']) assert.ok(!text.includes(v), v);
  assert.equal(lines.find((l) => l.table === 'people')!.row.email, 'ada@example.com');
});

test('export: an existing file is a conflict and is left alone; a relative path is refused; an explicit path is used', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = mkdtempSync(join(tmpdir(), 'acrm-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'mine.jsonl');
  writeFileSync(target, 'precious');
  const clash = await env.run('export', { out: target });
  assert.equal(clash.ok, false);
  assert.equal((clash as { error: { code: string } }).error.code, 'conflict');
  assert.equal(readFileSync(target, 'utf8'), 'precious');
  const relative = await env.run('export', { out: 'here.jsonl' });
  assert.equal((relative as { error: { code: string } }).error.code, 'validation');
  assert.equal(existsSync(join(process.cwd(), 'here.jsonl')), false);
  const missingDir = await env.run('export', { out: join(dir, 'nope', 'x.jsonl') });
  assert.equal((missingDir as { error: { code: string } }).error.code, 'validation');
  const fresh = join(dir, 'fresh.jsonl');
  const ok = await env.ok('export', { out: fresh });
  assert.equal(ok.path, fresh);
  assert.equal(statSync(fresh).mode & 0o777, 0o600);
  // A reader cannot export.
  await env.ok('agent register', { name: 'rita', kind: 'generic', role: 'reader' });
  assert.equal(((await env.run('export', {}, { as: 'rita' })) as { error: { code: string } }).error.code, 'permission_denied');
});

const GMAIL_CLIENT = '123-abc.apps.googleusercontent.com';
const OUTLOOK_CLIENT = '00001111-aaaa-2222-bbbb-3333cccc4444';

test('I14 again: after a connect and a send against fake endpoints, no token, client secret, code or verifier appears in the export', async (t) => {
  const AUTH_CODE = '4/0AVG7fiQ-export-authorization-code';
  const GMAIL_SECRET = 'GOCSPX-export-client-secret';
  const secrets = [GMAIL_SECRET, AUTH_CODE, 'ya29.export-access', '1//export-refresh', 'DEVICE-export-device-code', 'EwB-export-access', 'M.C5-export-refresh'];
  const reply = (call: { url: string; body: string }): FetchReply => {
    if (call.url === 'https://oauth2.googleapis.com/token') {
      return { json: { access_token: 'ya29.export-access', refresh_token: '1//export-refresh', expires_in: 3599, scope: 'https://www.googleapis.com/auth/gmail.send openid email', id_token: idToken({ sub: '1', email: 'me@example.com', email_verified: true }) } };
    }
    if (call.url.endsWith('/devicecode')) return { json: { device_code: 'DEVICE-export-device-code', user_code: 'USER-CODE', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 } };
    if (call.url.endsWith('/token')) return { json: { access_token: 'EwB-export-access', refresh_token: 'M.C5-export-refresh', expires_in: 3600 } };
    if (call.url.endsWith('/me')) return { json: { mail: 'me@outlook.com' } };
    if (call.url.endsWith('/messages/send')) return { json: { id: 'gm_1', threadId: 'gt_1' } };
    if (call.url.endsWith('/sendMail')) return { status: 202 };
    return { status: 404 };
  };
  const env = makeEnv({ overrides: { fetch: fakeFetch(reply), mail: realGateway, spawnDetached: () => {}, openUrl: () => false } });
  t.after(env.dispose);
  const attest = { attestHuman: 'yes, connect it' };
  await env.ok('account connect', { provider: 'gmail', client_id: GMAIL_CLIENT, client_secret: GMAIL_SECRET, no_open: true }, attest);
  const pending = readSecret<{ redirect_uri: string; state: string; verifier: string }>(env.rt, 'pending-gmail')!;
  const url = new URL(pending.redirect_uri);
  url.searchParams.set('state', pending.state);
  url.searchParams.set('code', AUTH_CODE);
  const gmail = (await env.ok('account finish', { provider: 'gmail', redirect_url: url.toString() }, attest)).account;
  await env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, attest);
  await env.ok('account finish', { provider: 'outlook' }, attest);
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { ...attest, reason: 'test' });
  const draft = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hi', body_text: 'Hello', account_id: gmail.id });
  assert.equal((await env.ok('email send', { id: draft.id }, { reason: 'asked' })).status, 'sent');
  const out = await env.ok('export');
  const text = readFileSync(out.path, 'utf8');
  for (const v of [...secrets, pending.verifier, pending.state]) assert.ok(!text.includes(v), `the export contains ${v}`);
  assert.ok(text.includes('me@example.com'), 'the account itself is exported');
});

test('doctor and update appear in help with their kinds', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const help = await env.ok('help');
  const kinds = Object.fromEntries(help.commands.map((c: { name: string; kind: string }) => [c.name, c.kind]));
  assert.deepEqual([kinds.doctor, kinds.update, kinds.export], ['meta', 'staged', 'read']);
});

// ---- update ----

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** An upstream repository and a clone of it standing in for the app directory. */
function appRepo(t: { after(fn: () => void): void }): { upstream: string; app: string } {
  const root = mkdtempSync(join(tmpdir(), 'acrm-upd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  writeFileSync(join(upstream, 'a.txt'), 'one');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'one');
  const app = join(root, 'app dir');
  git(root, 'clone', '-q', upstream, app);
  return { upstream, app };
}

function newUpstreamCommit(upstream: string, schema: number): void {
  mkdirSync(join(upstream, 'src'), { recursive: true });
  writeFileSync(join(upstream, 'src', 'cli.ts'), `console.log(JSON.stringify({ ok: true, data: { schema_version: ${schema} } }));\n`);
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'two');
}

test('update reports from and to commits, and whether the next command migrates', async (t) => {
  const { upstream, app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  const from = git(app, 'rev-parse', 'HEAD');
  const same = await env.ok('update');
  assert.deepEqual({ from: same.from, to: same.to, changed: same.changed }, { from, to: from, changed: false });
  newUpstreamCommit(upstream, 99);
  const to = git(upstream, 'rev-parse', 'HEAD');
  const out = await env.ok('update');
  assert.deepEqual({ from: out.from, to: out.to, changed: out.changed, schema_changed: out.schema_changed }, { from, to, changed: true, schema_changed: true });
  assert.equal(git(app, 'rev-parse', 'HEAD'), to);
  assert.match(out.next, /doctor/);
});

test('update says schema_changed false when the new code has the same schema, and null when it cannot tell', async (t) => {
  const { upstream, app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  newUpstreamCommit(upstream, 1);
  assert.equal((await env.ok('update')).schema_changed, false);
  writeFileSync(join(upstream, 'src', 'cli.ts'), 'not javascript at all (');
  git(upstream, 'commit', '-q', '-am', 'broken');
  assert.equal((await env.ok('update')).schema_changed, null);
});

test('update refuses with conflict when the app directory has local changes or is not a git checkout', async (t) => {
  const { upstream, app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  newUpstreamCommit(upstream, 1);
  const before = git(app, 'rev-parse', 'HEAD');
  writeFileSync(join(app, 'a.txt'), 'edited');
  const dirty = await env.run('update');
  assert.equal(dirty.ok, false);
  assert.equal((dirty as { error: { code: string } }).error.code, 'conflict');
  assert.match((dirty as { error: { message: string } }).error.message, /local changes/);
  assert.equal(git(app, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(app, 'a.txt'), 'utf8'), 'edited');

  const plain = mkdtempSync(join(tmpdir(), 'acrm-nogit-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  env.rt.paths.appDir = plain;
  const none = await env.run('update');
  assert.equal((none as { error: { code: string } }).error.code, 'conflict');
  assert.match((none as { error: { message: string } }).error.message, /not a git checkout/);
});

test('update: a pull that fails is provider_error with git\'s message', async (t) => {
  const { app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  git(app, 'remote', 'set-url', 'origin', join(app, '..', 'gone'));
  const out = await env.run('update');
  assert.equal(out.ok, false);
  assert.equal((out as { error: { code: string } }).error.code, 'provider_error');
  assert.match((out as { error: { message: string } }).error.message, /^git said: .*(fatal|error)/is);
});
