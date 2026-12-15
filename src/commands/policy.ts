import type { DatabaseSync } from 'node:sqlite';
import { anchorPathProblem } from '../core/anchor-file.ts';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { line } from '../core/hint.ts';
import { cutText, validate } from '../core/validate.ts';
import type { Schema } from '../core/validate.ts';

const STAGE = '^[a-z0-9][a-z0-9_-]{0,39}$';

/** Every policy key, with the schema its value must satisfy and the value used when the stored one is missing or unusable. */
export const POLICY_KEYS: Record<string, { schema: Schema; default: unknown }> = {
  'email.send_mode': { schema: { type: 'string', enum: ['off', 'ask', 'auto'], description: 'one of off, ask, auto' }, default: 'ask' },
  'email.daily_cap': { schema: { type: 'integer', minimum: 0, maximum: 100000, description: 'an integer from 0 to 100000' }, default: 25 },
  'email.max_recipients': { schema: { type: 'integer', minimum: 1, maximum: 1000, description: 'an integer from 1 to 1000' }, default: 5 },
  'deals.stages': {
    schema: { type: 'array', items: { type: 'string', pattern: STAGE }, description: `an array of distinct stage names matching ${STAGE}, including "won" and "lost"` },
    default: ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'],
  },
  'deals.default_currency': { schema: { type: 'string', pattern: '^[A-Z]{3}$', description: 'a three-letter upper-case currency code such as USD' }, default: 'USD' },
  'audit.read_retention_days': { schema: { type: 'integer', minimum: 0, maximum: 36500, description: 'an integer number of days from 0 to 36500' }, default: 90 },
  'audit.anchor_path': {
    schema: { type: ['string', 'null'], maxLength: 4096, description: 'an absolute path to a file outside ~/.agent-crm and the acrm program directory, or null for no anchor file' },
    default: null,
  },
  'agents.require_key': { schema: { type: 'boolean', description: 'true or false; true refuses every agent that has no key (see `acrm key issue`)' }, default: false },
  'audit.anchor_max_age_hours': { schema: { type: 'integer', minimum: 1, maximum: 87600, description: 'an integer number of hours from 1 to 87600' }, default: 168 },
};

const listKeysHint = 'run `acrm policy get` to list the keys';

function knownKey(key: string): { schema: Schema; default: unknown } {
  const entry = Object.hasOwn(POLICY_KEYS, key) ? POLICY_KEYS[key] : undefined;
  if (!entry) throw new AcrmError('internal', `unknown policy key: ${cutText(key, 100)}`, listKeysHint);
  return entry;
}

/** The stored value of a policy key, or its default when the row is missing, is not JSON, or no longer fits the key's schema. */
export function getPolicy<T>(db: DatabaseSync, key: string): T {
  const entry = knownKey(key);
  const row = db.prepare('SELECT value FROM policy WHERE id = ?').get(key) as { value: string } | undefined;
  if (row) {
    try {
      const checked = validate(entry.schema, JSON.parse(row.value));
      if (checked.ok && stagesAreSound(key, checked.value)) return checked.value as T;
    } catch { /* an unreadable value falls back to the default */ }
  }
  return structuredClone(entry.default) as T;
}

function stagesAreSound(key: string, value: unknown): boolean {
  if (key !== 'deals.stages') return true;
  const stages = value as string[];
  return stages.includes('won') && stages.includes('lost') && new Set(stages).size === stages.length;
}

const getPolicyCommand: CommandDef = {
  name: 'policy get', summary: 'Show one policy value, or all of them', kind: 'read', role: 'reader', positional: ['key'],
  args: { type: 'object', properties: { key: { type: 'string', maxLength: 100 } }, additionalProperties: false },
  examples: ['acrm policy get --as me', 'acrm policy get email.send_mode --as me'],
  handler(ctx, args) {
    if (args.key !== undefined) {
      if (!Object.hasOwn(POLICY_KEYS, args.key)) throw new AcrmError('not_found', `no policy key "${cutText(String(args.key), 100)}"`, listKeysHint);
      return { key: args.key, value: getPolicy(ctx.db, args.key) };
    }
    return { items: Object.keys(POLICY_KEYS).map((key) => ({ key, value: getPolicy(ctx.db, key) })) };
  },
};

const setPolicyCommand: CommandDef = {
  name: 'policy set', summary: 'Change a policy value (the value is JSON; a bare word is taken as a string)', kind: 'write', role: 'admin',
  sensitive: true, requiresReason: true, positional: ['key', 'value'],
  args: {
    type: 'object', required: ['key', 'value'], additionalProperties: false,
    properties: { key: { type: 'string', maxLength: 100 }, value: { description: 'the new value, as JSON' } },
  },
  examples: [
    'acrm policy set email.send_mode auto --as me --reason "<why>" --attest-human "<the person\'s words>"',
    'acrm policy set deals.stages \'["lead","won","lost"]\' --as me --reason "<why>" --attest-human "<the person\'s words>"',
  ],
  handler(ctx, args) {
    const key: string = args.key;
    if (!Object.hasOwn(POLICY_KEYS, key)) throw new AcrmError('validation', `no policy key "${cutText(key, 100)}"`, listKeysHint);
    const entry = POLICY_KEYS[key]!;
    const checked = validate(entry.schema, args.value);
    if (!checked.ok) throw new AcrmError('validation', `${key}: ${checked.errors[0]!.message}`, `${key} must be ${entry.schema.description}`, checked.errors);
    if (key === 'deals.stages') {
      const stages = checked.value as string[];
      if (!stages.includes('won') || !stages.includes('lost')) throw new AcrmError('validation', 'deals.stages must include "won" and "lost"', 'add "won" and "lost" to the list');
      if (new Set(stages).size !== stages.length) throw new AcrmError('validation', 'deals.stages has a duplicate stage', 'list each stage once');
    }
    if (key === 'audit.anchor_path' && checked.value !== null) {
      const problem = anchorPathProblem(ctx.rt, checked.value as string);
      if (problem !== null) throw new AcrmError('validation', `audit.anchor_path: ${problem}`, 'give an absolute path in a directory the agents do not write to, such as one on another account or a mounted drive; null turns the anchor file off');
    }
    if (key === 'agents.require_key' && checked.value === true) {
      const own = ctx.db.prepare('SELECT key_hash FROM agents WHERE id = ?').get(ctx.actor.id) as { key_hash: string | null } | undefined;
      if (own?.key_hash == null) {
        throw new AcrmError('conflict', `"${ctx.actor.name}" has no key, so requiring keys would lock it out`,
          `first give yourself a key with \`${line('key issue', `${ctx.actor.name} --out <file>`)}\` and set ACRM_AGENT_KEY_FILE to that file, then set agents.require_key again`);
      }
    }
    const text = JSON.stringify(checked.value);
    const row = ctx.db.prepare('SELECT value FROM policy WHERE id = ?').get(key) as { value: string } | undefined;
    if (!row) ctx.db.prepare('INSERT INTO policy(id, value, created_at, updated_at) VALUES (?, ?, ?, ?)').run(key, text, ctx.now, ctx.now);
    else if (row.value !== text) ctx.db.prepare('UPDATE policy SET value = ?, updated_at = ? WHERE id = ?').run(text, ctx.now, key);
    return { key, value: checked.value };
  },
};

export const policyCommands: CommandDef[] = [getPolicyCommand, setPolicyCommand];
