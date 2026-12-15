import { chmodSync, closeSync, openSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { KEY_FILE_ENV, keyHash, newAgentKey } from '../core/agent-key.ts';
import { AcrmError } from '../core/errors.ts';
import { line } from '../core/hint.ts';
import { newFileTarget } from '../core/outpath.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { shellWord } from '../core/shell.ts';
import { cutText } from '../core/validate.ts';
import type { Schema } from '../core/validate.ts';
import { assertKeyedAdminRemains, findAgent, SYSTEM_AGENT_ID } from './agents.ts';

const nameArg: Schema = { type: 'string', minLength: 1, maxLength: 100, description: 'the agent\'s name' };

/** Writes the key to a new file only this user can read. Nothing else ever holds the key: not the database, the log or the answer. */
function writeKeyFile(path: string, key: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try { writeSync(fd, `${key}\n`); } finally { closeSync(fd); }
  chmodSync(path, 0o600);
}

const keyArgs: Schema = {
  type: 'object', additionalProperties: false, required: ['name', 'out'],
  properties: {
    name: nameArg,
    out: { type: 'string', minLength: 1, maxLength: 4096, description: 'an absolute path for the new key file, in an existing directory that only this agent\'s harness reads; the file must not exist yet' },
  },
};

/** Writes a new key for the agent to a new file and stores its hash; the key it had before, if any, stops working. */
function giveKey(ctx: HandlerCtx, name: string, out: string): Record<string, unknown> {
  const row = findAgent(ctx.db, name);
  if (row.id === SYSTEM_AGENT_ID) throw new AcrmError('permission_denied', 'the system agent cannot have a key', 'give a key to a registered agent instead; `acrm agent list` shows them');
  const path = newFileTarget(ctx.rt, out, { dir: join(ctx.rt.env.HOME ?? '/', '.config'), name: `acrm-${row.name}.key` });
  const key = newAgentKey();
  writeKeyFile(path, key);
  try {
    ctx.db.prepare('UPDATE agents SET key_hash = ?, updated_at = ? WHERE id = ?').run(keyHash(key), ctx.now, row.id);
  } catch (e) {
    rmSync(path, { force: true });
    throw e;
  }
  const replaced = row.key_hash !== null;
  return {
    id: row.id, name: row.name, has_key: true, replaced, key_file: path, env: { [KEY_FILE_ENV]: path },
    next_steps: [
      `Set ${KEY_FILE_ENV}=${shellWord(path)} in the environment of the agent "${row.name}" and of no other agent: for its MCP server, in the "env" of the acrm entry; for its shell, where its harness sets environment variables (in Claude Code, "env" in settings.json). Never paste the key itself into a chat, a command or a file of another agent`,
      `Keep ${path} where only that agent's harness reads it, and deny the other agents' harnesses that path: a key stops an agent from typing another agent's name, not from reading another agent's key file`,
      `Check it: with ${KEY_FILE_ENV} set, \`acrm agent whoami --as ${row.name}\` answers auth "key"`,
      ...(replaced ? [`The key ${row.name} had before stopped working with this operation`] : [`From now on a call as "${row.name}" without the key is refused`]),
    ],
  };
}

const issue: CommandDef = {
  name: 'key issue', kind: 'write', role: 'admin', sensitive: true, positional: ['name'],
  summary: `Give an agent a new secret key, written to a new file that only this user can read; the key is never printed or stored. From then on the agent is known by the key (${KEY_FILE_ENV} names the file), its name alone is refused, and a key cannot act under another agent's name. Replaces a key it had`,
  args: keyArgs,
  examples: [
    'acrm key issue hestia --out /Users/you/.hermes/profiles/hestia/acrm.key --as me --attest-human "<the person\'s words>"',
    'acrm key issue me --out /Users/you/.claude/acrm-me.key --as me --attest-human "<the person\'s words>"',
  ],
  handler: (ctx, args) => giveKey(ctx, args.name, args.out),
};

export const RECOVER_LINE = 'acrm key recover <name> --out <file>';

const recover: CommandDef = {
  name: 'key recover', kind: 'write', role: 'none', positional: ['name'], shellOnly: RECOVER_LINE, revertible: false, batchable: false,
  notRevertibleHint: 'a key is never handed back; run `acrm key recover` again for a new one, or have an admin revoke it',
  summary: 'For the person, in a terminal of their own: give an agent a new key when its key is lost and no admin can act any more (for example the only admin\'s). It asks on the terminal and runs only when the person types back the code it shows, so an agent that runs commands without a terminal cannot use it, and no MCP tool runs it. Runs as the system agent and writes the key to a new file, like key issue',
  args: keyArgs,
  terminalConfirm: (args) => `This gives the agent "${cutText(String(args.name), 100)}" a new key, written to ${cutText(String(args.out), 300)}. If it has a key, that key stops working.`,
  examples: ['acrm key recover me --out /Users/you/.claude/acrm-me.key'],
  handler: (ctx, args) => giveKey(ctx, args.name, args.out),
};

const revoke: CommandDef = {
  name: 'key revoke', kind: 'write', role: 'admin', sensitive: true, positional: ['name'],
  summary: 'Remove an agent\'s key: the key stops working, and the agent is known by its name alone again (refused while the policy agents.require_key is on)',
  args: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: nameArg } },
  examples: ['acrm key revoke hestia --as me --attest-human "<the person\'s words>"'],
  handler(ctx, args) {
    const row = findAgent(ctx.db, args.name);
    if (row.key_hash === null) return { id: row.id, name: row.name, has_key: false, revoked: false };
    if (row.role === 'admin' && row.disabled === 0) assertKeyedAdminRemains(ctx.db, row.id);
    ctx.db.prepare('UPDATE agents SET key_hash = NULL, updated_at = ? WHERE id = ?').run(ctx.now, row.id);
    return {
      id: row.id, name: row.name, has_key: false, revoked: true,
      next_steps: [`Remove ${KEY_FILE_ENV} from the environment of "${row.name}" and delete its key file; to give it a new key, run \`${line('key issue', `${row.name} --out <file>`)}\``],
    };
  },
};

export const keyCommands: CommandDef[] = [issue, revoke, recover];
