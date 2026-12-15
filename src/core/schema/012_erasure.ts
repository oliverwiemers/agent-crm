import type { Migration } from '../migrations.ts';

// Erasing a person (`person erase`). `erasures` is an audited record of each erasure: whom (by id only), how much of the log it
// blanked (redacted_changes: before and after images of changes; redacted_fields: fields of entries), and seals: for each entry it
// blanked, that entry's hash as blanked, which `audit verify` checks the entry against from then on. `audit_redaction` lists every log field an erasure blanked, so `audit verify` knows those entries were erased, not altered;
// like the log it is append-only.
const SCHEMA_SQL = `
CREATE TABLE erasures (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  redacted_changes INTEGER NOT NULL,
  redacted_fields INTEGER NOT NULL,
  seals TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE audit_redaction (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  by_op TEXT NOT NULL,
  op_id TEXT NOT NULL,
  change_id INTEGER,
  field TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX audit_redaction_op ON audit_redaction(op_id);
CREATE INDEX audit_redaction_change ON audit_redaction(change_id);
`;

export const erasure: Migration = {
  version: 12,
  name: 'erasure',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
