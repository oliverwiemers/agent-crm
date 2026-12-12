import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AcrmError } from '../core/errors.ts';
import { ATTEST_FLAG, REASON_FLAG, SETUP_LINE } from '../core/hint.ts';
import { MIGRATIONS } from '../core/migrations.ts';
import { nearest } from '../core/suggest.ts';
import { isBatchable, mcpToolFor } from '../core/registry.ts';
import type { CommandDef } from '../core/registry.ts';
import type { Runtime } from '../core/types.ts';
import type { Schema } from '../core/validate.ts';
import { VERSION } from '../version.ts';
import { AGENT_NAME_PATTERN } from './agents.ts';
import { shellWord } from '../core/shell.ts';
import { launcherPath } from '../core/launcher.ts';
import { genericMcpSnippet, HARNESSES, installSkill, lstatOk, mcpServer } from './install.ts';
import type { SkillResult } from './install.ts';
import { cutText } from '../core/validate.ts';
import { insertRow } from './entities.ts';
import { SEED_TIERS } from './tiers.ts';

type LinkStatus = 'created' | 'exists' | 'skipped' | 'foreign';

/** Whether `path` is a symlink that resolves to the same file as `target`. */
function isLauncherLink(path: string, target: string): boolean {
  try { return lstatSync(path).isSymbolicLink() && realpathSync(path) === realpathSync(target); } catch { return false; }
}

/**
 * The home holds the database, the tokens and the backups. A home that `git clone` created (the app folder lives in it) is 755: close it to
 * 0700 when it is wider than that and belongs to this user. Someone else's folder is left alone.
 */
function closeHome(home: string): void {
  const st = statSync(home);
  if ((st.mode & 0o077) !== 0 && st.uid === process.getuid?.()) chmodSync(home, 0o700);
}

interface LinkReport { path: string; status: LinkStatus; blocker?: string }

/** Links <HOME>/.local/bin/acrm to the launcher. Never replaces anything that is already there. */
function linkLauncher(rt: Runtime, skip: boolean): LinkReport {
  const path = join(rt.env.HOME || homedir(), '.local', 'bin', 'acrm');
  if (skip) return { path, status: 'skipped' };
  const target = join(rt.paths.appDir, 'bin', 'acrm');
  const settled = (): LinkStatus => (isLauncherLink(path, target) ? 'exists' : 'foreign');
  if (lstatOk(path)) return { path, status: settled() };
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    // The directory itself is a regular file: report it, and leave it alone.
    if ((e as { code?: string }).code === 'EEXIST') return { path, status: 'foreign', blocker: dir };
    throw new AcrmError('internal', `could not create ${dir}: ${(e as { code?: string }).code ?? 'unknown error'}`, 'fix the permissions on that directory, or run `acrm setup` again with --no-link');
  }
  try {
    symlinkSync(target, path);
  } catch (e) {
    // Something appeared at the path since it was checked.
    if ((e as { code?: string }).code === 'EEXIST') return { path, status: settled() };
    throw new AcrmError('internal', `could not create ${path}: ${(e as { code?: string }).code ?? 'unknown error'}`, 'fix the permissions on that directory, or run `acrm setup` again with --no-link');
  }
  return { path, status: 'created' };
}

const setup: CommandDef = {
  name: 'setup', summary: 'Create the database, register this agent, and link acrm into ~/.local/bin. Run in a terminal only: no MCP tool runs it', kind: 'write', role: 'none', bootstrap: true, shellOnly: SETUP_LINE,
  args: {
    type: 'object', required: ['agent_name'], additionalProperties: false,
    properties: {
      agent_name: { type: 'string', pattern: AGENT_NAME_PATTERN, description: 'the name this agent will pass as --as' },
      harness: { type: 'string', minLength: 1, maxLength: 100, default: 'generic', description: 'which agent harness this is, for example claude-code' },
      no_link: { type: 'boolean', description: 'do not link acrm into ~/.local/bin' },
      skill: { type: 'string', enum: ['auto', 'write', 'skip'], default: 'auto', description: 'auto writes the skill file for a known harness whose config directory exists, and keeps a file that was written for another agent; write creates the directory too and replaces any file; skip writes nothing and returns no text' },
    },
  },
  examples: ['acrm setup --agent-name wendy --harness claude-code'],
  handler(ctx, args) {
    // Runs as the system agent on every call, so an agent that already exists is returned exactly as it is.
    let agent = ctx.db.prepare('SELECT name, role FROM agents WHERE name = ?').get(args.agent_name) as { name: string; role: string } | undefined;
    const created = agent === undefined;
    const cadenceTiers: string[] = [];
    if (!agent) {
      const others = (ctx.db.prepare("SELECT COUNT(*) AS n FROM agents WHERE id <> 'agt_system'").get() as { n: number }).n;
      const role = others === 0 ? 'admin' : 'writer';
      ctx.db.prepare('INSERT INTO agents(id, name, kind, role, email_send, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, 0, ?, ?)')
        .run(ctx.newId('agt'), args.agent_name, args.harness, role, ctx.now, ctx.now);
      agent = { name: args.agent_name, role };
      // The first agent of a database gets the three starting tiers, unless someone already made tiers.
      if (others === 0 && (ctx.db.prepare('SELECT COUNT(*) AS n FROM tiers').get() as { n: number }).n === 0) {
        for (const [name, days] of SEED_TIERS) { insertRow(ctx, 'tiers', { name, cadence_days: days }); cadenceTiers.push(name); }
      }
    }
    closeHome(ctx.rt.paths.home);
    const { blocker, ...link } = linkLauncher(ctx.rt, args.no_link === true);
    const launcher = shellWord(launcherPath(ctx.rt));
    const skill = installSkill(ctx.rt, args.harness ?? 'generic', agent.name, args.skill ?? 'auto');
    const mcp = { snippet: (HARNESSES[args.harness ?? 'generic']?.mcpSnippet ?? genericMcpSnippet)(mcpServer(ctx.rt), agent.name) };
    const nextSteps = [
      `Check it works: ${launcher} agent whoami --as ${agent.name}`,
      `Check the install: ${launcher} doctor`,
      `See every command: ${launcher} help (pass --as ${agent.name} after the command)`,
      ...skillSteps(skill),
      `Optional, to use the CRM as MCP tools: ${launcher} mcp is the server (acrm_help, acrm_run, acrm_run_sensitive, acrm_send_email); register it with mcp.snippet, which setup does not run for you`,
      `To send email, ask the person whether to connect Gmail or Outlook and follow ${join(ctx.rt.paths.appDir, 'docs', 'email-gmail.md')} or ${join(ctx.rt.paths.appDir, 'docs', 'email-outlook.md')}`,
    ];
    if (blocker) nextSteps.push(`${blocker} exists but is not a directory, so acrm was not linked there and it was left alone; use ${launcher} directly`);
    else if (link.status === 'foreign') nextSteps.push(`${link.path} already exists and was left alone; use ${launcher} directly`);
    if (link.status === 'created' || link.status === 'exists') nextSteps.push(`To type just acrm, make sure ${dirname(link.path)} is on PATH`);
    return { home: ctx.rt.paths.home, db: ctx.rt.paths.dbPath, agent: { name: agent.name, role: agent.role, created }, cadence_tiers: cadenceTiers, link, skill, mcp, next_steps: nextSteps };
  },
};

function skillSteps(skill: SkillResult): string[] {
  if (skill.status === 'kept') {
    return [`${skill.path} was left as it is (${skill.reason}). Store skill.text in your own persistent instructions, or replace the file with --skill write if it is yours`];
  }
  if (skill.status === 'skipped' && skill.text === null) return ['The skill file was skipped as asked; nothing was written'];
  if (skill.status === 'skipped') {
    return [`No skill file was written${skill.reason ? ` (${skill.reason})` : ''}. So that later sessions know about the CRM, store skill.text in your own persistent instructions or memory, as a skill named agent-crm if your harness has skills`];
  }
  return [`The skill is ${skill.status === 'written' ? 'written to' : 'already at'} ${skill.path}; a session that is already running may need a restart or a skill reload to see it`];
}

const version: CommandDef = {
  name: 'version', summary: 'Show the acrm, Node and schema versions', kind: 'meta', role: 'none',
  args: { type: 'object', additionalProperties: false },
  examples: ['acrm version'],
  meta: () => ({ version: VERSION, node: process.version, schema_version: Math.max(...MIGRATIONS.map((m) => m.version)) }),
};

function usageLine(def: CommandDef): string {
  const props = def.args.properties ?? {};
  const required = new Set(def.args.required ?? []);
  const positional = def.positional ?? [];
  const parts = ['acrm', def.name, ...positional.map((name) => (required.has(name) ? `<${name}>` : `[${name}]`))];
  for (const [name, schema] of Object.entries(props)) {
    if (positional.includes(name)) continue;
    const flag = `--${name.replaceAll('_', '-')}`;
    const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
    const shown = types.find((t) => t !== 'null') ?? 'json';
    const text = flag + (shown === 'boolean' ? '' : ` <${shown === 'array' ? 'value, repeatable' : shown}>`);
    parts.push(required.has(name) ? text : `[${text}]`);
  }
  if (def.role !== 'none' && !def.bootstrap && def.kind !== 'meta') parts.push('--as <agent>');
  if (def.requiresReason) parts.push(REASON_FLAG);
  // A send needs the person's words when it is sent with an approval code (ask mode); in auto mode it does not.
  if (def.sensitive) parts.push(ATTEST_FLAG);
  else if (def.sends) parts.push(`[${ATTEST_FLAG}]`);
  return parts.join(' ');
}

const helpArgs: Schema = {
  type: 'object', additionalProperties: false,
  properties: {
    command: { type: 'string', maxLength: 100, description: 'a command name, or its first word when `verb` gives the second' },
    verb: { type: 'string', maxLength: 100, description: 'the second word of a two-word command' },
  },
};

const help: CommandDef = {
  name: 'help', summary: 'List the commands, or describe one', kind: 'meta', role: 'none', positional: ['command', 'verb'], args: helpArgs,
  examples: ['acrm help', 'acrm help agent list', 'acrm help setup'],
  meta(m, args) {
    if (args.command === undefined && args.verb === undefined) {
      return {
        commands: m.registry.list().map((d) => ({ name: d.name, summary: d.summary, kind: d.kind, role: d.role })).sort((a, b) => a.name.localeCompare(b.name)),
        also: ['`acrm mcp` runs the MCP server (tools acrm_help, acrm_run, acrm_run_sensitive, acrm_send_email); it is not a command in this list', '`acrm doctor` checks the install and says how to fix each problem'],
      };
    }
    if (args.command === undefined) throw new AcrmError('validation', '"verb" needs "command"', 'give the whole name, for example `acrm help agent list`');
    const name = args.verb === undefined ? args.command : `${args.command} ${args.verb}`;
    const def = m.registry.get(name);
    if (!def) {
      const close = nearest(name, m.registry.list().map((d) => d.name));
      throw new AcrmError('not_found', `no command named "${cutText(name, 100)}"`, close ? `did you mean \`acrm help ${close}\`? \`acrm help\` lists every command` : 'run `acrm help` to list the commands');
    }
    return {
      name: def.name, summary: def.summary, kind: def.kind, role: def.role, usage: usageLine(def), args: def.args, positional: def.positional ?? [],
      sensitive: def.sensitive === true, requires_reason: def.requiresReason === true, batchable: isBatchable(def), mcp_tool: mcpToolFor(def), examples: def.examples ?? [],
    };
  },
};

export const systemCommands: CommandDef[] = [setup, version, help];
