import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { stmt } from '../core/stmt.ts';
import type { Schema } from '../core/validate.ts';
import { cutText } from '../core/validate.ts';
import { insertRow, updateRow } from './entities.ts';

export const TIER_NAME_PATTERN = '^[a-z0-9-]{1,40}$';

/** The tiers `setup` creates on a new database: name and days. */
export const SEED_TIERS: [string, number][] = [['key', 3], ['weekly', 7], ['monthly', 30]];

/** The tier with this name. A name no tier has is `not_found`. */
export function tierByName(db: DatabaseSync, name: string): { id: string; name: string; cadence_days: number } {
  const row = stmt(db, 'SELECT id, name, cadence_days FROM tiers WHERE name = ?').get(name) as { id: string; name: string; cadence_days: number } | undefined;
  if (!row) throw new AcrmError('not_found', `no tier named "${cutText(name, 100)}"`, 'run `acrm tier list` to see the tiers, or `acrm tier add --name <name> --cadence-days <days>` to create one');
  return { ...row };
}

const tierArgs: Schema = {
  type: 'object', additionalProperties: false, required: ['name', 'cadence_days'],
  properties: {
    name: { type: 'string', pattern: TIER_NAME_PATTERN, description: 'lower-case letters, digits and hyphens, 1 to 40 characters' },
    cadence_days: { type: 'integer', minimum: 1, maximum: 366, description: 'a person in this tier is due after this many days without a call, email or meeting' },
  },
};

const list: CommandDef = {
  name: 'tier list', kind: 'read', role: 'reader',
  summary: 'List the cadence tiers with the number of people in each, shortest cadence first',
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm tier list --as me'],
  handler(ctx) {
    const items = ctx.db.prepare(`SELECT t.id, t.name, t.cadence_days, (SELECT COUNT(*) FROM people p WHERE p.tier_id = t.id) AS people, t.created_at, t.updated_at
      FROM tiers t ORDER BY t.cadence_days, t.name`).all().map((r) => ({ ...r }));
    return { items };
  },
};

const add: CommandDef = {
  name: 'tier add', kind: 'write', role: 'writer',
  summary: 'Create a cadence tier; refused when the name exists (use `tier set` to change its days)',
  args: tierArgs,
  examples: ['acrm tier add --name vip --cadence-days 14 --as me'],
  handler(ctx, args) {
    const hit = ctx.db.prepare('SELECT id FROM tiers WHERE name = ?').get(args.name) as { id: string } | undefined;
    if (hit) {
      throw new AcrmError('conflict', `a tier named "${args.name}" already exists (${hit.id})`,
        `to change its days run \`acrm tier set --name ${args.name} --cadence-days <days>\``, { reason: 'tier_exists', id: hit.id });
    }
    return insertRow(ctx, 'tiers', { name: args.name, cadence_days: args.cadence_days });
  },
};

const set: CommandDef = {
  name: 'tier set', kind: 'write', role: 'writer',
  summary: 'Change the days of an existing cadence tier, by name; a missing name is refused',
  args: tierArgs,
  examples: ['acrm tier set --name weekly --cadence-days 10 --as me'],
  handler(ctx, args) {
    let tier;
    try { tier = tierByName(ctx.db, args.name); } catch (e) {
      if (e instanceof AcrmError && e.code === 'not_found') throw new AcrmError('not_found', e.message, `run \`acrm tier list\` to see the tiers, or \`acrm tier add --name ${args.name} --cadence-days ${args.cadence_days}\` to create it`);
      throw e;
    }
    return updateRow(ctx, 'tiers', tier.id, { cadence_days: args.cadence_days });
  },
};

export const tierCommands: CommandDef[] = [list, add, set];
