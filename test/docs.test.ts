import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgv } from '../src/cli.ts';
import { buildRegistry } from '../src/commands/index.ts';
import { renderSkill } from '../src/commands/install.ts';
import type { Registry } from '../src/core/registry.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const registry: Registry = buildRegistry();

const DOCS = ['README.md', 'INSTALL.md', 'SECURITY.md', 'CONTRIBUTING.md', 'docs/email-gmail.md', 'docs/email-outlook.md', 'docs/security.md'];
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

interface Found { file: string; line: string; launcher: string; rest: string }

/** Every command line in a document: lines inside fenced code blocks, and inline `code` spans, that start with the launcher. */
function commandLines(path: string): Found[] {
  const found: Found[] = [];
  let fenced = false;
  for (const raw of render(path).split('\n')) {
    if (/^\s*```/.test(raw)) { fenced = !fenced; continue; }
    if (fenced) {
      const m = FENCED_LINE.exec(raw.trim());
      if (m) found.push({ file: path, line: raw.trim(), launcher: m[1]!, rest: m[2] ?? '' });
      continue;
    }
    for (const span of raw.matchAll(/`([^`]+)`/g)) {
      const m = INLINE_SPAN.exec(span[1]!);
      if (m) found.push({ file: path, line: span[1]!, launcher: m[1]!, rest: m[2]! });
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
  if (tokens[0] === 'mcp') return [];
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

test('every `acrm ...` command line in INSTALL.md, README.md, the docs and skill/SKILL.md names a registered command and only flags it declares', () => {
  let checked = 0;
  for (const path of COMMAND_DOCS) {
    for (const found of commandLines(path)) {
      const argv = parseLine(found);
      if (argv.length === 0) continue;
      try {
        parseArgv(argv, registry);
      } catch (e) {
        assert.fail(`${path}: "${found.line}" does not parse: ${e instanceof Error ? e.message : String(e)}`);
      }
      checked++;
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
    for (const m of read(path).matchAll(/`((?:docs\/|skill\/|bin\/|src\/|test\/|assets\/|\.github\/)[\w./-]+|[A-Z]+\.md|package-lock\.json)`/g)) {
      assert.ok(existsSync(join(ROOT, m[1]!)), `${path} names ${m[1]}, which does not exist`);
    }
  }
});

test('README is under 120 lines, keeps the icon line and contains the install sentence', () => {
  const text = read('README.md');
  assert.ok(text.split('\n').length < 120, `README has ${text.split('\n').length} lines`);
  assert.ok(text.startsWith('<img src="assets/icon.svg" width="64" height="64" alt="">'), 'the icon line is gone');
  assert.match(text, /Install <repo-url> and set it up for me/);
  assert.ok(text.includes('INSTALL.md'));
  assert.doesNotMatch(text, /https?:\/\/github\.com\//, 'the repository has no public URL yet');
  assert.match(text, /not yet been (confirmed|tested|verified)[^.]*(live|real)/i, 'the live-service limitation must be stated');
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

test('docs/security.md gives permission rules that parse, name real commands, and keep every sensitive command on ask', () => {
  const text = read('docs/security.md');
  const blocks = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!) as { permissions?: { allow?: string[]; ask?: string[] } });
  assert.ok(blocks.length >= 1, 'security.md has no JSON settings block');
  const rules = blocks.flatMap((b) => b.permissions?.ask ?? []);
  const allows = blocks.flatMap((b) => b.permissions?.allow ?? []);
  const MUST_ASK = ['email send', 'email resolve', 'suppression remove', 'policy set', 'agent update', 'account connect', 'account finish', 'account disconnect', 'audit revert'];
  for (const command of MUST_ASK) {
    assert.ok(registry.get(command), `${command} is not a command`);
    assert.ok(rules.some((r) => r === `Bash(acrm ${command} *)`), `no ask rule for acrm ${command}`);
    assert.ok(rules.some((r) => /^Bash\(\/.*\/bin\/acrm /.test(r) && r.includes(` ${command} *)`)), `no ask rule for the absolute path spelling of ${command}`);
  }
  assert.ok(rules.includes('mcp__acrm__acrm_send_email'), 'no ask rule for the send tool');
  for (const a of allows) assert.doesNotMatch(a, /^Bash\((acrm|\/.*\/bin\/acrm)( \*)?\)$/, `a blanket allow defeats the approval step: ${a}`);
  assert.ok(!allows.includes('mcp__acrm__acrm_send_email') && !allows.includes('mcp__acrm'), 'the send tool is allowed');
  // Everything the ask rules name is something that really needs the person: sensitive, or the send.
  for (const command of MUST_ASK) {
    const def = registry.get(command)!;
    assert.ok(def.sensitive || def.sends || command === 'audit revert' || command === 'email send', `${command} is neither sensitive nor a send`);
  }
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
