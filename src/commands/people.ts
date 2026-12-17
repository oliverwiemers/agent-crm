import type { DatabaseSync } from 'node:sqlite';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { stmt } from '../core/stmt.ts';
import { crudCommands, EXTERNAL_FIELD, upsertCommand } from './entities.ts';
import type { EntitySpec } from './entities.ts';
import { TIER_NAME_PATTERN, tierByName } from './tiers.ts';
import { runAutomations } from './automations.ts';

/** A person row as an agent sees it: `tier` (the tier's name, or null) in place of `tier_id`. */
export function presentPerson(db: DatabaseSync, row: Record<string, unknown>, tierNames?: Map<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in row) {
    const value = row[key];
    if (key !== 'tier_id') { out[key] = value; continue; }
    if (typeof value !== 'string') { out.tier = null; continue; }
    if (tierNames !== undefined) { out.tier = tierNames.get(value) ?? null; continue; }
    const tier = stmt(db, 'SELECT name FROM tiers WHERE id = ?').get(value) as { name: string } | undefined;
    out.tier = tier?.name ?? null;
  }
  return out;
}

/** Batch version of `presentPerson` that loads tier names once for the whole page. */
export function presentPeople(db: DatabaseSync, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (rows.length === 0) return [];
  let hasTier = false;
  for (let i = 0; i < rows.length; i++) {
    if (typeof rows[i]!.tier_id === 'string') { hasTier = true; break; }
  }
  const tierNames = new Map<string, string>();
  if (hasTier) {
    for (const t of stmt(db, 'SELECT id, name FROM tiers').all() as { id: string; name: string }[]) tierNames.set(t.id, t.name);
  }
  const out = new Array<Record<string, unknown>>(rows.length);
  for (let i = 0; i < rows.length; i++) out[i] = presentPerson(db, rows[i]!, tierNames);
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
  showMany: presentPeople,
  /** An email block is lifted only with the person's approval: a do_not_email person's address goes on the suppression list, where only `suppression remove` can take it off. */
  afterWrite(ctx, row, existing) {
    suppressIfBlocked(ctx, row, existing);
    // A new person sets off the person_added automations, in the same operation.
    return existing === undefined ? runAutomations(ctx, 'person_added', 'people', row) : false;
  },
};

function suppressIfBlocked(ctx: HandlerCtx, row: Record<string, unknown>, existing: Record<string, unknown> | undefined): void {
  if (row.do_not_email !== true || typeof row.email !== 'string') return;
  // Only a write that newly sets the flag, or changes the address of a flagged person, is a new decision; an approved lift is not undone by an unrelated edit.
  if (existing !== undefined && existing.do_not_email === 1 && existing.email === row.email) return;
  if (stmt(ctx.db, 'SELECT 1 FROM suppressions WHERE id = ?').get(row.email)) return;
  stmt(ctx.db, 'INSERT INTO suppressions(id, reason, created_at, updated_at) VALUES (?, ?, ?, ?)').run(row.email, `do_not_email:${String(row.id)}`, ctx.now, ctx.now);
}

export const personCommands: CommandDef[] = [...crudCommands(personSpec), upsertCommand(personSpec, 'email')];
