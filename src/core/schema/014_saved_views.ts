import type { Migration } from '../migrations.ts';

// Saved views (`view save|get|list|run|delete`): a name for a read command and its arguments, run again by name.
const SCHEMA_SQL = `
CREATE TABLE views (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 63 AND name NOT GLOB '*[^a-z0-9-]*'),
  command TEXT NOT NULL,
  filter TEXT NOT NULL DEFAULT '{}',
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const savedViews: Migration = {
  version: 14,
  name: 'saved_views',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
