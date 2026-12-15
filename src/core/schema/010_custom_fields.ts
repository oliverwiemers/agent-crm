import type { Migration } from '../migrations.ts';

// Declared custom fields: one key of people, companies or deals with its type (text, number, date, choice, boolean). `choices` is a JSON
// array for a choice field and null otherwise. Values stay in each record's `custom`; a declaration only checks what is written.
const SCHEMA_SQL = `
CREATE TABLE custom_fields (
  id TEXT PRIMARY KEY,
  entity TEXT NOT NULL,
  key TEXT NOT NULL,
  type TEXT NOT NULL,
  choices TEXT,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (entity, key)
);
`;

export const customFields: Migration = {
  version: 10,
  name: 'custom-fields',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
