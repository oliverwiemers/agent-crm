import type { Migration } from '../migrations.ts';

// Automations: when a deal enters a stage, a deal is added or a person is added, add a task and/or a tag, inside the same operation.
const SCHEMA_SQL = `
CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 63 AND name NOT GLOB '*[^a-z0-9_-]*'),
  event TEXT NOT NULL CHECK (event IN ('deal_stage', 'deal_added', 'person_added')),
  stage TEXT,
  pipeline TEXT,
  task_title TEXT,
  task_due_days INTEGER,
  task_agent TEXT,
  add_tag TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const automations: Migration = {
  version: 17,
  name: 'automations',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
