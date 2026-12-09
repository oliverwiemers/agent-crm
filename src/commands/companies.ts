import type { CommandDef } from '../core/registry.ts';
import { crudCommands, upsertCommand } from './entities.ts';
import type { EntitySpec } from './entities.ts';

export const companySpec: EntitySpec = {
  name: 'company', table: 'companies', idPrefix: 'com', searchField: 'name',
  addExample: '--name "Analytical Engines Ltd" --domain engines.example',
  fields: [
    { name: 'name', type: 'string', required: true },
    { name: 'domain', type: 'string', lower: true, unique: true, filter: true, maxLength: 253, pattern: '^[^\\s/@]+$', description: 'a bare domain such as example.com, stored lowercase' },
    { name: 'tags', type: 'tags' },
    { name: 'custom', type: 'custom' },
  ],
};

export const companyCommands: CommandDef[] = [...crudCommands(companySpec), upsertCommand(companySpec, 'domain')];
