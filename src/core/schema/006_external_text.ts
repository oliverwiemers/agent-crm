import type { Migration } from '../migrations.ts';

// `external` marks a record whose text may come from outside (an email, a form, a web page): 1, or 0 for none. `agents.external_text` marks an
// agent that reads such text; every record it adds or changes is marked external.
const SCHEMA_SQL = `
ALTER TABLE people ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
ALTER TABLE companies ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deals ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
ALTER TABLE activities ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN external_text INTEGER NOT NULL DEFAULT 0;
`;

export const externalText: Migration = {
  version: 6,
  name: 'external-text',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
