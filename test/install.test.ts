import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { buildRegistry } from '../src/commands/index.ts';
import { genericMcpSnippet, HARNESSES, mcpServer, renderSkill, SHARED_AGENT_NAME, snippetNode } from '../src/commands/install.ts';
import { shellWord } from '../src/core/shell.ts';
import { realGateway } from '../src/email/gateway.ts';
import { readSecret, writeSecret } from '../src/email/secrets.ts';
import { addAccount, fakeFetch, fakeMail, idToken, makeEnv, mcpSession } from './helpers.ts';
import type { FetchReply, TestEnv } from './helpers.ts';

const SKILL_TEMPLATE = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
const userHome = (env: TestEnv): string => env.rt.env.HOME!;

/** Every file under `dir`, relative, sorted. */
function filesUnder(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`])).sort();
}

test('renderSkill fills every placeholder, keeps one identity variant, and leaves none', () => {
  const vars = { agentName: 'wendy', acrmBin: '/opt/acrm/bin/acrm', harness: 'claude-code' };
  const out = renderSkill(SKILL_TEMPLATE, vars);
  assert.ok(!/\{\{[#/]?[A-Z_]+\}\}/.test(out), 'a placeholder or block marker is left');
  assert.ok(out.includes('--as wendy') && out.includes('/opt/acrm/bin/acrm brief'));
  assert.match(out, /belongs to the agent running in claude-code/);
  assert.doesNotMatch(out, /Several harnesses read this file/);
  const shared = renderSkill(SKILL_TEMPLATE, { ...vars, agentName: SHARED_AGENT_NAME, shared: true });
  assert.match(shared, /Several harnesses read this file/);
  assert.doesNotMatch(shared, /belongs to the agent running in/);
  assert.ok(!/\{\{[#/]?[A-Z_]+\}\}/.test(shared));
  for (const text of [out, shared]) assert.ok(text.includes('setup --agent-name <your-harness-name> --harness <your-harness-name> --skill skip'));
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

/** Command lines of the skill that are expected to be refused, by exact text (after the launcher), with the error code. */
const EXPECTED_REFUSALS: Record<string, string> = {
  'email send eml_<id> --reason "quote requested" --as tester': 'approval_required',
  'email send eml_<id> --approval-code <code> --attest-human "<the person\'s words>" --reason "quote requested" --as tester': 'approval_required',
  'email resolve eml_<id> --outcome sent --reason "found in Sent" --attest-human "<the person\'s words>" --as tester': 'conflict',
  'suppression remove ada@example.com --reason "she asked to hear from us again" --attest-human "<the person\'s words>" --as tester': 'not_found',
};

for (const shared of [false, true]) {
  test(`every command in the ${shared ? 'shared' : 'private'} skill that starts with the launcher runs against a seeded environment and succeeds, except the listed refusals`, async (t) => {
    const mail = fakeMail();
    const env = makeEnv({ overrides: { mail } });
    t.after(env.dispose);
    await addAccount(env);
    const dir = mkdtempSync(join(tmpdir(), 'acrm-skill-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const people = join(dir, 'people.jsonl');
    writeFileSync(people, `${JSON.stringify({ command: 'person upsert', args: { email: 'bo@example.com', name: 'Bo' } })}\n`);
    const stdinFor: Record<string, string> = { 'draft.json': JSON.stringify({ to: ['ada@example.com'], subject: 'Quote', body_text: 'Hi Ada, the quote is attached.' }) };

    const rendered = renderSkill(SKILL_TEMPLATE, { agentName: 'tester', acrmBin: '{{BIN}}', harness: 'claude-code', shared });
    const lines: string[] = [];
    let fenced = false;
    for (const line of rendered.split('\n')) {
      if (line.startsWith('```')) { fenced = !fenced; continue; }
      if (fenced) { if (line.startsWith('{{BIN}} ')) lines.push(line.slice('{{BIN}} '.length)); continue; }
      for (const span of line.matchAll(/`\{\{BIN\}\} ([^`]+)`/g)) lines.push(span[1]!);
    }
    assert.ok(lines.length >= 16, `only ${lines.length} command lines were found`);
    assert.ok(lines.some((l) => l.startsWith('setup --agent-name')), 'the registration command is run');
    assert.ok(lines.includes('doctor'), 'an inline command is run too');

    const seeded = await env.run('person upsert', { email: 'seed@example.com', name: 'Seed' }, { reason: 'seed' });
    assert.ok(seeded.ok);
    const ids: Record<string, string> = { per: (seeded.data as { id: string }).id, op: (await env.run('company upsert', { domain: 'seed.example', name: 'Seed Co' }, { reason: 'seed' })).op! };
    const refused = new Set<string>();
    for (const line of lines) {
      let text = line;
      let stdin = '';
      const redirect = /\s<\s(\S+)$/.exec(text);
      if (redirect) { stdin = stdinFor[redirect[1]!] ?? assert.fail(`no stdin for ${redirect[1]}`); text = text.slice(0, redirect.index); }
      const argv = words(text).map((w) => w
        .replace('people.jsonl', people)
        .replaceAll('<your-harness-name>', 'harness-x')
        .replace(/^(per|eml|op)_<id>$/, (m, p: string) => ids[p] ?? m)
        .replace(/^<code>$/, 'not-a-code'));
      const res = await env.cli(argv, stdin);
      const body = JSON.parse(res.stdout) as { ok: boolean; op?: string; data?: { id?: string }; error?: { code: string; message: string } };
      const expected = EXPECTED_REFUSALS[line];
      if (expected === undefined) assert.equal(body.ok, true, `${line}\n=> ${res.stdout}`);
      else {
        assert.equal(body.ok, false, `${line} was expected to be refused with ${expected}`);
        assert.equal(body.error!.code, expected, `${line}\n=> ${res.stdout}`);
        refused.add(line);
      }
      const id = body.data?.id;
      if (typeof id === 'string') ids[id.split('_')[0]!] = id;
    }
    assert.deepEqual([...refused].sort(), Object.keys(EXPECTED_REFUSALS).sort(), 'every listed refusal occurs in the skill');
    assert.equal(mail.calls.length, 0, 'no example sends an email');
    assert.ok(ids.eml && ids.per && ids.op, `the examples did not seed ${JSON.stringify(ids)}`);
  });
}

test('the Claude Code and Codex MCP snippets are exact, and a POSIX shell splits them into the expected arguments (Node and app paths with a space)', () => {
  const server = { node: '/opt/my node/bin/node', script: '/opt/my app/src/cli.ts' };
  const run = ['/opt/my node/bin/node', '--disable-warning=ExperimentalWarning', '/opt/my app/src/cli.ts', 'mcp'];
  const tail = "-- '/opt/my node/bin/node' --disable-warning=ExperimentalWarning '/opt/my app/src/cli.ts' mcp";
  const cases: [string, string, string[]][] = [
    ['claude-code', `claude mcp add --scope user acrm --env ACRM_AGENT=wendy ${tail}`, ['claude', 'mcp', 'add', '--scope', 'user', 'acrm', '--env', 'ACRM_AGENT=wendy', '--', ...run]],
    ['codex', `codex mcp add acrm --env ACRM_AGENT=wendy ${tail}`, ['codex', 'mcp', 'add', 'acrm', '--env', 'ACRM_AGENT=wendy', '--', ...run]],
  ];
  for (const [name, exact, args] of cases) {
    const snippet = HARNESSES[name]!.mcpSnippet(server, 'wendy');
    assert.equal(snippet, exact, name);
    const split = spawnSync('sh', ['-c', `printf '%s\\n' ${snippet}`], { encoding: 'utf8' });
    assert.equal(split.status, 0, split.stderr);
    assert.deepEqual(split.stdout.split('\n').slice(0, -1), args, name);
  }
});

/** The command and arguments a harness would start, read back out of each snippet format. */
function serverOf(snippet: string): { command: string; args: string[]; agent: string } {
  if (/^(claude|codex) mcp add /.test(snippet)) {
    const words = spawnSync('sh', ['-c', `printf '%s\\n' ${snippet}`], { encoding: 'utf8' }).stdout.split('\n').slice(0, -1);
    const [command, ...args] = words.slice(words.indexOf('--') + 1);
    return { command: command!, args, agent: words.find((w) => w.startsWith('ACRM_AGENT='))!.slice('ACRM_AGENT='.length) };
  }
  if (snippet.includes('mcp_servers:')) {
    const field = (name: string): string => new RegExp(`^\\s+${name}: (.+)$`, 'm').exec(snippet)![1]!;
    return { command: JSON.parse(field('command')), args: JSON.parse(field('args')), agent: JSON.parse(field('ACRM_AGENT')) };
  }
  const entry = JSON.parse(snippet.slice(snippet.indexOf('{'))).acrm;
  return { command: entry.command, args: entry.args, agent: entry.env.ACRM_AGENT };
}

test('every harness\'s MCP snippet starts the server with no shell and a minimal PATH (env -i PATH=/usr/bin:/bin): it answers initialize', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (const harness of ['claude-code', 'codex', 'hermes', 'some-new-harness']) {
    const snippet: string = (await env.ok('setup', setupArgs(harness, { skill: 'skip' }))).mcp.snippet;
    const server = serverOf(snippet);
    assert.equal(server.command, process.execPath, `${harness}: the Node that ran setup, by its absolute path`);
    assert.equal(server.agent, 'alpha');
    // Exactly what an app launched from the desktop passes: a minimal PATH, and nothing of the shell's environment (HOME and ACRM_HOME keep the run hermetic).
    const child = spawnSync(server.command, server.args, {
      env: { PATH: '/usr/bin:/bin', HOME: userHome(env), ACRM_HOME: env.rt.paths.home, ACRM_AGENT: server.agent },
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`,
      encoding: 'utf8',
    });
    assert.equal(child.stderr, '', harness);
    const reply = JSON.parse(child.stdout.split('\n')[0]!);
    assert.equal(reply.jsonrpc, '2.0', harness);
    assert.equal(reply.id, 1);
    assert.equal(reply.result.serverInfo.name, 'agent-crm', `${harness}: ${child.stdout}`);
  }
});

test('the MCP snippet names the Node on PATH that is the same file as the one running setup (a Homebrew link outlives an upgrade), never a per-shell link', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-node-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = (folder: string): string => { mkdirSync(folder, { recursive: true }); symlinkSync(process.execPath, join(folder, 'node')); return folder; };
  const ephemeralRoot = join(dir, 'T'); // stands in for the system temp folder, which this whole test lives under
  const stable = link(join(dir, 'my bin'));
  const shortLived = link(join(ephemeralRoot, 'xfs-1', 'bin'));
  const fnm = link(join(dir, 'state', 'fnm_multishells', '123_456', 'bin'));
  const other = join(dir, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'node'), '#!/bin/sh\n');
  chmodSync(join(other, 'node'), 0o755);
  const choose = (folders: (string | undefined)[]): string => snippetNode(folders.filter((f) => f !== undefined).join(delimiter), process.execPath, [ephemeralRoot]);

  assert.equal(choose([other, shortLived, fnm, 'relative/bin', stable]), join(stable, 'node'), 'the first stable link, as written, not its target');
  assert.equal(choose([shortLived, fnm]), process.execPath, 'only per-shell links: the Node that ran setup');
  assert.equal(choose([other]), process.execPath, 'a different node on PATH is not used');
  assert.equal(choose([]), process.execPath);
  assert.equal(snippetNode(undefined, process.execPath, [ephemeralRoot]), process.execPath);
  assert.equal(snippetNode(stable, process.execPath), process.execPath, 'by default anything under the system temp folder is skipped');

  // The chosen path has a space; every snippet format still starts exactly it.
  const env = makeEnv();
  t.after(env.dispose);
  const server = { ...mcpServer(env.rt), node: choose([stable]) };
  for (const snippet of [...Object.values(HARNESSES).map((h) => h.mcpSnippet(server, 'wendy')), genericMcpSnippet(server, 'wendy')]) {
    const started = serverOf(snippet);
    assert.equal(started.command, join(stable, 'node'), snippet);
    const child = spawnSync(started.command, started.args, {
      env: { PATH: '/usr/bin:/bin', HOME: userHome(env), ACRM_HOME: env.rt.paths.home, ACRM_AGENT: started.agent },
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(child.stdout.split('\n')[0]!).result.serverInfo.name, 'agent-crm', `${snippet}: ${child.stderr}`);
  }
});

test('the launcher says which: no node on PATH, or a node older than 22.18; each as one JSON envelope with what to do', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-launcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const empty = join(dir, 'empty');
  const old = join(dir, 'old');
  mkdirSync(empty);
  mkdirSync(old);
  writeFileSync(join(old, 'node'), '#!/bin/sh\nprintf 20.11.0\n');
  chmodSync(join(old, 'node'), 0o755);
  const launcher = new URL('../bin/acrm', import.meta.url).pathname;
  const run = (path: string) => spawnSync(launcher, ['version'], { env: { PATH: path, HOME: join(dir, 'home'), ACRM_HOME: join(dir, 'acrm') }, encoding: 'utf8' });

  const missing = run(empty);
  assert.equal(missing.status, 1);
  const none = JSON.parse(missing.stdout);
  assert.equal(none.ok, false);
  assert.match(none.error.message, /no `node` was found on PATH/);
  assert.match(none.error.hint, /PATH/);
  assert.match(none.error.hint, /setup/, 'it points an app without a shell at the snippet setup prints');

  const older = run(old);
  assert.equal(older.status, 1);
  const tooOld = JSON.parse(older.stdout);
  assert.match(tooOld.error.message, /20\.11\.0/);
  assert.match(tooOld.error.message, /older than 22\.18/);
  assert.match(tooOld.error.hint, /node --version/);
  assert.notEqual(none.error.message, tooOld.error.message);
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
  assert.match(absent.mcp.snippet, /^claude mcp add --scope user acrm --env ACRM_AGENT=alpha -- \S+ --disable-warning=ExperimentalWarning \S+ mcp$/);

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
  writeFileSync(path, first.skill.text.replace(/<!-- acrm skill [0-9a-f]{12} /, '<!-- acrm skill 000000000000 ').replace('belongs to the agent', 'belonged to the agent'));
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
  const hermes = join(userHome(env2), '.hermes');
  t.after(() => { chmodSync(hermes, 0o700); env2.dispose(); });
  mkdirSync(hermes);
  chmodSync(hermes, 0o500);
  const readOnly = await env2.ok('setup', setupArgs('hermes'));
  assert.equal(readOnly.skill.status, 'skipped');
  assert.match(readOnly.next_steps.join('\n'), /could not write/);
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acrm-export-')));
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

const ATTEST = { attestHuman: 'Yes, update acrm to the newest version' };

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
  const same = await env.ok('update', {}, ATTEST);
  assert.deepEqual({ from: same.from, to: same.to, changed: same.changed }, { from, to: from, changed: false });
  newUpstreamCommit(upstream, 99);
  const to = git(upstream, 'rev-parse', 'HEAD');
  const out = await env.ok('update', {}, ATTEST);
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
  assert.equal((await env.ok('update', {}, ATTEST)).schema_changed, false);
  writeFileSync(join(upstream, 'src', 'cli.ts'), 'not javascript at all (');
  git(upstream, 'commit', '-q', '-am', 'broken');
  assert.equal((await env.ok('update', {}, ATTEST)).schema_changed, null);
});

test('update refuses with conflict when the app directory has local changes or is not a git checkout', async (t) => {
  const { upstream, app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  newUpstreamCommit(upstream, 1);
  const before = git(app, 'rev-parse', 'HEAD');
  writeFileSync(join(app, 'a.txt'), 'edited');
  const dirty = await env.run('update', {}, ATTEST);
  assert.equal(dirty.ok, false);
  assert.equal((dirty as { error: { code: string } }).error.code, 'conflict');
  assert.match((dirty as { error: { message: string } }).error.message, /local changes/);
  assert.equal(git(app, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(app, 'a.txt'), 'utf8'), 'edited');

  const plain = mkdtempSync(join(tmpdir(), 'acrm-nogit-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  env.rt.paths.appDir = plain;
  const none = await env.run('update', {}, ATTEST);
  assert.equal((none as { error: { code: string } }).error.code, 'conflict');
  assert.match((none as { error: { message: string } }).error.message, /not a git checkout/);
});

test('update: a pull that fails is provider_error with git\'s message', async (t) => {
  const { app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  git(app, 'remote', 'set-url', 'origin', join(app, '..', 'gone'));
  const out = await env.run('update', {}, ATTEST);
  assert.equal(out.ok, false);
  assert.equal((out as { error: { code: string } }).error.code, 'provider_error');
  assert.match((out as { error: { message: string } }).error.message, /^git said: .*(fatal|error)/is);
});

// ---- a skill file that is not this agent's ----

const skillFile = (env: TestEnv, ...parts: string[]): string => join(userHome(env), ...parts);
const claudePath = (env: TestEnv): string => skillFile(env, '.claude', 'skills', 'agent-crm', 'SKILL.md');

test('setup for a second agent keeps the first agent\'s skill file; --skill write replaces it', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  mkdirSync(skillFile(env, '.claude'));
  const first = await env.ok('setup', setupArgs('claude-code'));
  assert.equal(first.skill.status, 'written');
  const kept = await env.ok('setup', { agent_name: 'beta', harness: 'claude-code', no_link: true });
  assert.equal(kept.skill.status, 'kept');
  assert.equal(kept.skill.path, claudePath(env));
  assert.match(kept.skill.reason, /written for the agent "alpha", not "beta"/);
  assert.match(kept.skill.reason, /--skill write/);
  assert.match(kept.skill.text, /--as beta/, 'the text is still returned');
  assert.equal(readFileSync(claudePath(env), 'utf8'), first.skill.text);
  assert.ok(kept.next_steps.some((s: string) => /left as it is/.test(s) && /--skill write/.test(s)));
  const replaced = await env.ok('setup', { agent_name: 'beta', harness: 'claude-code', no_link: true, skill: 'write' });
  assert.equal(replaced.skill.status, 'written');
  assert.match(readFileSync(claudePath(env), 'utf8'), /--as beta/);
});

test('a skill file with no acrm marker is kept in auto mode and replaced by write', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  mkdirSync(join(skillFile(env, '.hermes'), 'skills', 'agent-crm'), { recursive: true });
  const path = skillFile(env, '.hermes', 'skills', 'agent-crm', 'SKILL.md');
  writeFileSync(path, 'my own notes');
  const kept = await env.ok('setup', setupArgs('hermes'));
  assert.equal(kept.skill.status, 'kept');
  assert.match(kept.skill.reason, /no acrm marker/);
  assert.equal(readFileSync(path, 'utf8'), 'my own notes');
  assert.equal((await env.ok('setup', setupArgs('hermes', { skill: 'write' }))).skill.status, 'written');
  assert.match(readFileSync(path, 'utf8'), /--as alpha/);
});

test('a symlinked skill file or skill directory is kept in auto mode; write goes through it and leaves the link', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const elsewhere = mkdtempSync(join(tmpdir(), 'acrm-link-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const dir = skillFile(env, '.claude', 'skills', 'agent-crm');
  mkdirSync(dir, { recursive: true });
  const target = join(elsewhere, 'shared-skill.md');
  writeFileSync(target, 'shared by someone');
  symlinkSync(target, claudePath(env));
  const file = await env.ok('setup', setupArgs('claude-code'));
  assert.equal(file.skill.status, 'kept');
  assert.match(file.skill.reason, /symlink/);
  assert.equal(readFileSync(target, 'utf8'), 'shared by someone');
  const forced = await env.ok('setup', setupArgs('claude-code', { skill: 'write' }));
  assert.equal(forced.skill.status, 'written');
  assert.equal(lstatSync(claudePath(env)).isSymbolicLink(), true, 'the link stays');
  assert.equal(readFileSync(target, 'utf8'), forced.skill.text);
  // The same with the directory a link.
  const env2 = makeEnv({ setup: false });
  t.after(env2.dispose);
  mkdirSync(skillFile(env2, '.claude', 'skills'), { recursive: true });
  const realDir = join(elsewhere, 'real-dir');
  mkdirSync(realDir);
  symlinkSync(realDir, skillFile(env2, '.claude', 'skills', 'agent-crm'));
  const dirKept = await env2.ok('setup', setupArgs('claude-code'));
  assert.equal(dirKept.skill.status, 'kept');
  assert.deepEqual(readdirSync(realDir), []);
  const dirForced = await env2.ok('setup', setupArgs('claude-code', { skill: 'write' }));
  assert.equal(dirForced.skill.status, 'written');
  assert.equal(lstatSync(skillFile(env2, '.claude', 'skills', 'agent-crm')).isSymbolicLink(), true);
  assert.equal(readFileSync(join(realDir, 'SKILL.md'), 'utf8'), dirForced.skill.text);
});

test('a skills folder linked to the shared folder (~/.claude/skills -> ~/.agents/skills) counts as shared: auto keeps out of it', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const shared = skillFile(env, '.agents', 'skills');
  mkdirSync(join(shared, 'agent-crm'), { recursive: true });
  mkdirSync(skillFile(env, '.claude'));
  symlinkSync(shared, skillFile(env, '.claude', 'skills'));
  const out = await env.ok('setup', setupArgs('claude-code'));
  assert.equal(out.skill.status, 'kept');
  assert.match(out.skill.reason, /symlink/);
  assert.deepEqual(readdirSync(join(shared, 'agent-crm')), [], 'no private skill, with this agent\'s name, was written into the shared folder');
  // A home that is itself reached through a link (the temp folder on macOS is) is not a reason to keep out.
  const plain = makeEnv({ setup: false });
  t.after(plain.dispose);
  mkdirSync(skillFile(plain, '.claude'));
  assert.equal((await plain.ok('setup', setupArgs('claude-code'))).skill.status, 'written');
});

test('the same agent running setup again after the template changed gets written; the shared location is unchanged for any agent', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  mkdirSync(skillFile(env, '.claude'));
  mkdirSync(skillFile(env, '.codex'));
  const real = env.rt.paths.appDir;
  assert.equal((await env.ok('setup', setupArgs('claude-code'))).skill.status, 'written');
  const codex = await env.ok('setup', setupArgs('codex'));
  assert.equal(codex.skill.status, 'written');
  const other = await env.ok('setup', { agent_name: 'beta', harness: 'codex', no_link: true });
  assert.equal(other.skill.status, 'unchanged', 'the shared skill names no agent');
  // A newer template.
  const app = mkdtempSync(join(tmpdir(), 'acrm-app-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  mkdirSync(join(app, 'skill'));
  writeFileSync(join(app, 'skill', 'SKILL.md'), `${SKILL_TEMPLATE}\nOne more line.\n`);
  env.rt.paths.appDir = app;
  const again = await env.ok('setup', setupArgs('claude-code'));
  assert.equal(again.skill.status, 'written');
  assert.match(readFileSync(claudePath(env), 'utf8'), /One more line/);
  assert.equal((await env.ok('setup', { agent_name: 'beta', harness: 'codex', no_link: true })).skill.status, 'written', 'a changed template is written to the shared file too');
  assert.notEqual(real, app);
});

test('--skill skip does not read the skill template, writes nothing and returns no text', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  mkdirSync(skillFile(env, '.claude'));
  const empty = mkdtempSync(join(tmpdir(), 'acrm-noskill-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  env.rt.paths.appDir = empty; // no skill/SKILL.md here
  const out = await env.ok('setup', setupArgs('claude-code', { skill: 'skip' }));
  assert.deepEqual(out.skill, { status: 'skipped', text: null, reason: 'skill is skip' });
  assert.deepEqual(filesUnder(userHome(env)), []);
  assert.ok(out.next_steps.some((s: string) => /skipped as asked/.test(s)));
});

test('a relocation variable that is not an absolute path is mentioned in the skill result\'s reason', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  env.rt.env.CLAUDE_CONFIG_DIR = 'relative/dir';
  const out = await env.ok('setup', setupArgs('claude-code'));
  assert.equal(out.skill.status, 'skipped');
  assert.match(out.skill.reason, /CLAUDE_CONFIG_DIR is set but is not an absolute path, so it was ignored/);
});

test('a fresh setup creates the home 0700 and the database 0600', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  await env.ok('setup', setupArgs('generic'));
  assert.equal(statSync(env.home).mode & 0o777, 0o700);
  assert.equal(statSync(env.rt.paths.dbPath).mode & 0o777, 0o600);
});

test('update ignores GIT_* variables of the caller', async (t) => {
  const { upstream, app } = appRepo(t);
  const other = mkdtempSync(join(tmpdir(), 'acrm-other-'));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  git(other, 'init', '-q');
  const env = makeEnv({ env: { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, 'nope') } });
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  newUpstreamCommit(upstream, 1);
  const out = await env.ok('update', {}, ATTEST);
  assert.equal(out.changed, true);
  assert.equal(git(app, 'rev-parse', 'HEAD'), git(upstream, 'rev-parse', 'HEAD'));
});

test('update on a detached HEAD or a branch with no upstream is a clear provider_error and changes nothing', async (t) => {
  for (const kind of ['detached', 'no-upstream'] as const) {
    const { upstream, app } = appRepo(t);
    const env = makeEnv();
    t.after(env.dispose);
    env.rt.paths.appDir = app;
    newUpstreamCommit(upstream, 1);
    if (kind === 'detached') git(app, 'checkout', '-q', '--detach');
    else git(app, 'checkout', '-q', '-b', 'feature');
    const before = git(app, 'rev-parse', 'HEAD');
    const out = await env.run('update', {}, ATTEST);
    assert.equal(out.ok, false, kind);
    const error = (out as { error: { code: string; message: string; hint: string } }).error;
    assert.equal(error.code, 'provider_error', kind);
    assert.match(error.message, /^git said: .+/, kind);
    assert.match(error.hint, /upstream|network/, kind);
    assert.equal(git(app, 'rev-parse', 'HEAD'), before, kind);
  }
});

test('update is sensitive: without --attest-human it is attestation_required and runs no git command; with it, it works as before', async (t) => {
  const { upstream, app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  const from = git(app, 'rev-parse', 'HEAD');
  newUpstreamCommit(upstream, 7);
  const to = git(upstream, 'rev-parse', 'HEAD');
  const refused = await env.run('update');
  assert.equal(refused.ok, false);
  assert.equal((refused as any).error.code, 'attestation_required');
  assert.equal(git(app, 'rev-parse', 'HEAD'), from, 'nothing was pulled');
  const cli = JSON.parse((await env.cli(['update', '--as', 'tester'])).stdout);
  assert.equal(cli.error.code, 'attestation_required');
  assert.equal(git(app, 'rev-parse', 'HEAD'), from);
  const done = await env.ok('update', {}, ATTEST);
  assert.equal(done.to, to);
  const help = await env.ok('help', { command: 'update' });
  assert.equal(help.sensitive, true);
  assert.equal(help.mcp_tool, 'acrm_run_sensitive');
  assert.equal(help.batchable, false);
});

test('update over MCP: acrm_run refuses it and names acrm_run_sensitive; acrm_run_sensitive runs it', async (t) => {
  const { upstream, app } = appRepo(t);
  const env = makeEnv({ env: { ACRM_AGENT: 'tester' } });
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  await env.ok('agent whoami');
  const from = git(app, 'rev-parse', 'HEAD');
  newUpstreamCommit(upstream, 7);
  const to = git(upstream, 'rev-parse', 'HEAD');
  const mcp = mcpSession(env);
  t.after(() => mcp.end());
  const call = async (name: string, args: unknown): Promise<any> => (await mcp.request('tools/call', { name, arguments: args })).result.structuredContent;
  const refused = await call('acrm_run', { command: 'update', attest_human: 'Yes' });
  assert.equal(refused.error.code, 'usage');
  assert.match(refused.error.hint, /acrm_run_sensitive/);
  assert.equal(git(app, 'rev-parse', 'HEAD'), from);
  const bare = await call('acrm_run_sensitive', { command: 'update' });
  assert.equal(bare.error.code, 'attestation_required');
  assert.equal(git(app, 'rev-parse', 'HEAD'), from);
  const ok = await call('acrm_run_sensitive', { command: 'update', attest_human: 'Yes, update acrm to the newest version' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.to, to);
});

test('every hint an install command gives that runs a sensitive command shows --attest-human and says the person approves', async (t) => {
  const sensitive = buildRegistry().list().filter((d) => d.sensitive).map((d) => d.name);
  const texts: string[] = [];
  const keep = (e: unknown): void => {
    const answer = e as { error?: { hint?: string }; data?: { next?: string; next_steps?: string[] } };
    if (answer.error?.hint) texts.push(answer.error.hint);
    if (answer.data?.next) texts.push(answer.data.next);
    texts.push(...(answer.data?.next_steps ?? []));
  };
  // not a git checkout, local changes, a failed pull
  const { upstream, app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  newUpstreamCommit(upstream, 1);
  git(app, 'checkout', '-q', '--detach');
  keep(await env.run('update', {}, ATTEST));
  git(app, 'checkout', '-q', '-');
  writeFileSync(join(app, 'a.txt'), 'edited');
  keep(await env.run('update', {}, ATTEST));
  const plain = mkdtempSync(join(tmpdir(), 'acrm-nogit-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  env.rt.paths.appDir = plain;
  keep(await env.run('update', {}, ATTEST));
  // an install whose skill template cannot be read
  keep(await env.run('setup', setupArgs('claude-code')));
  assert.ok(texts.length >= 4, JSON.stringify(texts));
  let checked = 0;
  for (const text of texts) {
    for (const name of sensitive) {
      if (!new RegExp(`(?:\\bacrm |\\brun |\`acrm )${name}\\b`).test(text)) continue;
      checked++;
      assert.match(text, /--attest-human/, text);
      assert.match(text, /person/, text);
    }
  }
  assert.ok(checked >= 3, `${checked}: ${JSON.stringify(texts)}`);
});

test('update on a database whose triggers do not match is refused with trigger_mismatch and pulls nothing; the hint names the pull by hand', async (t) => {
  const { upstream, app } = appRepo(t);
  const env = makeEnv();
  t.after(env.dispose);
  env.rt.paths.appDir = app;
  const from = git(app, 'rev-parse', 'HEAD');
  newUpstreamCommit(upstream, 2);
  const raw = env.openRaw();
  raw.raw.exec('DROP TRIGGER acrm_audit_people_ins');
  raw.close();
  const answer = await env.run('update', {}, ATTEST);
  assert.equal(answer.ok, false, JSON.stringify(answer));
  if (answer.ok) return;
  assert.equal(answer.error.code, 'conflict');
  assert.equal((answer.error.details as { reason: string }).reason, 'trigger_mismatch');
  assert.equal('op' in answer, false);
  assert.equal(git(app, 'rev-parse', 'HEAD'), from, 'nothing was pulled');
  assert.ok(answer.error.hint.includes(`git -C ${shellWord(app)} pull --ff-only`), answer.error.hint);
  assert.match(answer.error.hint, /`acrm update --attest-human "<the person's words>"` is refused as well/);
});
