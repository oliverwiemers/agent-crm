import type { Migration } from '../migrations.ts';

// Pipelines beyond the default one (the deals.stages and deals.win_probability policies): each has its own stages, with won and lost,
// and its own win probabilities. A deal with no pipeline_id is on the default pipeline, as every deal was before this migration.
const SCHEMA_SQL = `
CREATE TABLE pipelines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 40 AND name NOT GLOB '*[^a-z0-9-]*' AND name <> 'default'),
  stages TEXT NOT NULL,
  win_probability TEXT NOT NULL DEFAULT '{}',
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE deals ADD COLUMN pipeline_id TEXT REFERENCES pipelines(id) ON DELETE RESTRICT;
CREATE INDEX deals_pipeline ON deals(pipeline_id);
`;

export const pipelines: Migration = {
  version: 15,
  name: 'pipelines',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
