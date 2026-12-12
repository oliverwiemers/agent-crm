import type { Migration } from '../migrations.ts';

// Tiers say how often a person should hear from us. A person holds at most one tier; a tier cannot be deleted while a person holds it.
const SCHEMA_SQL = `
CREATE TABLE tiers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 40 AND name NOT GLOB '*[^a-z0-9-]*'),
  cadence_days INTEGER NOT NULL CHECK (typeof(cadence_days) = 'integer' AND cadence_days BETWEEN 1 AND 366),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE people ADD COLUMN tier_id TEXT REFERENCES tiers(id) ON DELETE RESTRICT;
CREATE INDEX people_tier ON people(tier_id);
`;

export const cadence: Migration = {
  version: 2,
  name: 'cadence',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
