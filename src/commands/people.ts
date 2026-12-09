import type { CommandDef } from '../core/registry.ts';
import { crudCommands, upsertCommand } from './entities.ts';
import type { EntitySpec } from './entities.ts';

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
    { name: 'do_not_email', type: 'boolean', filter: true, description: 'true also puts the email address on the suppression list; clearing it later does not lift that (only `suppression remove` does, which also clears this flag)' },
  ],
  /** An email block is lifted only with the person's approval: a do_not_email person's address goes on the suppression list, where only `suppression remove` can take it off. */
  afterWrite(ctx, row, existing) {
    if (row.do_not_email !== true || typeof row.email !== 'string') return;
    // Only a write that newly sets the flag, or changes the address of a flagged person, is a new decision; an approved lift is not undone by an unrelated edit.
    if (existing !== undefined && existing.do_not_email === 1 && existing.email === row.email) return;
    if (ctx.db.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(row.email)) return;
    ctx.db.prepare('INSERT INTO suppressions(id, reason, created_at, updated_at) VALUES (?, ?, ?, ?)').run(row.email, `do_not_email:${String(row.id)}`, ctx.now, ctx.now);
  },
};

export const personCommands: CommandDef[] = [...crudCommands(personSpec), upsertCommand(personSpec, 'email')];
