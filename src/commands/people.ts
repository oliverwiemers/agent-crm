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
    { name: 'do_not_email', type: 'boolean', filter: true },
  ],
};

export const personCommands: CommandDef[] = [...crudCommands(personSpec), upsertCommand(personSpec, 'email')];
