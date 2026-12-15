import type { Migration } from '../migrations.ts';

// An agent's key is stored only as the SHA-256 of the key text; the key itself lives in a file the person chose. Null means no key:
// the agent is known by its name alone, as before. Two agents can never hold the same key.
const SCHEMA_SQL = `
ALTER TABLE agents ADD COLUMN key_hash TEXT;
CREATE UNIQUE INDEX agents_key_hash ON agents(key_hash);
`;

export const agentKeys: Migration = {
  version: 3,
  name: 'agent-keys',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
