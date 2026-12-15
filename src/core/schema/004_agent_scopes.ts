import type { Migration } from '../migrations.ts';

// An agent's scope: JSON {"allow": [rules], "deny": [rules]}, or null for none (the agent may run every command its role permits).
const SCHEMA_SQL = `
ALTER TABLE agents ADD COLUMN scope TEXT;
`;

export const agentScopes: Migration = {
  version: 4,
  name: 'agent-scopes',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
