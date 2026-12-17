import type { DatabaseSync } from 'node:sqlite';
import { stmt } from './stmt.ts';

/** Latest built-in schema version (must match max version in MIGRATIONS). */
export const LATEST_SCHEMA_VERSION = 17;

/** Every table created by built-in migrations 001..017 (must match MIGRATIONS). */
export const KNOWN_TABLES: ReadonlySet<string> = new Set([
  'access_log', 'activities', 'agents', 'audit_change', 'audit_op', 'audit_redaction',
  'automations', 'companies', 'custom_fields', 'deals', 'email_accounts', 'email_templates',
  'emails', 'erasures', 'idempotency', 'line_items', 'meta', 'people', 'pipelines', 'policy',
  'products', 'relations', 'stakeholders', 'suppressions', 'tasks', 'tiers', 'views',
]);

export function ftsMode(raw: DatabaseSync): boolean {
  const row = stmt(raw, "SELECT value FROM meta WHERE key = 'fts'").get() as { value: string } | undefined;
  return row?.value === '1';
}
