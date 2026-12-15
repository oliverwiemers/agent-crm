import type { DatabaseSync } from 'node:sqlite';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { crudCommands, EXTERNAL_FIELD, upsertCommand } from './entities.ts';
import type { EntitySpec } from './entities.ts';
import { TIER_NAME_PATTERN, tierByName } from './tiers.ts';
import { runAutomations } from './automations.ts';

/** A person row as an agent sees it: `tier` (the tier's name, or null) in place of `tier_id`. */
export function presentPerson(db: DatabaseSync, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key !== 'tier_id') { out[key] = value; continue; }
    const tier = typeof value === 'string' ? db.prepare('SELECT name FROM tiers WHERE id = ?').get(value) as { name: string } | undefined : undefined;
    out.tier = tier?.name ?? null;
  }
  return out;
}

export const personSpec: EntitySpec = {
  name: 'person', table: 'people', idPrefix: 'per', searchField: 'name',
  addExample: '--name "Ada Lovelace" --email ada@example.com',
  fields: [
    { name: 'name', type: 'string', required: true },
    { name: 'email', type: 'string', format: 'email', lower: true, unique: true, filter: true, maxLength: 320 },
    { name: 'phone', type: 'string', maxLength: 50 },
    { name: 'title', type: 'string' },
    { name: 'company_id', type: 'string', ref: 'companies', filter: true, maxLength: 100 },
    { name: 'tags', type: 'tags' },
    { name: 'custom', type: 'custom' },
    EXTERNAL_FIELD,
    { name: 'tier', type: 'string', maxLength: 40, pattern: TIER_NAME_PATTERN, nullable: true, filter: true, byName: { column: 'tier_id', find: tierByName }, description: 'the name of a cadence tier (see `tier list`): lower-case letters, digits and hyphens, 1 to 40 characters; null clears it' },
    { name: 'do_not_email', type: 'boolean', filter: true, description: 'true also puts the email address on the suppression list; clearing it later does not lift that (only `suppression remove` does, which also clears this flag)' },
  ],
  show: presentPerson,
  /** An email block is lifted only with the person's approval: a do_not_email person's address goes on the suppression list, where only `suppression remove` can take it off. */
  afterWrite(ctx, row, existing) {
    suppressIfBlocked(ctx, row, existing);
    // A new person sets off the person_added automations, in the same operation.
    if (existing === undefined) runAutomations(ctx, 'person_added', 'people', row);
  },
};

function suppressIfBlocked(ctx: HandlerCtx, row: Record<string, unknown>, existing: Record<string, unknown> | undefined): void {
  if (row.do_not_email !== true || typeof row.email !== 'string') return;
  // Only a write that newly sets the flag, or changes the address of a flagged person, is a new decision; an approved lift is not undone by an unrelated edit.
  if (existing !== undefined && existing.do_not_email === 1 && existing.email === row.email) return;
  if (ctx.db.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(row.email)) return;
  ctx.db.prepare('INSERT INTO suppressions(id, reason, created_at, updated_at) VALUES (?, ?, ?, ?)').run(row.email, `do_not_email:${String(row.id)}`, ctx.now, ctx.now);
}

export const personCommands: CommandDef[] = [...crudCommands(personSpec), upsertCommand(personSpec, 'email')];
