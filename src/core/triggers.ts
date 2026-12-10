import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';

export const UNAUDITED_TABLES: readonly string[] = ['audit_op', 'audit_change', 'access_log', 'search_index', 'idempotency', 'meta'];

export const SEARCHABLE: Record<string, string[]> = {
  people: ['name', 'email', 'title', 'phone'],
  companies: ['name', 'domain'],
  deals: ['title'],
  activities: ['body'],
  tasks: ['title', 'body'],
  emails: ['subject', 'body_text'],
};

/** An SQL identifier, double-quoted. The one definition: the triggers, replay, revert and the entity commands all use it. */
export const q = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const lit = (text: string): string => `'${text.replace(/'/g, "''")}'`;

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[]).map((c) => c.name);
}

/** Ordinary tables that the audit triggers cover: everything except the unaudited list and FTS shadow tables. */
export function auditedTables(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as { name: string }[];
  return rows.map((r) => r.name).filter((n) => !UNAUDITED_TABLES.includes(n) && !n.startsWith('search_index_'));
}

/** Creates search_index (FTS5 when wanted and available, else a plain table). Returns true when FTS5 was used. */
export function createSearchIndex(db: DatabaseSync, wantFts: boolean): boolean {
  if (wantFts) {
    try {
      db.exec('CREATE VIRTUAL TABLE search_index USING fts5(entity_type UNINDEXED, entity_id UNINDEXED, text)');
      return true;
    } catch {
      // FTS5 not compiled in: fall through to the plain table
    }
  }
  db.exec('CREATE TABLE search_index (entity_type TEXT, entity_id TEXT, text TEXT)');
  db.exec('CREATE INDEX search_index_entity ON search_index(entity_type, entity_id)');
  return false;
}

function auditTriggerSql(table: string, columns: string[]): string[] {
  const image = (row: 'NEW' | 'OLD'): string => `json_object(${columns.map((c) => `${lit(c)}, ${row}.${q(c)}`).join(', ')})`;
  const insert = (kind: string, rowRef: 'NEW' | 'OLD', before: string, after: string): string =>
    `INSERT INTO audit_change(op_id, tbl, row_id, kind, "before", "after") VALUES (acrm_op(), ${lit(table)}, ${rowRef}.${q('id')}, ${lit(kind)}, ${before}, ${after});`;
  const make = (suffix: string, event: string, body: string): string =>
    `CREATE TRIGGER ${q(`acrm_audit_${table}_${suffix}`)} AFTER ${event} ON ${q(table)} BEGIN ${body} END`;
  return [
    make('ins', 'INSERT', insert('insert', 'NEW', 'NULL', image('NEW'))),
    make('upd', 'UPDATE', insert('update', 'NEW', image('OLD'), image('NEW'))),
    make('del', 'DELETE', insert('delete', 'OLD', image('OLD'), 'NULL')),
  ];
}

function searchTriggerSql(table: string, searchColumns: string[]): string[] {
  const text = (row: 'NEW' | 'OLD'): string => searchColumns.map((c) => `coalesce(${row}.${q(c)}, '')`).join(` || ' ' || `);
  const remove = `DELETE FROM search_index WHERE entity_type = ${lit(table)} AND entity_id = OLD.${q('id')};`;
  const add = `INSERT INTO search_index(entity_type, entity_id, text) VALUES (${lit(table)}, NEW.${q('id')}, ${text('NEW')});`;
  const make = (suffix: string, event: string, body: string): string =>
    `CREATE TRIGGER ${q(`acrm_search_${table}_${suffix}`)} AFTER ${event} ON ${q(table)} BEGIN ${body} END`;
  return [make('ins', 'INSERT', add), make('upd', 'UPDATE', remove + ' ' + add), make('del', 'DELETE', remove)];
}

/** Every set of columns whose values must be unique in `table`: the primary key and each unique index, read from the live schema. */
function uniqueKeys(db: DatabaseSync, table: string): string[][] {
  const pk = (db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string; pk: number }[]).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  const keys = pk.length > 0 ? [pk] : [];
  for (const index of db.prepare(`PRAGMA index_list(${q(table)})`).all() as { name: string; unique: number }[]) {
    if (index.unique !== 1) continue;
    const columns = (db.prepare(`PRAGMA index_info(${q(index.name)})`).all() as { seqno: number; name: string | null }[]).sort((a, b) => a.seqno - b.seqno).map((c) => c.name);
    if (columns.every((c): c is string => c !== null) && !keys.some((k) => k.join('\u0000') === columns.join('\u0000'))) keys.push(columns);
  }
  return keys;
}

/**
 * UPDATE and DELETE abort. So does an INSERT whose key is already taken: `INSERT OR REPLACE`, `REPLACE` and an upsert would otherwise delete or
 * rewrite the old row, and a REPLACE's delete fires no trigger on a connection with recursive_triggers off.
 */
function appendOnlySql(db: DatabaseSync, table: string): string[] {
  const abort = "BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END";
  const taken = uniqueKeys(db, table).map((cols) => `(${cols.map((c) => `${q(c)} = NEW.${q(c)}`).join(' AND ')})`).join(' OR ');
  return [
    ...['UPDATE', 'DELETE'].map((event) => `CREATE TRIGGER ${q(`acrm_${table}_${event === 'UPDATE' ? 'upd' : 'del'}`)} BEFORE ${event} ON ${q(table)} ${abort}`),
    `CREATE TRIGGER ${q(`acrm_${table}_ins`)} BEFORE INSERT ON ${q(table)} WHEN EXISTS (SELECT 1 FROM ${q(table)} WHERE ${taken}) ${abort}`,
  ];
}

/** Drops every trigger named acrm_*. Needed before DDL that removes columns the triggers name. */
export function dropGeneratedTriggers(db: DatabaseSync): void {
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'acrm\\_%' ESCAPE '\\'").all() as { name: string }[];
  for (const t of existing) db.exec(`DROP TRIGGER ${q(t.name)}`);
}

/**
 * Drops every trigger named acrm_* and recreates them from the live schema:
 * audit triggers, search triggers, and the append-only guards on the two audit tables.
 * search_index has the same columns with and without FTS5, so the trigger SQL is the same in both modes.
 */
export function regenerateTriggers(db: DatabaseSync): void {
  dropGeneratedTriggers(db);
  const statements: string[] = [];
  for (const table of auditedTables(db)) {
    const columns = columnsOf(db, table);
    if (!columns.includes('id')) throw new AcrmError('internal', `audited table ${table} has no id column`, 'every audited table needs a TEXT primary key named id');
    statements.push(...auditTriggerSql(table, columns));
  }
  for (const [table, wanted] of Object.entries(SEARCHABLE)) {
    const columns = columnsOf(db, table);
    if (columns.length === 0) continue;
    statements.push(...searchTriggerSql(table, wanted.filter((c) => columns.includes(c))));
  }
  statements.push(...appendOnlySql(db, 'audit_op'), ...appendOnlySql(db, 'audit_change'));
  for (const sql of statements) db.exec(sql);
}
