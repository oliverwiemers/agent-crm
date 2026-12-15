import type { Migration } from '../migrations.ts';

// An agent's own limits: JSON {"changes_per_hour": n | null, "deletes_per_hour": n | null}, either key optional, or null for none
// (the policy agents.changes_per_hour and agents.deletes_per_hour apply). The index serves the count of an agent's recent operations.
const SCHEMA_SQL = `
ALTER TABLE agents ADD COLUMN limits TEXT;
CREATE INDEX audit_op_agent_ts ON audit_op(agent_id, ts);
`;

export const agentLimits: Migration = {
  version: 5,
  name: 'agent-limits',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
