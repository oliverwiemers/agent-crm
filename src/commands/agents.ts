import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import type { Schema } from '../core/validate.ts';
import { line } from '../core/hint.ts';
import { getPolicy } from './policy.ts';
import { MAX_RULES, normaliseRules, readScope } from '../core/scope.ts';
import { LIMIT_KEYS, MAX_LIMIT, effectiveLimits, readLimits, recentChanges } from '../core/limits.ts';
import type { Limits } from '../core/limits.ts';
import { cutText } from '../core/validate.ts';

export const AGENT_NAME_PATTERN = '^[a-z0-9][a-z0-9._-]{0,62}$';
export const SYSTEM_AGENT_ID = 'agt_system';

interface AgentRow { id: string; name: string; kind: string; role: string; email_send: string | null; disabled: number; key_hash: string | null; scope: string | null; limits: string | null; external_text: number; created_at: string; updated_at: string }

const view = (row: AgentRow) => ({
  id: row.id, name: row.name, kind: row.kind, role: row.role, email_send: row.email_send, disabled: row.disabled === 1, has_key: row.key_hash !== null, scope: readScope(row.scope), limits: readLimits(row.limits), external_text: row.external_text === 1,
  created_at: row.created_at, updated_at: row.updated_at,
});

export function findAgent(db: DatabaseSync, name: string): AgentRow {
  const row = db.prepare('SELECT * FROM agents WHERE name = ?').get(name) as AgentRow | undefined;
  if (!row) throw new AcrmError('not_found', `no agent named "${cutText(name, 100)}"`, 'run `acrm agent list` to see the registered agents');
  return row;
}

const nameArg: Schema = { type: 'string', maxLength: 100 };
const kindArg: Schema = { type: 'string', minLength: 1, maxLength: 100, description: 'what the agent is, for example claude-code or codex' };

const register: CommandDef = {
  name: 'agent register', summary: 'Register a new agent', kind: 'write', role: 'admin', revertible: false, batchable: false,
  notRevertibleHint: 'agents are never deleted, so a registration stays; make the opposite change with the original command (`acrm agent update <name> --disabled --attest-human "<the person\'s words>"` disables an agent), with the person\'s approval',
  args: {
    type: 'object', required: ['name', 'kind'], additionalProperties: false,
    properties: { name: { type: 'string', pattern: AGENT_NAME_PATTERN }, kind: kindArg, role: { type: 'string', enum: ['reader', 'writer'], default: 'writer', description: 'reader or writer. An admin is made in two steps: register, then `agent update <name> --role admin --attest-human "<the person\'s words>"` with the person\'s approval' } },
  },
  argHints: { role: 'role is reader or writer; to make an admin, register the agent first, then run `acrm agent update <name> --role admin --attest-human "<the person\'s words>"` after the person approves; `acrm help agent register` shows the arguments' },
  examples: ['acrm agent register --name wendy --kind claude-code --as me', 'acrm agent register --name boss --kind codex --role reader --as me', 'acrm agent update boss --role admin --as me --attest-human "<the person\'s words>"'],
  handler(ctx, args) {
    const taken = ctx.db.prepare('SELECT id FROM agents WHERE name = ?').get(args.name);
    if (taken) throw new AcrmError('conflict', `an agent named "${args.name}" already exists`, 'pick another name, or run `acrm agent show` to see the existing one');
    const id = ctx.newId('agt');
    ctx.db.prepare('INSERT INTO agents(id, name, kind, role, email_send, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, 0, ?, ?)')
      .run(id, args.name, args.kind, args.role, ctx.now, ctx.now);
    return view(findAgent(ctx.db, args.name));
  },
};

const list: CommandDef = {
  name: 'agent list', summary: 'List the registered agents', kind: 'read', role: 'reader',
  args: { type: 'object', additionalProperties: false },
  examples: ['acrm agent list --as me'],
  handler: (ctx) => ({ items: (ctx.db.prepare('SELECT * FROM agents ORDER BY created_at, rowid').all() as unknown as AgentRow[]).map(view) }),
};

const show: CommandDef = {
  name: 'agent show', summary: 'Show one agent', kind: 'read', role: 'reader', positional: ['name'],
  args: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: nameArg } },
  examples: ['acrm agent show wendy --as me'],
  handler: (ctx, args) => view(findAgent(ctx.db, args.name)),
};

const whoami: CommandDef = {
  name: 'agent whoami', summary: 'Show the calling agent', kind: 'read', role: 'reader',
  args: { type: 'object', additionalProperties: false },
  examples: ['acrm agent whoami --as me'],
  handler(ctx) {
    const row = findAgent(ctx.db, ctx.actor.name);
    const limits = effectiveLimits(ctx.db, readLimits(row.limits));
    const used = recentChanges(ctx.db, row.id, ctx.now, null);
    return {
      ...view(row), auth: ctx.actor.auth,
      limits_in_effect: {
        changes_per_hour: { ...limits.changes_per_hour, used_in_last_hour: used.changes },
        deletes_per_hour: { ...limits.deletes_per_hour, used_in_last_hour: used.deletes },
      },
    };
  },
};

const update: CommandDef = {
  name: 'agent update', summary: 'Change an agent\'s role, email send mode, disabled state, or external_text (true: it reads text from outside, such as an inbox or the web, so every record it adds or changes is marked external)', kind: 'write', role: 'admin', sensitive: true, positional: ['name'],
  args: {
    type: 'object', required: ['name'], additionalProperties: false,
    properties: {
      name: nameArg,
      role: { type: 'string', enum: ['reader', 'writer', 'admin'] },
      email_send: { type: 'string', enum: ['off', 'ask', 'auto', 'inherit'], description: 'inherit follows the email.send_mode policy' },
      disabled: { type: 'boolean' },
      external_text: { type: 'boolean', description: 'true: the agent reads text from outside (an inbox, the web, a form), so every record it adds or changes is marked external' },
    },
  },
  examples: ['acrm agent update hestia --external-text --as me --attest-human "<the person\'s words>"', 'acrm agent update wendy --role reader --as me --attest-human "<the person\'s words>"', 'acrm agent update wendy --disabled --as me --attest-human "<the person\'s words>"'],
  handler(ctx, args) {
    const row = findAgent(ctx.db, args.name);
    if (row.id === SYSTEM_AGENT_ID) throw new AcrmError('permission_denied', 'the system agent cannot be changed', 'change a registered agent instead; `acrm agent list` shows them');
    if (args.role === undefined && args.email_send === undefined && args.disabled === undefined && args.external_text === undefined) {
      throw new AcrmError('validation', 'nothing to change', 'pass at least one of --role, --email-send, --disabled, --external-text');
    }
    const next = {
      role: args.role ?? row.role,
      email_send: args.email_send === undefined ? row.email_send : args.email_send === 'inherit' ? null : args.email_send,
      disabled: args.disabled === undefined ? row.disabled : args.disabled ? 1 : 0,
      external_text: args.external_text === undefined ? row.external_text : args.external_text ? 1 : 0,
    };
    if (next.role === 'admin' && row.role !== 'admin' && row.scope !== null) {
      throw new AcrmError('conflict', `"${row.name}" has a scope, and an admin has none`, `clear its scope first with \`${line('agent scope', `${row.name} --clear`)}\`, then make it an admin`);
    }
    const wasEnabledAdmin = row.role === 'admin' && row.disabled === 0;
    if (wasEnabledAdmin && (next.role !== 'admin' || next.disabled === 1)) {
      const others = (ctx.db.prepare("SELECT COUNT(*) AS n FROM agents WHERE role = 'admin' AND disabled = 0 AND id <> ? AND id <> ?").get(row.id, SYSTEM_AGENT_ID) as { n: number }).n;
      if (others === 0) throw new AcrmError('conflict', `"${row.name}" is the last enabled admin`, `make another agent admin first with \`${line('agent update', '<name> --role admin')}\` (the person approves it), then retry`);
    }
    if (wasEnabledAdmin && row.key_hash !== null && (next.role !== 'admin' || next.disabled === 1)) assertKeyedAdminRemains(ctx.db, row.id);
    if (next.role !== row.role || next.email_send !== row.email_send || next.disabled !== row.disabled || next.external_text !== row.external_text) {
      ctx.db.prepare('UPDATE agents SET role = ?, email_send = ?, disabled = ?, external_text = ?, updated_at = ? WHERE id = ?').run(next.role, next.email_send, next.disabled, next.external_text, ctx.now, row.id);
    }
    return view(findAgent(ctx.db, args.name));
  },
};

/**
 * While the policy agents.require_key is on, only an enabled admin with a key can act as an admin. Refuses a change that would leave none,
 * because nothing could then turn the policy off or issue a key.
 */
export function assertKeyedAdminRemains(db: DatabaseSync, losing: string): void {
  if (!getPolicy<boolean>(db, 'agents.require_key')) return;
  const others = (db.prepare("SELECT COUNT(*) AS n FROM agents WHERE role = 'admin' AND disabled = 0 AND key_hash IS NOT NULL AND id <> ? AND id <> ?").get(losing, SYSTEM_AGENT_ID) as { n: number }).n;
  if (others === 0) {
    throw new AcrmError('conflict', 'this would leave no enabled admin with a key while agents.require_key is on', `give another admin a key first with \`${line('key issue', '<name> --out <file>')}\` (the person approves it), or turn the policy off with \`${line('policy set', 'agents.require_key false')}\`, then retry`);
  }
}

const ruleList = (kind: 'allow' | 'deny'): Schema => ({
  type: 'array', maxItems: MAX_RULES, items: { type: 'string', minLength: 1, maxLength: 120 },
  description: kind === 'allow'
    ? 'commands this agent may run (repeatable): one or two command words, each may be *, for example "person *" or "search"; none given means every command its role permits'
    : 'commands or arguments this agent may never use (repeatable): "* delete", "email *", "policy *", or a command and one flag such as "person update --do-not-email" or "* --force"; a deny rule wins over every allow rule',
});

const scope: CommandDef = {
  name: 'agent scope', kind: 'write', role: 'admin', sensitive: true, positional: ['name'],
  summary: 'Limit what a reader or writer may run: allow rules list the commands it may use, deny rules the commands and arguments it may never use (deny wins). Replaces its whole scope; --clear removes it. Checked on the command line, over MCP and for every batch entry; agent whoami always works',
  args: {
    type: 'object', required: ['name'], additionalProperties: false,
    properties: { name: nameArg, allow: ruleList('allow'), deny: ruleList('deny'), clear: { type: 'boolean', description: 'remove the scope: the agent may run every command its role permits' } },
  },
  argHints: { allow: 'each rule is one or two command words (each may be *), for example --allow "person *" --allow search; `acrm help agent scope` explains', deny: 'each rule is one or two command words (each may be *) and optionally one flag, for example --deny "* delete" --deny "* --force"; `acrm help agent scope` explains' },
  examples: [
    'acrm agent scope hestia --allow search --allow context --allow "person *" --allow "company *" --allow "activity *" --allow "task add" --allow "task list" --deny "* delete" --deny "* --tier" --deny "* --do-not-email" --as me --attest-human "<the person\'s words>"',
    'acrm agent scope hestia --deny "email *" --deny "deal *" --as me --attest-human "<the person\'s words>"',
    'acrm agent scope hestia --clear --as me --attest-human "<the person\'s words>"',
  ],
  handler(ctx, args) {
    const row = findAgent(ctx.db, args.name);
    if (row.id === SYSTEM_AGENT_ID) throw new AcrmError('permission_denied', 'the system agent cannot be changed', 'change a registered agent instead; `acrm agent list` shows them');
    const rules = args.allow !== undefined || args.deny !== undefined;
    if (args.clear === true && rules) throw new AcrmError('validation', '--clear cannot be combined with --allow or --deny', 'clear the scope, or give the new rules (they replace the old ones), not both');
    if (args.clear !== true && !rules) throw new AcrmError('validation', 'nothing to change', 'give --allow and --deny rules (they replace the whole scope), or --clear to remove it');
    if (args.clear !== true && row.role === 'admin') {
      throw new AcrmError('conflict', `"${row.name}" is an admin, and an admin has no scope`, `limit a reader or writer instead; to limit this agent, first make it a writer with \`${line('agent update', `${row.name} --role writer`)}\``);
    }
    const next = args.clear === true ? null : JSON.stringify({ allow: normaliseRules(ctx.registry, args.allow ?? [], 'allow'), deny: normaliseRules(ctx.registry, args.deny ?? [], 'deny') });
    if (next !== row.scope) ctx.db.prepare('UPDATE agents SET scope = ?, updated_at = ? WHERE id = ?').run(next, ctx.now, row.id);
    return view(findAgent(ctx.db, args.name));
  },
};

const limitArg = (what: string): Schema => ({ type: ['integer', 'null'], minimum: 0, maximum: MAX_LIMIT, description: `how many rows this agent may ${what} in any hour; null for no cap` });

const limit: CommandDef = {
  name: 'agent limit', kind: 'write', role: 'admin', sensitive: true, positional: ['name'],
  summary: 'Cap how many rows one agent may change (add, update or delete) and delete in any hour, counted from the log; a command that would go over is refused whole and changes nothing. Without its own limit an agent has the policy agents.changes_per_hour and agents.deletes_per_hour. Sets only the limits given; --clear returns to the policy. A command that needs the person\'s words is never refused by a limit, so no limit locks out an admin',
  args: {
    type: 'object', required: ['name'], additionalProperties: false,
    properties: {
      name: nameArg, changes_per_hour: limitArg('add, update or delete'), deletes_per_hour: limitArg('delete'),
      clear: { type: 'boolean', description: 'remove the agent\'s own limits: the policy applies' },
    },
  },
  examples: [
    'acrm agent limit hestia --changes-per-hour 200 --deletes-per-hour 0 --as me --attest-human "<the person\'s words>"',
    'acrm agent limit importer --changes-per-hour null --as me --attest-human "<the person\'s words>"',
    'acrm agent limit hestia --clear --as me --attest-human "<the person\'s words>"',
  ],
  handler(ctx, args) {
    const row = findAgent(ctx.db, args.name);
    if (row.id === SYSTEM_AGENT_ID) throw new AcrmError('permission_denied', 'the system agent cannot be changed', 'change a registered agent instead; `acrm agent list` shows them');
    const given = LIMIT_KEYS.filter((k) => args[k] !== undefined);
    if (args.clear === true && given.length > 0) throw new AcrmError('validation', '--clear cannot be combined with a limit', 'clear the limits, or set them, not both');
    if (args.clear !== true && given.length === 0) throw new AcrmError('validation', 'nothing to change', 'give --changes-per-hour or --deletes-per-hour (a number, or null for no cap), or --clear to return to the policy');
    let next: string | null = null;
    if (args.clear !== true) {
      const own: Limits = { ...(readLimits(row.limits) ?? {}) };
      for (const k of given) own[k] = args[k];
      next = JSON.stringify(Object.fromEntries(LIMIT_KEYS.filter((k) => Object.hasOwn(own, k)).map((k) => [k, own[k]])));
    }
    if (next !== row.limits) ctx.db.prepare('UPDATE agents SET limits = ?, updated_at = ? WHERE id = ?').run(next, ctx.now, row.id);
    return view(findAgent(ctx.db, args.name));
  },
};

export const agentCommands: CommandDef[] = [register, list, show, whoami, update, scope, limit];
