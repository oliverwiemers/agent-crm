import type { Migration } from '../migrations.ts';

// Emails the person received. `direction` is 'out' for every email written here and 'in' for one logged with `email received`; `from_addr`,
// `in_reply_to` and `received_at` belong to received emails. `external` marks an email whose text came from outside, as on the other records.
// message_id_header is indexed: a received email is found by it, so the same one is never logged twice, and a reply finds what it answers.
const SCHEMA_SQL = `
ALTER TABLE emails ADD COLUMN direction TEXT NOT NULL DEFAULT 'out';
ALTER TABLE emails ADD COLUMN from_addr TEXT;
ALTER TABLE emails ADD COLUMN in_reply_to TEXT;
ALTER TABLE emails ADD COLUMN received_at TEXT;
ALTER TABLE emails ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
CREATE INDEX emails_message_id ON emails(message_id_header);
`;

export const inboundEmail: Migration = {
  version: 9,
  name: 'inbound-email',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
