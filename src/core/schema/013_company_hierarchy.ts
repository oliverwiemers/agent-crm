import type { Migration } from '../migrations.ts';

// A company may sit under a parent company (a subsidiary, branch or department). The commands refuse a loop; `company tree` rolls up over it.
const SCHEMA_SQL = `
ALTER TABLE companies ADD COLUMN parent_id TEXT REFERENCES companies(id) ON DELETE RESTRICT;
CREATE INDEX companies_parent ON companies(parent_id);
`;

export const companyHierarchy: Migration = {
  version: 13,
  name: 'company_hierarchy',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
