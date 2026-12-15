import type { Migration } from '../migrations.ts';

// People on a deal with their role (stakeholders), and links between two people (relations: person_id <kind> other_person_id).
// One person is on a deal once, and a relation is not repeated; the commands check both, so a merge can move links and then drop repeats.
const SCHEMA_SQL = `
CREATE TABLE stakeholders (
  id TEXT PRIMARY KEY,
  deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE RESTRICT,
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  role TEXT NOT NULL DEFAULT 'other',
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX stakeholders_deal ON stakeholders(deal_id);
CREATE INDEX stakeholders_person ON stakeholders(person_id);
CREATE TABLE relations (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL,
  other_person_id TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX relations_person ON relations(person_id);
CREATE INDEX relations_other ON relations(other_person_id);
`;

export const stakeholders: Migration = {
  version: 11,
  name: 'stakeholders',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
