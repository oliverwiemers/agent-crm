import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgv } from '../src/cli.ts';
import { buildRegistry } from '../src/commands/index.ts';
import { renderSkill } from '../src/commands/install.ts';
import type { Registry } from '../src/core/registry.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const registry: Registry = buildRegistry();

const DOCS = ['README.md', 'INSTALL.md', 'SECURITY.md', 'CONTRIBUTING.md', 'docs/README.md', 'docs/email-gmail.md', 'docs/email-outlook.md', 'docs/security.md', 'docs/first-live-send.md'];
/** Documents that tell a reader to run commands. The skill is checked too: its placeholders are filled in first. */
const COMMAND_DOCS = [...DOCS, 'skill/SKILL.md'];

const render = (path: string): string => {
  const text = read(path);
  return path === 'skill/SKILL.md' ? renderSkill(text, { agentName: 'docs', acrmBin: 'acrm', harness: 'docs' }) : text;
};

/** The ways a document may name the launcher: `acrm`, `~/.agent-crm/app/bin/acrm`, or an absolute path ending in `/bin/acrm`. */
const LAUNCHER = String.raw`(?:acrm|~\/\.agent-crm\/app\/bin\/acrm|\/[\w./-]*\/bin\/acrm)`;
const FENCED_LINE = new RegExp(`^(?:\\$ )?(${LAUNCHER})(?: (.*))?$`);
const INLINE_SPAN = new RegExp(`^(${LAUNCHER}) ([a-z][a-z-]*(?: .*)?)$`);

interface Found { file: string; line: string; launcher: string; rest: string; fenced: boolean }

/** Every command line in a document: lines inside fenced code blocks, and inline `code` spans, that start with the launcher. */
function commandLines(path: string): Found[] {
  const found: Found[] = [];
  let fenced = false;
  for (const raw of render(path).split('\n')) {
    if (/^\s*```/.test(raw)) { fenced = !fenced; continue; }
    if (fenced) {
      const m = FENCED_LINE.exec(raw.trim());
      if (m) found.push({ file: path, line: raw.trim(), launcher: m[1]!, rest: m[2] ?? '', fenced: true });
      continue;
    }
    for (const span of raw.matchAll(/`([^`]+)`/g)) {
      const m = INLINE_SPAN.exec(span[1]!);
      if (m) found.push({ file: path, line: span[1]!, launcher: m[1]!, rest: m[2]!, fenced: false });
    }
  }
  return found;
}

/** Splits like a POSIX shell for plain words and quotes. Stops at a redirection, pipe or `&&`. */
function words(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let started = false;
  let quote: string | null = null;
  const push = (): void => { if (started) out.push(current); current = ''; started = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = null; else current += c;
    } else if (c === "'" || c === '"') { quote = c; started = true; }
    else if (c === ' ') push();
    else if (started === false && (c === '<' || c === '>' || c === '|' || c === '&') && !/^<[^>\s]*>/.test(text.slice(i))) break;
    else { current += c; started = true; }
  }
  push();
  return out;
}

const isPlaceholder = (token: string): boolean => /^<[^>]*>$/.test(token) || /^<[^>]*>[,.]?$/.test(token);

/** What a placeholder must be replaced with so that parseArgv can read it: a value of the type the schema expects. */
function sample(type: string | undefined): string {
  if (type === 'integer' || type === 'number') return '1';
  if (type === 'object') return '{}';
  if (type === 'array') return '[]';
  return 'x';
}

function parseLine(found: Found): string[] {
  const tokens = words(found.rest);
  if (tokens[0] === 'mcp') {
    assert.deepEqual(tokens, ['mcp'], `${found.file}: "${found.line}": acrm mcp takes no arguments`);
    return [];
  }
  const first = tokens[0] ?? '';
  const def = registry.get(`${first} ${tokens[1] ?? ''}`) ?? registry.get(first);
  const props = def?.args.properties ?? {};
  const skip = def ? (registry.get(`${first} ${tokens[1] ?? ''}`) ? 2 : 1) : 0;
  const out = tokens.slice(0, skip);
  let positional = 0;
  for (let i = skip; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.startsWith('--') && t !== '--') {
      out.push(t);
      const name = t.slice(2).replaceAll('-', '_');
      const next = tokens[i + 1];
      if (next !== undefined && !t.includes('=') && isPlaceholder(next) && Object.hasOwn(props, name)) {
        const type = props[name]!.type;
        out.push(sample(Array.isArray(type) ? type[0] : type));
        i++;
      }
      continue;
    }
    if (isPlaceholder(t)) {
      const slot = def?.positional?.[positional];
      const type = slot === undefined ? undefined : props[slot]?.type;
      out.push(sample(Array.isArray(type) ? type[0] : type));
    } else out.push(t);
    positional++;
  }
  return out;
}

test('every `acrm ...` command line in INSTALL.md, README.md, the docs and skill/SKILL.md names a registered command, only flags it declares, and carries the flags it requires', () => {
  let checked = 0;
  for (const path of COMMAND_DOCS) {
    for (const found of commandLines(path)) {
      const argv = parseLine(found);
      if (argv.length === 0) { checked++; continue; }
      let parsed: ReturnType<typeof parseArgv>;
      try {
        parsed = parseArgv(argv, registry);
      } catch (e) {
        assert.fail(`${path}: "${found.line}" does not parse: ${e instanceof Error ? e.message : String(e)}`);
      }
      checked++;
      if (!found.fenced) continue;
      const { def, args, globals, stdinJson } = parsed;
      const where = `${path}: "${found.line}"`;
      if (!stdinJson && !(def.name === 'batch' && args.file !== undefined)) {
        for (const name of def.args.required ?? []) assert.ok(args[name] !== undefined, `${where} leaves out the required --${name.replaceAll('_', '-')}`);
      }
      if (def.requiresReason) assert.ok(globals.reason !== undefined, `${where} leaves out the required --reason`);
      if (def.sensitive) assert.ok(globals.attestHuman !== undefined, `${where} leaves out the required --attest-human`);
      if (def.role !== 'none' && def.kind !== 'meta') assert.ok(globals.as !== undefined, `${where} leaves out --as`);
    }
  }
  assert.ok(checked > 60, `only ${checked} command lines were found; the extraction is probably broken`);
});

test('INSTALL.md uses the absolute launcher path in every command and never pipes into a shell or edits a shell startup file', () => {
  const text = read('INSTALL.md');
  const lines = commandLines('INSTALL.md');
  assert.ok(lines.length >= 8, 'INSTALL.md has too few acrm commands');
  for (const found of lines) {
    assert.notEqual(found.launcher, 'acrm', `INSTALL.md writes a bare acrm: "${found.line}"`);
  }
  assert.doesNotMatch(text, /\|\s*(sudo\s+)?(ba|z|da)?sh\b/, 'INSTALL.md pipes into a shell');
  assert.doesNotMatch(text, /\b(curl|wget)\b/, 'INSTALL.md downloads something');
  const fencedLines = text.split('```').filter((_, i) => i % 2 === 1).join('\n');
  assert.doesNotMatch(fencedLines, /\.(zshrc|bashrc|bash_profile|profile|zprofile)\b|>>\s*~/, 'a command edits a shell startup file');
  assert.match(text, /not .*(allowlist|allow-list|auto-approve)/i, 'INSTALL.md must say not to allowlist `email send`');
  for (const word of ['--agent-name', '--harness', 'doctor', 'acrm mcp', 'git clone', '~/.agent-crm/app']) assert.ok(text.includes(word), `INSTALL.md never mentions ${word}`);
});

test('relative links in the docs point at files that exist', () => {
  let checked = 0;
  for (const path of DOCS) {
    for (const m of read(path).matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = m[1]!;
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const file = target.split('#')[0]!;
      assert.ok(existsSync(resolve(ROOT, dirname(path), file)), `${path} links to ${target}, which does not exist`);
      checked++;
    }
  }
  assert.ok(checked >= 8, 'the documents link to each other');
});

test('every file path named in a document exists', () => {
  for (const path of DOCS) {
    for (const m of read(path).matchAll(/`((?:docs\/|skill\/|bin\/|scripts\/|src\/|test\/|assets\/|\.github\/)[\w./-]+|[A-Z]+\.md|package-lock\.json)`/g)) {
      assert.ok(existsSync(join(ROOT, m[1]!)), `${path} names ${m[1]}, which does not exist`);
    }
  }
});

test('README is under 120 lines, keeps the icon line and contains the install sentence', () => {
  const text = read('README.md');
  assert.ok(text.split('\n').length < 120, `README has ${text.split('\n').length} lines`);
  assert.ok(text.startsWith('<img src="assets/icon.svg" width="64" height="64" alt="">'), 'the icon line is gone');
  assert.match(text, /Install https:\/\/github\.com\/oliverwiemers\/agent-crm and set it up for me/);
  assert.ok(text.includes('INSTALL.md'));
  assert.doesNotMatch(text, /<repo-url>/, 'the install sentence must carry the real address, not a placeholder');
  assert.match(text, /not yet been (confirmed|tested|verified)[^.]*(live|real)/i, 'the live-service limitation must be stated');
});

test('the first-live-send checklist says the tests use fake providers and that no real send has been made', () => {
  const text = read('docs/first-live-send.md');
  assert.match(text, /fake Gmail and Outlook providers/);
  assert.match(text, /have not sent a real message/);
  assert.match(text, /Nothing on this page has been ticked/);
  const drafts = text.split('\n').filter((l) => l.includes('acrm email draft'));
  assert.equal(drafts.length, 2, 'one draft command in each provider part');
  for (const d of drafts) assert.match(d, /--account-id <acct_id>/, 'a draft names the account it sends from');
  const parts = text.split(/^## /m).filter((p) => /^(Gmail|Outlook)\n/.test(p));
  assert.equal(parts.length, 2);
  for (const part of parts) assert.match(part, /details\.preview\.from/, 'each part tells the owner to check the sender in the preview');
  for (const word of ['approval_required', 'doctor --online', 'email resolve', 'Sent', 'Allow public client flows', 'Testing', 'Gmail API']) assert.ok(text.includes(word), `the checklist never mentions ${word}`);
});

test('LICENSE is MIT', () => {
  const text = read('LICENSE');
  assert.match(text, /^MIT License\n/);
  assert.match(text, /Copyright \(c\) 2026 agent-crm contributors/);
  assert.match(text, /Permission is hereby granted, free of charge/);
  assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('every command or file named in a hint, next step or summary in src/ exists', () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${dir}/${e.name}`); else if (e.name.endsWith('.ts')) files.push(`${dir}/${e.name}`);
    }
  };
  walk('src');
  let commands = 0;
  let paths = 0;
  for (const file of files) {
    const text = read(file);
    for (const m of text.matchAll(/`acrm ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?[^`$]*`/g)) {
      const name = m[1] === 'mcp' ? 'mcp' : registry.get(`${m[1]} ${m[2] ?? ''}`) ? `${m[1]} ${m[2]}` : m[1]!;
      assert.ok(name === 'mcp' || registry.get(name), `${file}: \`${m[0].slice(1, -1)}\` names no command`);
      commands++;
    }
    for (const m of text.matchAll(/\bdocs\/([\w-]+\.md)/g)) {
      assert.ok(existsSync(join(ROOT, 'docs', m[1]!)), `${file} names docs/${m[1]}, which does not exist`);
      paths++;
    }
    for (const m of text.matchAll(/'(email-(?:gmail|outlook)\.md)'/g)) {
      assert.ok(existsSync(join(ROOT, 'docs', m[1]!)), `${file} names docs/${m[1]}, which does not exist`);
      paths++;
    }
  }
  assert.ok(commands > 20 && paths >= 3, `only ${commands} commands and ${paths} paths were found`);
});

/** The commands whose use needs the person: every sensitive command, and the send. */
// A command a person confirms at a terminal goes on ask too: some harnesses can type into a running command.
const GATED = registry.list().filter((d) => d.sensitive === true || d.sends === true || d.terminalConfirm !== undefined).map((d) => d.name).sort();
const SPELLINGS = ['acrm', '~/.agent-crm/app/bin/acrm', '/home/you/.agent-crm/app/bin/acrm', '~/.local/bin/acrm', '/home/you/.local/bin/acrm'];

test('docs/security.md gives permission rules that parse and keep exactly the sensitive commands and the send on ask, in every spelling', () => {
  const text = read('docs/security.md');
  const blocks = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!) as { permissions?: { allow?: string[]; ask?: string[] } });
  assert.ok(blocks.length >= 1, 'security.md has no JSON settings block');
  const asks = blocks.flatMap((b) => b.permissions?.ask ?? []);
  const allows = blocks.flatMap((b) => b.permissions?.allow ?? []);
  // The commands the ask rules name, per spelling, must be the live set of sensitive commands and the send (audit revert is an optional extra).
  for (const spelling of SPELLINGS) {
    const prefix = `Bash(${spelling} `;
    const named = asks.filter((r) => r.startsWith(prefix) && r.endsWith(' *)')).map((r) => r.slice(prefix.length, -3)).filter((c) => c !== 'audit revert').sort();
    assert.deepEqual(named, GATED, `the ask rules for ${spelling} differ from the sensitive commands and the send of the live registry`);
  }
  for (const r of asks) {
    const m = /^Bash\((.+?) ([a-z]+(?: [a-z]+)?) \*\)$/.exec(r);
    if (m) assert.ok(registry.get(m[2]!) && SPELLINGS.includes(m[1]!), `ask rule ${r} names no command or an unknown spelling`);
  }
  assert.ok(asks.includes('mcp__acrm__acrm_send_email') && asks.includes('mcp__acrm__acrm_run_sensitive'), 'both gated MCP tools need an ask rule');
  assert.ok(allows.includes('mcp__acrm__acrm_help') && allows.includes('mcp__acrm__acrm_run'));
  for (const a of allows) {
    assert.doesNotMatch(a, /^Bash\((acrm|\S*\/bin\/acrm)( \*)?\)$/, `a blanket allow defeats the approval step: ${a}`);
    assert.doesNotMatch(a, /acrm_send_email|acrm_run_sensitive|^mcp__acrm(__\*)?$/, `${a} allows a gated tool or the whole server`);
    const m = /^Bash\((.+?) ([a-z]+(?: [a-z]+)?) \*\)$/.exec(a);
    if (m) assert.ok(!GATED.includes(m[2]!) && m[2] !== 'audit revert', `${a} allows a gated command`);
  }
  // No document recommends allowing a gated tool or the whole server.
  for (const path of DOCS) assert.doesNotMatch(read(path), /"mcp__acrm(__\*)?"/, `${path} shows an allow-everything MCP rule`);
});

test('the documents name the four MCP tools of the real server and no other', () => {
  const lines = ['{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}', '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'];
  const home = mkdtempSync(join(tmpdir(), 'acrm-docs-'));
  try {
    const out = spawnSync(join(ROOT, 'bin/acrm'), ['mcp'], { input: `${lines.join('\n')}\n`, env: { PATH: process.env.PATH, HOME: home, ACRM_HOME: join(home, 'h'), ACRM_AGENT: 'docs' }, encoding: 'utf8' });
    const tools = (JSON.parse(out.stdout.trim().split('\n')[1]!) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['acrm_help', 'acrm_run', 'acrm_run_sensitive', 'acrm_send_email']);
    for (const path of COMMAND_DOCS) {
      for (const m of read(path).matchAll(/\bacrm_[a-z_]+\b/g)) assert.ok(tools.includes(m[0]), `${path} names the MCP tool ${m[0]}, which the server does not have`);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('INSTALL.md and docs/security.md keep telling the person about acrm_run_sensitive', () => {
  for (const path of ['INSTALL.md', 'docs/security.md']) assert.match(read(path), /\bacrm_run_sensitive\b/, `${path} no longer mentions acrm_run_sensitive`);
});

/** `data.x.y` paths as one throwaway home really prints them. Arrays are leaves. */
function paths(value: unknown, prefix: string, out: Set<string>): void {
  out.add(prefix);
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) for (const [k, v] of Object.entries(value)) paths(v, `${prefix}.${k}`, out);
}

test('JSON fields and error codes that the documents quote exist in the product', () => {
  const root = mkdtempSync(join(tmpdir(), 'acrm-docs-'));
  const found = new Set<string>();
  const run = (home: string, args: string[], extra: Record<string, string> = {}): void => {
    const out = spawnSync(join(ROOT, 'bin/acrm'), args, { env: { PATH: process.env.PATH, HOME: join(root, home), ACRM_HOME: join(root, home, 'h'), CLAUDE_CONFIG_DIR: join(root, home, '.claude'), ...extra }, encoding: 'utf8' });
    const envelope = JSON.parse(out.stdout) as { ok: boolean; data?: unknown };
    assert.ok(envelope.ok, `${args.join(' ')} failed: ${out.stdout.slice(0, 300)}`);
    paths(envelope.data, 'data', found);
  };
  try {
    mkdirSync(join(root, 'a', '.claude'), { recursive: true });
    mkdirSync(join(root, 'b'), { recursive: true });
    run('a', ['setup', '--agent-name', 'claude-code', '--harness', 'claude-code']);
    run('b', ['setup', '--agent-name', 'docs', '--harness', 'generic']);
    for (const args of [['doctor'], ['agent', 'whoami', '--as', 'docs'], ['brief', '--as', 'docs'], ['audit', 'head', '--as', 'docs'], ['audit', 'log', '--as', 'docs'], ['account', 'list', '--as', 'docs'], ['policy', 'get', '--as', 'docs']]) run('b', args);
    const head = spawnSync(join(ROOT, 'bin/acrm'), ['audit', 'head', '--as', 'docs'], { env: { PATH: process.env.PATH, HOME: join(root, 'b'), ACRM_HOME: join(root, 'b', 'h') }, encoding: 'utf8' });
    const { seq, hash } = (JSON.parse(head.stdout) as { data: { seq: number; hash: string } }).data;
    run('b', ['audit', 'verify', '--anchor-seq', String(seq), '--anchor-hash', hash, '--as', 'docs']);
  } finally { rmSync(root, { recursive: true, force: true }); }
  // What only a live sign-in prints is checked against the source that builds it.
  const accounts = read('src/commands/accounts.ts');
  const signIn = new Set(['status', 'authorize_url', 'user_code', 'browser_opened', 'expires_at', 'next', 'instructions', 'account', 'address']);
  let checked = 0;
  for (const path of COMMAND_DOCS) {
    for (const m of read(path).matchAll(/`(data\.[a-z_]+(?:\.[a-z_]+)*)`/g)) {
      const field = m[1]!;
      const last = field.split('.').at(-1)!;
      assert.ok(found.has(field) || (signIn.has(last) && (field.startsWith('data.account.') || field.split('.').length === 2) && accounts.includes(last)), `${path} quotes ${field}, which no command prints`);
      checked++;
    }
  }
  assert.ok(checked >= 30, `only ${checked} field names were found`);
  // Error codes, written in the documents as "code `x`", "`error.code` is `x`" or "`error.code` is `x` or `y`".
  const codes = new Set([...read('src/core/errors.ts').split('\n')[0]!.matchAll(/'([a-z_]+)'/g), ...read('src/core/errors.ts').split('\n')[1]!.matchAll(/'([a-z_]+)'/g), ...read('src/core/errors.ts').split('\n')[2]!.matchAll(/'([a-z_]+)'/g), ...read('src/core/errors.ts').split('\n')[3]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!));
  assert.ok(codes.has('usage') && codes.has('schema_changed') && codes.size >= 18, 'the error code list was not read');
  let cited = 0;
  for (const path of COMMAND_DOCS) {
    for (const m of read(path).matchAll(/(?:\bcode `|`error\.code` is `|`error\.code` is `[a-z_]+` or `|`code` of `)([a-z_]+)`/g)) {
      assert.ok(codes.has(m[1]!), `${path} cites the error code ${m[1]}, which does not exist`);
      cited++;
    }
  }
  assert.ok(cited >= 3, 'no error codes were found in the documents');
});

test('the email guides cite the sign-in statuses as error.details.status, and each one is a status the product gives', () => {
  // accounts.test.ts runs one refused sign-in per provider and reads details.status; here each value a guide cites must be one the source produces.
  const source = read('src/commands/accounts.ts') + read('src/email/outlook.ts');
  for (const [path, least] of [['docs/email-gmail.md', 2], ['docs/email-outlook.md', 4]] as const) {
    const cited = [...read(path).matchAll(/`error\.details\.status` is ((?:`[a-z_]+`(?:, | or )?)+)/g)].flatMap((m) => [...m[1]!.matchAll(/`([a-z_]+)`/g)].map((x) => x[1]!));
    assert.ok(cited.length >= least, `${path} cites ${cited.length} statuses`);
    for (const status of cited) assert.ok(source.includes(`'${status}'`), `${path} cites the status ${status}, which no sign-in gives`);
  }
  assert.doesNotMatch(read('docs/email-gmail.md'), /`provider_error` with status/);
});

test('the documents do not promise more undo, or a weaker anchor check, than the product has', () => {
  for (const path of [...DOCS, 'skill/SKILL.md']) {
    const text = read(path);
    assert.doesNotMatch(text, /any change can be undone|anything (an agent did|wrong in the CRM)[^.]*can be undone|everything in the CRM is revertible/i, `${path} promises that everything can be undone`);
  }
  const security = read('docs/security.md');
  for (const needle of ['policy set', 'agent update', 'agent registration', 'never-email list', 'later operation', 'older database layout']) assert.ok(security.includes(needle), `security.md does not list the undo exception ${needle}`);
  assert.match(security, /audit verify --anchor-seq <seq> --anchor-hash <hash>/);
  for (const needle of ['## The anchor file', 'audit.anchor_path', 'audit.anchor_max_age_hours', '--check-file', 'db_id', 'modification time', 'cannot enforce', 'leads nowhere']) assert.ok(security.includes(needle), `security.md does not mention ${needle}`);
  assert.match(security, /anchor\.ok/);
  assert.doesNotMatch(security, /audit show <op>[^.]*(must be|equal|same)/i, 'security.md still compares a stored hash by eye');
  for (const path of ['README.md', 'INSTALL.md']) assert.match(read(path), /most changes|docs\/security\.md/, `${path} points to the undo exceptions`);
});

test('the email guides state the scopes, the token location and the two-call commands', () => {
  const gmail = read('docs/email-gmail.md');
  const outlook = read('docs/email-outlook.md');
  for (const text of [gmail, outlook]) {
    assert.match(text, /secrets\//);
    assert.match(text, /account connect/);
    assert.match(text, /account finish/);
    assert.match(text, /account disconnect/);
    assert.match(text, /cannot read/i);
    assert.match(text, /policy get/);
  }
  assert.match(gmail, /gmail\.send/);
  assert.match(gmail, /Send email on your behalf/);
  assert.match(gmail, /Personal/);
  assert.match(gmail, /seven days|7 days/);
  assert.match(gmail, /--credentials-file/);
  assert.match(gmail, /--no-open/);
  assert.match(gmail, /--redirect-url|redirect_url/);
  for (const scope of ['offline_access', 'Mail.Send', 'User.Read']) assert.ok(outlook.includes(scope), `the Outlook guide never names ${scope}`);
  assert.match(outlook, /Allow public client flows/);
  assert.match(outlook, /--tenant/);
  assert.match(outlook, /Microsoft Entra tenant/);
});

test('the CI workflow runs on push and pull request, on Node 22, 24 and 26, on Linux and macOS, with npm ci', () => {
  const text = read('.github/workflows/ci.yml');
  assert.match(text, /^on:\s*\n\s+push:/m);
  assert.match(text, /pull_request:/);
  assert.match(text, /node-version:\s*\[\s*22\s*,\s*24\s*,\s*26\s*\]/);
  assert.match(text, /os:\s*\[\s*ubuntu-latest\s*,\s*macos-latest\s*\]/);
  assert.match(text, /npm ci/);
  assert.match(text, /npm run typecheck/);
  assert.match(text, /npm test/);
  assert.ok(existsSync(join(ROOT, 'package-lock.json')), 'package-lock.json is missing');
});

test('SECURITY.md and CONTRIBUTING.md say what they must', () => {
  const security = read('SECURITY.md');
  assert.match(security, /docs\/security\.md/);
  assert.match(security, /advisor/i);
  const contributing = read('CONTRIBUTING.md');
  for (const needle of ['npm ci', 'npm test', 'npm run typecheck', 'runtime dependenc', 'invariant']) assert.ok(contributing.includes(needle), `CONTRIBUTING.md never mentions ${needle}`);
});

test('no command in a document, a help text or a hint writes a choice as a|b, which a shell runs as a pipe', () => {
  const glued = /[\w>]\|[\w<-]/;
  const problems: string[] = [];
  for (const path of COMMAND_DOCS) {
    let fenced = false;
    for (const raw of render(path).split('\n')) {
      if (/^\s*```/.test(raw)) { fenced = !fenced; continue; }
      const spans = fenced ? [raw] : [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
      for (const span of spans) if (glued.test(span)) problems.push(`${path}: ${span.trim()}`);
    }
  }
  const flagChoice = /--[a-z][a-z-]* [\w<>-]+\|[\w<>-]/;
  for (const def of registry.list()) {
    const text = JSON.stringify({ summary: def.summary, examples: def.examples, args: def.args, argHints: def.argHints });
    if (flagChoice.test(text)) problems.push(`help ${def.name}: ${flagChoice.exec(text)![0]}`);
  }
  const sources = (readdirSync(join(ROOT, 'src'), { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
  for (const file of sources) {
    for (const [i, l] of read(join('src', file)).split('\n').entries()) if (flagChoice.test(l)) problems.push(`src/${file}:${i + 1}: ${flagChoice.exec(l)![0]}`);
  }
  assert.deepEqual(problems, []);
});

test('the first-live-send checklist is linked from the README\'s known limitation and from INSTALL.md\'s hand-over', () => {
  const readme = read('README.md');
  const limitation = readme.slice(readme.indexOf('## Known limitation'), readme.indexOf('\n## ', readme.indexOf('## Known limitation') + 1));
  assert.match(limitation, /\(docs\/first-live-send\.md\)/);
  assert.match(read('INSTALL.md'), /`~\/\.agent-crm\/app\/docs\/first-live-send\.md`/);
});

test('the documentation index links to every document', () => {
  const mdIn = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => `${dir}/${e.name}`);
  const documents = [
    ...mdIn('docs').filter((p) => p !== 'docs/README.md'),
    ...mdIn('docs/superpowers/specs'),
    ...mdIn('docs/superpowers/plans'),
    'README.md', 'INSTALL.md', 'SECURITY.md', 'CONTRIBUTING.md', 'skill/SKILL.md',
  ];
  assert.ok(documents.length >= 13, `only ${documents.length} documents were found; the directory reading is probably broken`);
  const linked = new Set<string>();
  for (const m of read('docs/README.md').matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = m[1]!;
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    linked.add(resolve(ROOT, 'docs', target.split('#')[0]!));
  }
  for (const doc of documents) assert.ok(linked.has(join(ROOT, doc)), `docs/README.md has no link to ${doc}`);
});
