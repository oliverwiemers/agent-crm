import type { Migration } from '../migrations.ts';

// Named email templates. Their text may hold {{placeholders}} that `email draft --template` fills from the person, company and deal.
const SCHEMA_SQL = `
CREATE TABLE email_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const emailTemplates: Migration = {
  version: 8,
  name: 'email-templates',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
