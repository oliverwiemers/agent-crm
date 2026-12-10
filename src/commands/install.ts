// The install experience: the harness table and skill rendering that `setup` uses, and the `doctor`, `update` and `export` commands.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { verifyChain } from '../core/audit.ts';
import { AcrmError } from '../core/errors.ts';
import { MIGRATIONS } from '../core/migrations.ts';
import { shellWord } from '../core/shell.ts';
import type { CommandDef } from '../core/registry.ts';
import { auditedTables } from '../core/triggers.ts';
import { cutText } from '../core/validate.ts';
import type { AccountRow, Runtime } from '../core/types.ts';
import { accessToken, accountSecretName, endpoints } from '../email/oauth.ts';

type Env = Record<string, string | undefined>;

export interface Harness {
  name: string;
  /** Present means the harness is installed. `env` is only read for the relocation variable the harness documents. */
  configDir(home: string, env?: Env): string;
  skillPath(home: string, env?: Env): string;
  mcpSnippet(server: McpServer, agent: string): string;
  /** True when other harnesses read the same file, so it must not carry one agent's name. */
  shared: boolean;
  /** The documented variable that moves the harness's directory. */
  relocation: string;
}

/**
 * How a harness starts the MCP server: the Node binary that ran `setup`, by an absolute path (see `snippetNode`), and acrm's entry point.
 * An app launched from the desktop gets a minimal PATH without Homebrew, nvm or fnm, so the launcher (which looks `node` up on PATH) would
 * not start there.
 */
export interface McpServer { node: string; script: string }
/** The flags the launcher (bin/acrm) passes to Node; the snippet passes the same. */
export const NODE_FLAGS = ['--disable-warning=ExperimentalWarning'];
export const mcpServer = (rt: Runtime): McpServer => ({ node: snippetNode(rt.env.PATH, process.execPath), script: join(rt.paths.appDir, 'src', 'cli.ts') });

const realOrNull = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };

/**
 * The Node path the snippet names: the first `node` on PATH that is the same file as `execPath`, written as found, so a link such as
 * Homebrew's /opt/homebrew/bin/node keeps working after an upgrade deletes the versioned folder it points into. A link under a
 * temporary folder (`ephemeral`, by default the system's) or in fnm's per-shell folders lasts only as long as one shell, so it is
 * skipped. With no such link, `execPath` itself.
 */
export function snippetNode(pathValue: string | undefined, execPath: string, ephemeral: string[] = [tmpdir()]): string {
  const target = realOrNull(execPath);
  if (target === null) return execPath;
  const roots = ephemeral.flatMap((root) => [root, realOrNull(root)]).filter((root): root is string => root !== null).map((root) => resolve(root));
  const under = (path: string): boolean => roots.some((root) => { const rel = relative(root, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); });
  for (const dir of (pathValue ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, 'node');
    if (candidate.includes('fnm_multishells') || under(candidate)) continue;
    if (realOrNull(candidate) === target) return candidate;
  }
  return execPath;
}
const serverArgs = (server: McpServer): string[] => [...NODE_FLAGS, server.script, 'mcp'];
const shellCommand = (server: McpServer): string => [server.node, ...serverArgs(server)].map(shellWord).join(' ');

export const SKILL_NAME = 'agent-crm';
/** What a skill in a shared location says where an agent name goes. */
export const SHARED_AGENT_NAME = '<your-agent-name>';

const absoluteOr = (value: string | undefined, fallback: string): string => (value !== undefined && isAbsolute(value) ? value : fallback);

const claudeCodeDir = (home: string, env: Env = {}): string => absoluteOr(env.CLAUDE_CONFIG_DIR, join(home, '.claude'));
const hermesDir = (home: string, env: Env = {}): string => absoluteOr(env.HERMES_HOME, join(home, '.hermes'));

/**
 * Only harnesses whose skill location was confirmed on the official page on 2026-12-09. Anything else is handled as `generic`:
 * `setup` writes nothing and returns the skill text and an MCP snippet for the agent to store itself.
 */
export const HARNESSES: Record<string, Harness> = {
  // https://code.claude.com/docs/en/skills ("Personal: ~/.claude/skills/<skill-name>/SKILL.md"; the skill is read by every project).
  // https://code.claude.com/docs/en/env-vars (CLAUDE_CONFIG_DIR "Override the configuration directory (default: ~/.claude)"; it does not say skills move with it).
  // https://code.claude.com/docs/en/mcp (`claude mcp add [options] <name> -- <command> [args]`). `--env` is variadic (it takes several KEY=value), so the name goes BEFORE it:
  // `... --env KEY=v acrm -- <bin>` is refused by claude 2.1.339 with "Invalid environment variable format: acrm".
  'claude-code': {
    name: 'claude-code', shared: false, relocation: 'CLAUDE_CONFIG_DIR',
    configDir: claudeCodeDir,
    skillPath: (home, env) => join(claudeCodeDir(home, env), 'skills', SKILL_NAME, 'SKILL.md'),
    mcpSnippet: (server, agent) => `claude mcp add --scope user acrm --env ACRM_AGENT=${shellWord(agent)} -- ${shellCommand(server)}`,
  },
  // https://learn.chatgpt.com/docs/build-skills (was https://developers.openai.com/codex/skills; user skills: "$HOME/.agents/skills", SKILL.md must have name and description).
  // The skill location is not under CODEX_HOME, so only the detection directory follows CODEX_HOME (read in the official repo and the facts file; the skills page does not mention it).
  // https://developers.openai.com/codex/mcp (`codex mcp add <name> --env KEY=VALUE -- <command>`)
  codex: {
    name: 'codex', shared: true, relocation: 'CODEX_HOME',
    configDir: (home, env = {}) => absoluteOr(env.CODEX_HOME, join(home, '.codex')),
    skillPath: (home) => join(home, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
    mcpSnippet: (server, agent) => `codex mcp add acrm --env ACRM_AGENT=${shellWord(agent)} -- ${shellCommand(server)}`,
  },
  // https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/skills.md (user skills: "~/.hermes/skills/", name and description needed)
  // https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/reference/environment-variables.md (HERMES_HOME: "configuration and user-data home", default ~/.hermes)
  // MCP: `mcp_servers:` in config.yaml (same docs site, features/mcp.md)
  hermes: {
    name: 'hermes', shared: false, relocation: 'HERMES_HOME',
    configDir: hermesDir,
    skillPath: (home, env) => join(hermesDir(home, env), 'skills', SKILL_NAME, 'SKILL.md'),
    mcpSnippet: (server, agent) => `Add this under mcp_servers: in Hermes's config.yaml (~/.hermes/config.yaml, or $HERMES_HOME/config.yaml), then restart Hermes:\n  acrm:\n    command: ${JSON.stringify(server.node)}\n    args: ${JSON.stringify(serverArgs(server))}\n    env:\n      ACRM_AGENT: ${JSON.stringify(agent)}`,
  },
};

/** The MCP entry for a harness not in HARNESSES: the common shape of every stdio MCP configuration. */
export function genericMcpSnippet(server: McpServer, agent: string): string {
  return `Register a stdio MCP server in your harness's MCP configuration: ${JSON.stringify({ acrm: { command: server.node, args: serverArgs(server), env: { ACRM_AGENT: agent } } })}`;
}

export interface SkillVars { agentName: string; acrmBin: string; harness?: string; shared?: boolean }

/**
 * Replaces {{AGENT_NAME}}, {{ACRM_BIN}} and {{HARNESS}}, and keeps one of the two identity variants: the lines between
 * {{#PRIVATE}} and {{/PRIVATE}} (a location only one harness reads) or between {{#SHARED}} and {{/SHARED}}.
 * `acrmBin` is inserted as given: quote it first when it can hold spaces.
 */
export function renderSkill(template: string, vars: SkillVars): string {
  const variant = (vars.shared ? 'SHARED' : 'PRIVATE');
  const chosen = template.replace(/\{\{#(PRIVATE|SHARED)\}\}\n([\s\S]*?)\{\{\/\1\}\}\n/g, (_all, kind: string, body: string) => (kind === variant ? body : ''));
  return chosen.replaceAll('{{AGENT_NAME}}', () => vars.agentName).replaceAll('{{ACRM_BIN}}', () => vars.acrmBin).replaceAll('{{HARNESS}}', () => vars.harness ?? '<your-harness-name>');
}

export const launcherPath = (rt: Runtime): string => join(rt.paths.appDir, 'bin', 'acrm');
const templatePath = (rt: Runtime): string => join(rt.paths.appDir, 'skill', 'SKILL.md');
/** What to do when the database is newer than the code: the manual update, since `acrm update` cannot start on such a database. */
export const newerHint = (rt: Runtime): string => `update the code by hand with: git -C ${shellWord(rt.paths.appDir)} pull --ff-only, then run the command that failed again`;
const userHome = (rt: Runtime): string => rt.env.HOME || homedir();

function readTemplate(rt: Runtime): string {
  try { return readFileSync(templatePath(rt), 'utf8'); } catch {
    throw new AcrmError('internal', `the skill template ${templatePath(rt)} cannot be read`, 'the install is incomplete: with the person\'s approval run `acrm update --attest-human "<the person\'s words>"`, or clone the repository again');
  }
}

const templateTag = (template: string): string => createHash('sha256').update(template).digest('hex').slice(0, 12);
/** `for <agent>`: the agent a private skill was written for, or `shared` for a location several harnesses read. */
const MARKER = /<!-- acrm skill ([0-9a-f]{12}) for (\S+) -->/;
const SHARED_MARK = 'shared';

/** The skill as installed: placeholders filled and a trailing comment naming the template version and the agent, which `setup` and `doctor` read back. */
export function skillText(rt: Runtime, agentName: string, harness: string, shared: boolean): string {
  const template = readTemplate(rt);
  const body = renderSkill(template, { agentName: shared ? SHARED_AGENT_NAME : agentName, acrmBin: shellWord(launcherPath(rt)), harness, shared });
  return `${body.trimEnd()}\n\n<!-- acrm skill ${templateTag(template)} for ${shared ? SHARED_MARK : agentName} -->\n`;
}

export interface SkillResult { status: 'written' | 'unchanged' | 'skipped' | 'kept'; path?: string; text: string | null; reason?: string }

const isDirectory = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
const isLink = (path: string): boolean => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };
const codeOf = (e: unknown): string => (e as { code?: string }).code ?? 'unknown error';

function writeAtomically(path: string, text: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.SKILL.md.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, text, { mode: 0o644, flag: 'wx' });
    chmodSync(temp, 0o644);
    renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

/**
 * True when a folder between the harness's own folder and the skill file is a link: the real path of the skill's nearest existing folder
 * differs from where it would be without links. The harness folder and the home are resolved first, so a home that is itself reached through
 * a link (the temp folder on macOS) does not count. A skills folder linked to the shared folder does.
 */
function throughLink(path: string, configDir: string, home: string): boolean {
  const base = [configDir, home].find((b) => !relative(b, path).startsWith('..') && existsSync(b));
  if (base === undefined) return false;
  let dir = dirname(path);
  while (!existsSync(dir) && dir !== base) dir = dirname(dir);
  try { return realpathSync(dir) !== join(realpathSync(base), relative(base, dir)); } catch { return false; }
}

/** A skill file that is itself a link is written through, so the link stays; anything else is replaced atomically. */
function writeSkillFile(path: string, text: string): void {
  if (isLink(path)) writeFileSync(path, text);
  else writeAtomically(path, text);
}

/**
 * Writes the skill for `harness` when that harness is known and its config directory exists (or `mode` is write), and only when the
 * file differs. Never writes for another harness: a skill carries the registering agent's name, and a skill in a location several
 * harnesses read carries a placeholder instead. In `auto` mode a file that was written for another agent, has no marker, or sits
 * behind a symlink is kept as it is; `write` replaces it.
 */
export function installSkill(rt: Runtime, harnessName: string, agentName: string, mode: 'auto' | 'write' | 'skip'): SkillResult {
  if (mode === 'skip') return { status: 'skipped', text: null, reason: 'skill is skip' };
  const harness = HARNESSES[harnessName];
  const text = skillText(rt, agentName, harnessName, harness?.shared === true);
  if (!harness) {
    if (mode === 'write') throw new AcrmError('validation', `skill write needs a known harness, and "${cutText(harnessName, 100)}" is not one`, `use --harness ${Object.keys(HARNESSES).join(', ')}; for any other harness store skill.text in your own instructions`);
    return { status: 'skipped', text, reason: `no known skill location for harness "${cutText(harnessName, 100)}"` };
  }
  const home = userHome(rt);
  const path = harness.skillPath(home, rt.env);
  const relocated = rt.env[harness.relocation];
  const note = relocated !== undefined && relocated !== '' && !isAbsolute(relocated) ? `${harness.relocation} is set but is not an absolute path, so it was ignored` : null;
  const result = (r: SkillResult): SkillResult => (note === null ? r : { ...r, reason: r.reason ? `${r.reason}; ${note}` : note });
  if (mode === 'auto' && !isDirectory(harness.configDir(home, rt.env))) {
    return result({ status: 'skipped', text, reason: `${harness.configDir(home, rt.env)} does not exist, so ${harness.name} does not seem to be installed` });
  }
  let existing: string | null = null;
  try { existing = readFileSync(path, 'utf8'); } catch { /* absent or unreadable: written below */ }
  if (existing === text) return result({ status: 'unchanged', path, text });
  if (mode === 'auto') {
    const keep = (why: string): SkillResult => result({ status: 'kept', path, text, reason: `${why}; pass --skill write to replace it` });
    if (isLink(path) || throughLink(path, harness.configDir(home, rt.env), home)) return keep(`${path} is reached through a symlink, so it may be shared with another harness`);
    if (existing !== null) {
      const mark = MARKER.exec(existing);
      if (mark === null) return keep(`${path} exists but was not written by acrm setup (it has no acrm marker)`);
      const owner = harness.shared ? SHARED_MARK : agentName;
      if (mark[2] !== owner) return keep(`${path} was written for the agent "${mark[2]}", not "${agentName}"`);
    }
  }
  try {
    writeSkillFile(path, text);
  } catch (e) {
    if (mode === 'write') throw new AcrmError('internal', `could not write ${path}: ${codeOf(e)}`, 'fix the permissions on that directory, or run setup with --skill skip and store skill.text in your own instructions');
    return result({ status: 'skipped', text, reason: `could not write ${path} (${codeOf(e)})` });
  }
  return result({ status: 'written', path, text });
}

// ---- doctor ----

interface Check { name: string; ok: boolean; level: 'error' | 'warn'; detail: string; fix: string | null }

const pass = (name: string, level: Check['level'], detail: string): Check => ({ name, ok: true, level, detail, fix: null });
const fail = (name: string, level: Check['level'], detail: string, fix: string): Check => ({ name, ok: false, level, detail, fix });
/** A command line for a doctor fix: the absolute launcher, shell-quoted, so nothing depends on PATH. */
const cmd = (rt: Runtime, rest: string): string => `${shellWord(launcherPath(rt))} ${rest}`;
const reason = (e: unknown): string => cutText(e instanceof Error ? e.message : String(e), 200);

const MIN_NODE = [22, 18];
const newestSchema = (): number => Math.max(...MIGRATIONS.map((m) => m.version));

function nodeCheck(): Check {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const ok = major > MIN_NODE[0]! || (major === MIN_NODE[0] && minor >= MIN_NODE[1]!);
  return ok ? pass('node', 'error', `Node.js ${process.versions.node}`) : fail('node', 'error', `Node.js ${process.versions.node} is older than ${MIN_NODE.join('.')}`, 'install Node.js 22.18 or newer');
}

function sqliteCheck(): Check {
  const mem = new DatabaseSync(':memory:');
  try {
    try { mem.prepare("SELECT json('{}')").get(); } catch {
      return fail('sqlite', 'error', 'this SQLite build has no JSON functions', 'use a Node.js build with a full SQLite, for example the official one from nodejs.org');
    }
    try {
      mem.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
    } catch {
      return fail('sqlite', 'warn', 'FTS5 is missing from this SQLite build: search falls back to substring matching, which is less precise (no word prefixes, no accent folding)', 'use a Node.js build whose SQLite has FTS5, for example the official one from nodejs.org');
    }
    return pass('sqlite', 'warn', 'JSON and FTS5 are available');
  } finally { mem.close(); }
}

function homeCheck(rt: Runtime): Check {
  const home = rt.paths.home;
  if (!isDirectory(home)) return fail('home', 'error', `${home} does not exist`, `run ${cmd(rt, 'setup --agent-name <your-name> --harness <your-harness>')}`);
  try { accessSync(home, constants.R_OK | constants.W_OK | constants.X_OK); } catch {
    return fail('home', 'error', `${home} is not readable and writable by this user`, `fix the permissions: chmod u+rwx ${shellWord(home)}`);
  }
  const open: string[] = [];
  const fixes: string[] = [];
  const loose = (path: string): boolean => { try { return (statSync(path).mode & 0o077) !== 0; } catch { return false; } };
  if (loose(home)) { open.push(`${home} can be entered by other users`); fixes.push(`chmod 700 ${shellWord(home)}`); }
  if (loose(rt.paths.dbPath)) { open.push(`${rt.paths.dbPath} can be read by other users`); fixes.push(`chmod 600 ${shellWord(rt.paths.dbPath)}`); }
  return open.length === 0 ? pass('home', 'error', home) : fail('home', 'warn', `${open.join('; ')}; it holds contacts and email bodies`, fixes.join('; '));
}

type Opened = { ok: true; raw: DatabaseSync; version: number } | { ok: false; check: Check };

/** Opens the database read-only, without creating or migrating anything. */
function openReadOnly(rt: Runtime): Opened {
  const path = rt.paths.dbPath;
  const setup = `run ${cmd(rt, 'setup --agent-name <your-name> --harness <your-harness>')}`;
  if (!existsSync(path)) return { ok: false, check: fail('database', 'error', `no database at ${path}`, setup) };
  let raw: DatabaseSync | null = null;
  try {
    // With no -wal or -shm file next to it, no one has the database open: it is read as it is (immutable), which creates neither.
    // Otherwise a normal read-only connection is needed, to see rows still in the log and to notice a lock held by another process.
    const inUse = existsSync(`${path}-wal`) || existsSync(`${path}-shm`);
    raw = new DatabaseSync(inUse ? path : `${pathToFileURL(path).href}?immutable=1`, { readOnly: true });
    raw.exec('PRAGMA busy_timeout = 1000');
    const version = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const newest = newestSchema();
    if (version === 0) {
      raw.close();
      return { ok: false, check: fail('database', 'error', `${path} has no schema (an empty or unfinished file)`, `${setup}; if it keeps failing, move that file away first`) };
    }
    if (version > newest) {
      raw.close();
      return { ok: false, check: fail('database', 'error', `the database is at schema version ${version}, newer than this code (${newest})`, newerHint(rt)) };
    }
    raw.prepare('SELECT count(*) FROM sqlite_master').get();
    return { ok: true, raw, version };
  } catch (e) {
    raw?.close();
    const message = reason(e);
    if (/locked|busy/i.test(message)) return { ok: false, check: fail('database', 'error', `the database is locked by another process (${message})`, `wait a moment and run ${cmd(rt, 'doctor')} again; if it stays locked, find the process holding it (for example with lsof)`) };
    return { ok: false, check: fail('database', 'error', `the database cannot be read (${message})`, `it may be damaged: restore the newest file in ${rt.paths.backupsDir}, or keep the file for inspection and run ${cmd(rt, 'setup ...')} after moving it away`) };
  }
}

function databaseCheck(opened: Extract<Opened, { ok: true }>): Check {
  const newest = newestSchema();
  return pass('database', 'error', opened.version === newest ? `schema version ${opened.version}` : `schema version ${opened.version}; the next command migrates it to ${newest} (a backup is made first)`);
}

function chainCheck(rt: Runtime, raw: DatabaseSync): Check {
  try {
    const report = verifyChain(raw);
    if (report.ok) return pass('chain', 'error', `${report.ops} operations, ${report.changes} changes, chain intact`);
    return fail('chain', 'error', `${report.problems.length} problem(s) in the audit log, the first: ${report.problems[0]!.detail}`, `the log was changed outside acrm: run ${cmd(rt, 'audit verify --as <your-name>')} for the full list and compare with a backup under backups/`);
  } catch (e) {
    return fail('chain', 'error', `the audit log could not be read (${reason(e)})`, `run ${cmd(rt, 'audit verify --as <your-name>')}; restore from a backup under backups/ if it fails the same way`);
  }
}

function launcherCheck(rt: Runtime): Check {
  const path = launcherPath(rt);
  try { accessSync(path, constants.X_OK); return pass('launcher', 'error', path); } catch {
    return fail('launcher', 'error', `${path} is missing or not executable`, `run: chmod +x ${shellWord(path)} (or clone the repository again)`);
  }
}

function pathCheck(rt: Runtime): Check {
  const launcher = launcherPath(rt);
  const link = join(userHome(rt), '.local', 'bin', 'acrm');
  let ours: string | null = null;
  try { ours = realpathSync(launcher); } catch { /* the launcher check reports it */ }
  for (const dir of (rt.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, 'acrm');
    try {
      accessSync(candidate, constants.X_OK);
      if (ours !== null && realpathSync(candidate) === ours) return pass('path', 'warn', `acrm on PATH is ${candidate}`);
      return fail('path', 'warn', `acrm on PATH (${candidate}) is not this install`, `use ${shellWord(launcher)} directly, or put ${shellWord(dirname(link))} before it on PATH`);
    } catch { /* not in this directory */ }
  }
  const onPath = 'add this line to your shell profile: export PATH="$HOME/.local/bin:$PATH"';
  return fail('path', 'warn', 'acrm is not on PATH (every command still works with the full path)',
    lstatOk(link) ? onPath : `run \`${shellWord(launcher)} setup --agent-name <your-name> --harness <your-harness>\` to link acrm into ~/.local/bin, then ${onPath}`);
}

export const lstatOk = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };

function detectedHarness(rt: Runtime): Harness | null {
  return Object.values(HARNESSES).find((h) => isDirectory(h.configDir(userHome(rt), rt.env))) ?? null;
}

function skillCheck(rt: Runtime): Check {
  const template = (() => { try { return readTemplate(rt); } catch { return null; } })();
  const current = template === null ? null : templateTag(template);
  const found: { path: string; harness: string; tag: string | null; owner: string | null }[] = [];
  for (const h of Object.values(HARNESSES)) {
    const path = h.skillPath(userHome(rt), rt.env);
    try {
      const mark = MARKER.exec(readFileSync(path, 'utf8'));
      found.push({ path, harness: h.name, tag: mark?.[1] ?? null, owner: mark?.[2] ?? null });
    } catch { /* not installed there */ }
  }
  if (found.length === 0) {
    // No file exists at any known location, so --skill write replaces nobody's skill here.
    return fail('skill', 'warn', 'no harness has the acrm skill, so a new session will not know about the CRM',
      `run ${cmd(rt, 'setup --agent-name <your-name> --harness <your-harness> --skill write')} (harness: ${Object.keys(HARNESSES).join(', ')}); for another harness, store the skill.text it returns in your own instructions`);
  }
  const stale = found.filter((f) => f.tag !== current);
  if (stale.length > 0) {
    // Setup again with the arguments that wrote each file refreshes it; --skill write would replace a skill written for another agent.
    const again = stale.map((f) => `${cmd(rt, `setup --agent-name ${f.owner === null || f.owner === SHARED_MARK ? '<your-name>' : shellWord(f.owner)} --harness ${f.harness}`)}`);
    return fail('skill', 'warn', `out of date: ${stale.map((f) => f.path).join(', ')}`, `run setup again with the same arguments as before: ${again.join('; ')}`);
  }
  return pass('skill', 'warn', found.map((f) => f.path).join(', '));
}

const connectFix = (rt: Runtime, provider: string): string =>
  `sign in again: run ${cmd(rt, 'help account connect')}, then follow ${join(rt.paths.appDir, 'docs', provider === 'gmail' ? 'email-gmail.md' : 'email-outlook.md')}`;

function toAccount(row: Record<string, unknown>): AccountRow {
  return { id: String(row.id), provider: row.provider as AccountRow['provider'], address: String(row.address), client_id: String(row.client_id), tenant: (row.tenant as string | null) ?? null, is_default: row.is_default === 1, status: row.status as AccountRow['status'] };
}

async function accountsCheck(rt: Runtime, raw: DatabaseSync, online: boolean): Promise<Check> {
  let rows: AccountRow[];
  try { rows = (raw.prepare('SELECT * FROM email_accounts ORDER BY created_at, id').all() as Record<string, unknown>[]).map(toAccount); } catch (e) {
    return fail('accounts', 'warn', `the accounts could not be read (${reason(e)})`, `run ${cmd(rt, 'account list --as <your-name>')}`);
  }
  if (rows.length === 0) return pass('accounts', 'warn', 'no email account is connected; sending email is not set up (see docs/email-gmail.md or docs/email-outlook.md)');
  const lines: string[] = [];
  const fixes: string[] = [];
  for (const a of rows) {
    let line = `${a.address} (${a.provider}): ${a.status}`;
    if (a.status === 'needs_reauth') fixes.push(connectFix(rt, a.provider));
    if (online && a.status === 'connected') {
      try {
        const got = await accessToken(rt, a, { forceRefresh: true });
        if (got.ok) line += ', sign-in refreshed';
        else {
          line += `, refresh failed: ${got.message}`;
          fixes.push(got.reauth ? connectFix(rt, a.provider) : `check the network connection and run ${cmd(rt, 'doctor --online')} again`);
        }
      } catch (e) {
        line += `, refresh failed: ${reason(e)}`;
        fixes.push(`check the network connection and run ${cmd(rt, 'doctor --online')} again`);
      }
    }
    lines.push(line);
  }
  return fixes.length === 0 ? pass('accounts', 'warn', lines.join('; ')) : fail('accounts', 'warn', lines.join('; '), [...new Set(fixes)].join('; or '));
}

function secretsCheck(rt: Runtime, raw: DatabaseSync | null): Check {
  const dir = rt.paths.secretsDir;
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return pass('secrets', 'warn', 'no secrets stored'); }
  const problems: string[] = [];
  const fixes: string[] = [];
  const loose = (path: string, max: number): boolean => { try { return (statSync(path).mode & 0o777 & ~max) !== 0; } catch { return false; } };
  if (loose(dir, 0o700)) { problems.push(`${dir} is accessible to other users`); fixes.push(`chmod 700 ${shellWord(dir)}`); }
  for (const name of names) {
    const path = join(dir, name);
    if (loose(path, 0o600)) { problems.push(`${name} is accessible to other users`); fixes.push(`chmod 600 ${shellWord(path)}`); }
    const account = /^account-(.+)\.json$/.exec(name);
    if (account && raw) {
      let known = true;
      try { known = raw.prepare('SELECT 1 FROM email_accounts WHERE id = ?').get(account[1]!) !== undefined; } catch { /* unreadable table: nothing to compare */ }
      if (!known) { problems.push(`${name} belongs to no account`); fixes.push(`delete ${shellWord(path)} (it is a leftover sign-in)`); }
    }
    if (/^pending-/.test(name)) {
      try {
        const pending = JSON.parse(readFileSync(path, 'utf8')) as { expires_at?: unknown };
        if (typeof pending.expires_at === 'string' && Date.parse(pending.expires_at) < Date.parse(rt.deps.clock.now())) {
          problems.push(`${name} is an expired sign-in`); fixes.push(`delete ${shellWord(path)}, or start again as ${cmd(rt, 'help account connect')} describes`);
        }
      } catch { /* unreadable: not ours to judge */ }
    }
  }
  return problems.length === 0 ? pass('secrets', 'warn', `${names.length} stored`) : fail('secrets', 'warn', problems.join('; '), fixes.join('; '));
}

function devEndpointsCheck(rt: Runtime): Check {
  if (!rt.env.ACRM_DEV_ENDPOINTS) return pass('dev_endpoints', 'warn', 'not set');
  try { endpoints(rt); } catch (e) {
    return fail('dev_endpoints', 'error', `${reason(e)}: no email can be sent or account connected while it is set`, e instanceof AcrmError ? e.hint : 'unset ACRM_DEV_ENDPOINTS; it exists only for tests');
  }
  return fail('dev_endpoints', 'warn', `ACRM_DEV_ENDPOINTS is set (${rt.env.ACRM_DEV_ENDPOINTS}): provider requests go to test servers on this machine, not Google or Microsoft`, 'unset ACRM_DEV_ENDPOINTS; it exists only for tests');
}

function mcpCheck(rt: Runtime): Check {
  const harness = detectedHarness(rt);
  const snippet = (harness?.mcpSnippet ?? genericMcpSnippet)(mcpServer(rt), SHARED_AGENT_NAME);
  return pass('mcp', 'warn', `optional, to use the CRM as MCP tools (${harness?.name ?? 'generic'}): ${snippet}`);
}

const doctor: CommandDef = {
  name: 'doctor', kind: 'meta', role: 'none',
  summary: 'Check this install and say how to fix each problem: Node, SQLite, home, database, audit chain, launcher, PATH, skill, email accounts. Reads only; changes nothing',
  args: { type: 'object', additionalProperties: false, properties: { online: { type: 'boolean', description: 'also renew the sign-in of each connected email account (no email is sent)' } } },
  examples: ['acrm doctor', 'acrm doctor --online'],
  async meta(m, args: { online?: boolean }) {
    const rt = m.rt;
    const guarded = (name: string, level: Check['level'], fn: () => Check): Check => { try { return fn(); } catch (e) { return fail(name, level, `the check itself failed: ${reason(e)}`, `run ${cmd(rt, 'doctor')} again; report it if it repeats`); } };
    const checks: Check[] = [guarded('node', 'error', nodeCheck), guarded('sqlite', 'warn', sqliteCheck), guarded('home', 'error', () => homeCheck(rt))];
    const opened = openReadOnly(rt);
    try {
      if (opened.ok) {
        checks.push(databaseCheck(opened), guarded('chain', 'error', () => chainCheck(rt, opened.raw)));
      } else {
        const why = 'not checked: the database check failed';
        checks.push(opened.check, fail('chain', 'error', why, opened.check.fix ?? ''));
      }
      checks.push(guarded('launcher', 'error', () => launcherCheck(rt)), guarded('path', 'warn', () => pathCheck(rt)), guarded('skill', 'warn', () => skillCheck(rt)));
      if (opened.ok) {
        try { checks.push(await accountsCheck(rt, opened.raw, args.online === true)); } catch (e) { checks.push(fail('accounts', 'warn', `the check itself failed: ${reason(e)}`, `run ${cmd(rt, 'account list --as <your-name>')}`)); }
      } else checks.push(fail('accounts', 'warn', 'not checked: the database check failed', opened.check.fix ?? ''));
      checks.push(guarded('secrets', 'warn', () => secretsCheck(rt, opened.ok ? opened.raw : null)), guarded('dev_endpoints', 'warn', () => devEndpointsCheck(rt)), guarded('mcp', 'warn', () => mcpCheck(rt)));
    } finally {
      if (opened.ok) opened.raw.close();
    }
    return { ok: checks.every((c) => c.ok || c.level !== 'error'), checks };
  },
};

// ---- update ----

const GIT_TIMEOUT_MS = 120_000;

interface Ran { ok: boolean; out: string; err: string }

/** Runs a program with its arguments as an array (no shell). Never rejects. */
function run(rt: Runtime, file: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<Ran> {
  // No GIT_* variable of the caller (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE ...) may point git at some other repository.
  const inherited = Object.entries(rt.env).filter((e): e is [string, string] => e[1] !== undefined && !e[0].startsWith('GIT_'));
  const env = { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...Object.fromEntries(inherited), GIT_TERMINAL_PROMPT: '0' };
  return new Promise((done) => {
    execFile(file, args, { env, timeout, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      const missing = (error as { code?: string } | null)?.code === 'ENOENT';
      done({ ok: error === null, out: String(stdout).trim(), err: missing ? `${file} was not found` : cutText(String(stderr).trim() || (error?.message ?? ''), 300) });
    });
  });
}

type UpdateEffect = { kind: 'refused'; message: string; hint: string } | { kind: 'failed'; message: string } | { kind: 'done'; from: string; to: string; newSchema: number | null };

async function updateEffect(rt: Runtime): Promise<UpdateEffect> {
  const dir = rt.paths.appDir;
  const git = (...args: string[]): Promise<Ran> => run(rt, 'git', ['-C', dir, ...args]);
  const notGit = { kind: 'refused', message: `${dir} is not a git checkout of acrm`, hint: 'install acrm by cloning the repository to ~/.agent-crm/app, then run `acrm update --attest-human "<the person\'s words>"` again (it needs the person\'s approval)' } as const;
  const top = await git('rev-parse', '--show-toplevel');
  if (!top.ok) return notGit;
  try { if (realpathSync(top.out) !== realpathSync(dir)) return notGit; } catch { return notGit; }
  const dirty = await git('status', '--porcelain', '--untracked-files=no');
  if (!dirty.ok) return { kind: 'failed', message: dirty.err };
  if (dirty.out !== '') return { kind: 'refused', message: `${dir} has local changes`, hint: `commit or discard them first (git -C ${shellWord(dir)} status shows them), then run \`acrm update --attest-human "<the person's words>"\` again (it needs the person's approval)` };
  const before = await git('rev-parse', 'HEAD');
  if (!before.ok) return { kind: 'failed', message: before.err };
  const pull = await git('pull', '--ff-only');
  if (!pull.ok) return { kind: 'failed', message: pull.err || 'git pull failed' };
  const after = await git('rev-parse', 'HEAD');
  if (!after.ok) return { kind: 'failed', message: after.err };
  // The new code's own idea of its schema version; the running process still holds the old one.
  let newSchema: number | null = null;
  const version = await run(rt, process.execPath, ['--disable-warning=ExperimentalWarning', join(dir, 'src', 'cli.ts'), 'version'], 30_000);
  if (version.ok) {
    try { const n = (JSON.parse(version.out) as { data?: { schema_version?: unknown } }).data?.schema_version; if (typeof n === 'number') newSchema = n; } catch { /* stays null */ }
  }
  return { kind: 'done', from: before.out, to: after.out, newSchema };
}

const update: CommandDef = {
  name: 'update', kind: 'staged', role: 'admin', sensitive: true, revertible: false, refusesIdempotencyKey: true,
  notRevertibleHint: 'update changes the installed code, not CRM records; to go back, check out the older commit in the app directory with git',
  summary: 'Update acrm itself with `git pull --ff-only` in the app directory; this changes the program that holds the contacts and mailbox access, so it needs the person\'s attestation. Refuses when the app directory has local changes or is not a git checkout. Returns from, to, changed and schema_changed (true when the next command will migrate the database, after an automatic backup)',
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm update --attest-human "<the person\'s words>" --as me'],
  stages: {
    begin: () => ({}),
    effect: (rt) => updateEffect(rt),
    end(ctx, _begun, effect: UpdateEffect): ReturnType<NonNullable<CommandDef['stages']>['end']> {
      if (effect.kind === 'refused') return { ok: false, error: new AcrmError('conflict', effect.message, effect.hint), summary: { status: 'refused' } };
      if (effect.kind === 'failed') return { ok: false, error: new AcrmError('provider_error', `git said: ${effect.message}`, 'fix what git reports (a network problem, or a branch with no upstream), then run `acrm update --attest-human "<the person\'s words>"` again (it needs the person\'s approval)'), summary: { status: 'failed' } };
      const changed = effect.from !== effect.to;
      const data = {
        from: effect.from, to: effect.to, changed, schema_changed: effect.newSchema === null ? null : effect.newSchema > ctx.schemaVersion,
        next: changed ? `run ${shellWord(launcherPath(ctx.rt))} doctor; setup again (same arguments) refreshes the skill file` : 'already up to date',
      };
      return { ok: true, data, summary: { from: effect.from, to: effect.to, changed } };
    },
  },
};

// ---- export ----

const stamp = (iso: string): string => iso.replace(/[:.]/g, '-');

/** Integers outside the safe range become strings; blobs become base64; everything else is as stored. */
function jsonValue(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  return value;
}

const exportCommand: CommandDef = {
  name: 'export', kind: 'read', role: 'admin',
  summary: 'Write every CRM table and the audit log to a JSONL file, one {table, row} line per row (file mode 0600). Never includes sign-in secrets or idempotency keys. Returns the path and the row count per table',
  args: {
    type: 'object', additionalProperties: false,
    properties: { out: { type: 'string', minLength: 1, maxLength: 4096, description: 'an absolute path for the new file; default <home>/exports/export-<time>.jsonl. An existing file is never overwritten' } },
  },
  examples: ['acrm export --as me', 'acrm export --out /home/me/crm-backup.jsonl --as me'],
  handler(ctx, args: { out?: string }) {
    if (args.out !== undefined && !isAbsolute(args.out)) throw new AcrmError('validation', 'out must be an absolute path', `for example --out ${join(ctx.rt.paths.exportsDir, 'my-export.jsonl')}, or leave it out to use the default`);
    const path = args.out ?? join(ctx.rt.paths.exportsDir, `export-${stamp(ctx.now)}.jsonl`);
    if (args.out === undefined) {
      mkdirSync(ctx.rt.paths.exportsDir, { recursive: true, mode: 0o700 });
      chmodSync(ctx.rt.paths.exportsDir, 0o700);
    }
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (e) {
      const code = codeOf(e);
      if (code === 'EEXIST') throw new AcrmError('conflict', `${path} already exists`, 'choose a path that does not exist yet, or leave out --out');
      throw new AcrmError('validation', `${path} cannot be created (${code})`, 'give an absolute path in a directory that exists and that you can write to');
    }
    const counts: Record<string, number> = {};
    try {
      const tables = [...auditedTables(ctx.db), 'audit_op', 'audit_change'];
      for (const table of tables) {
        const order = table === 'audit_op' ? 'seq' : 'id';
        const stmt = ctx.db.prepare(`SELECT * FROM "${table}" ORDER BY ${order}`);
        stmt.setReadBigInts(true);
        counts[table] = 0;
        for (const row of stmt.iterate()) {
          writeSync(fd, `${JSON.stringify({ table, row }, jsonValue)}\n`);
          counts[table]!++;
        }
      }
      closeSync(fd);
    } catch (e) {
      try { closeSync(fd); } catch { /* already closed */ }
      rmSync(path, { force: true });
      throw e;
    }
    return { path, counts };
  },
};

export const installCommands: CommandDef[] = [doctor, update, exportCommand];
