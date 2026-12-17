import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { KNOWN_TABLES } from './schema-meta.ts';
import { clearStmtCache, stmt } from './stmt.ts';

export const UNAUDITED_TABLES: readonly string[] = ['audit_op', 'audit_change', 'audit_redaction', 'access_log', 'search_index', 'idempotency', 'meta'];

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

const UNAUDITED_SET: ReadonlySet<string> = new Set(UNAUDITED_TABLES);

function columnsOf(db: DatabaseSync, table: string, colCache?: Map<string, string[]>): string[] {
  const hit = colCache?.get(table);
  if (hit !== undefined) return hit;
  const cols = (db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[]).map((c) => c.name);
  colCache?.set(table, cols);
  return cols;
}

/** Ordinary tables that the audit triggers cover: everything except the unaudited list and FTS shadow tables. */
export function auditedTables(db: DatabaseSync): string[] {
  const rows = stmt(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as { name: string }[];
  const out: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const n = rows[i]!.name;
    if (!UNAUDITED_SET.has(n) && !n.startsWith('search_index_')) out.push(n);
  }
  return out;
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

interface Trigger { name: string; sql: string }

function auditTriggerSql(table: string, columns: string[]): Trigger[] {
  const image = (row: 'NEW' | 'OLD'): string => `json_object(${columns.map((c) => `${lit(c)}, ${row}.${q(c)}`).join(', ')})`;
  const insert = (kind: string, rowRef: 'NEW' | 'OLD', before: string, after: string): string =>
    `INSERT INTO audit_change(op_id, tbl, row_id, kind, "before", "after") VALUES (acrm_op(), ${lit(table)}, ${rowRef}.${q('id')}, ${lit(kind)}, ${before}, ${after});`;
  const make = (suffix: string, event: string, body: string): Trigger => {
    const name = `acrm_audit_${table}_${suffix}`;
    return { name, sql: `CREATE TRIGGER ${q(name)} AFTER ${event} ON ${q(table)} BEGIN ${body} END` };
  };
  return [
    make('ins', 'INSERT', insert('insert', 'NEW', 'NULL', image('NEW'))),
    make('upd', 'UPDATE', insert('update', 'NEW', image('OLD'), image('NEW'))),
    make('del', 'DELETE', insert('delete', 'OLD', image('OLD'), 'NULL')),
  ];
}

function searchTriggerSql(table: string, searchColumns: string[]): Trigger[] {
  const text = (row: 'NEW' | 'OLD'): string => searchColumns.map((c) => `coalesce(${row}.${q(c)}, '')`).join(` || ' ' || `);
  const remove = `DELETE FROM search_index WHERE entity_type = ${lit(table)} AND entity_id = OLD.${q('id')};`;
  const add = `INSERT INTO search_index(entity_type, entity_id, text) VALUES (${lit(table)}, NEW.${q('id')}, ${text('NEW')});`;
  const make = (suffix: string, event: string, body: string): Trigger => {
    const name = `acrm_search_${table}_${suffix}`;
    return { name, sql: `CREATE TRIGGER ${q(name)} AFTER ${event} ON ${q(table)} BEGIN ${body} END` };
  };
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
function appendOnlySql(db: DatabaseSync, table: string, updateWhen = ''): Trigger[] {
  const abort = "BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END";
  const taken = uniqueKeys(db, table).map((cols) => `(${cols.map((c) => `${q(c)} = NEW.${q(c)}`).join(' AND ')})`).join(' OR ');
  const make = (suffix: string, event: string, when: string): Trigger => {
    const name = `acrm_${table}_${suffix}`;
    return { name, sql: `CREATE TRIGGER ${q(name)} BEFORE ${event} ON ${q(table)} ${when}${abort}` };
  };
  return [make('upd', 'UPDATE', updateWhen), make('del', 'DELETE', ''), make('ins', 'INSERT', `WHEN EXISTS (SELECT 1 FROM ${q(table)} WHERE ${taken}) `)];
}

/**
 * Once audit_redaction exists (migration 012), the UPDATE guards of the log let exactly one kind of update through: an erasure blanking a field
 * it has first listed in audit_redaction (a change's before or after image; an op's args, result_summary, reason or attest_human), every other
 * column unchanged. The changes of an op not yet sealed (no audit_op row) can also be rewritten, which is how an erasure keeps the person's data
 * out of its own entry. Anything else aborts as before.
 */
function redactionWhen(db: DatabaseSync, table: 'audit_op' | 'audit_change', colCache?: Map<string, string[]>): string {
  const listed = (field: string, key: string): string => `EXISTS (SELECT 1 FROM audit_redaction r WHERE ${key} AND r.field = ${lit(field)})`;
  if (table === 'audit_change') {
    const fixed = columnsOf(db, table, colCache).filter((c) => c !== 'before' && c !== 'after').map((c) => `NEW.${q(c)} IS OLD.${q(c)}`).join(' AND ');
    const field = (c: string): string => `(NEW.${q(c)} IS OLD.${q(c)} OR ${listed(c, 'r.change_id = OLD.id')})`;
    return `WHEN NOT (${fixed} AND (NOT EXISTS (SELECT 1 FROM audit_op o WHERE o.id = OLD.op_id) OR (${field('before')} AND ${field('after')}))) `;
  }
  const open = ['args', 'result_summary', 'reason', 'attest_human'];
  const fixed = columnsOf(db, table, colCache).filter((c) => !open.includes(c)).map((c) => `NEW.${q(c)} IS OLD.${q(c)}`).join(' AND ');
  return `WHEN NOT (${fixed} AND ${open.map((c) => `(NEW.${q(c)} IS OLD.${q(c)} OR ${listed(c, 'r.op_id = OLD.id AND r.change_id IS NULL')})`).join(' AND ')}) `;
}

/** Drops every trigger named acrm_*. Needed before DDL that removes columns the triggers name. */
export function dropGeneratedTriggers(db: DatabaseSync): void {
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'acrm\\_%' ESCAPE '\\'").all() as { name: string }[];
  if (existing.length === 0) return;
  db.exec(existing.map((t) => `DROP TRIGGER ${q(t.name)}`).join(';\n'));
  clearStmtCache(db);
}

/** Audited tables acrm cannot or should not generate triggers for: not created by a migration, or without the id column every audit trigger needs. */
function foreignTables(db: DatabaseSync, audited: string[], colCache: Map<string, string[]>): string[] {
  return audited.filter((t) => !KNOWN_TABLES.has(t) || !columnsOf(db, t, colCache).includes('id'));
}

function generate(db: DatabaseSync, audited: string[], skip: ReadonlySet<string>, colCache: Map<string, string[]>): Trigger[] {
  const triggers: Trigger[] = [];
  for (const table of audited) {
    if (skip.has(table)) continue;
    triggers.push(...auditTriggerSql(table, columnsOf(db, table, colCache)));
  }
  for (const [table, wanted] of Object.entries(SEARCHABLE)) {
    const columns = columnsOf(db, table, colCache);
    if (columns.length === 0) continue;
    triggers.push(...searchTriggerSql(table, wanted.filter((c) => columns.includes(c))));
  }
  const redactable = columnsOf(db, 'audit_redaction', colCache).length > 0;
  triggers.push(...appendOnlySql(db, 'audit_op', redactable ? redactionWhen(db, 'audit_op', colCache) : ''), ...appendOnlySql(db, 'audit_change', redactable ? redactionWhen(db, 'audit_change', colCache) : ''));
  if (redactable) triggers.push(...appendOnlySql(db, 'audit_redaction'));
  return triggers;
}

/**
 * Every trigger this version generates for the live schema: audit and search triggers and the append-only guards.
 * `regenerateTriggers` runs exactly this list, and `triggerProblems` compares the database with it.
 */
export function expectedTriggers(db: DatabaseSync): { name: string; sql: string }[] {
  const audited = auditedTables(db);
  const colCache = new Map<string, string[]>();
  for (const table of audited) {
    if (!columnsOf(db, table, colCache).includes('id')) throw new AcrmError('internal', `audited table ${table} has no id column`, 'every audited table needs a TEXT primary key named id; fix the migration that creates it');
  }
  return generate(db, audited, new Set(), colCache);
}

const VERIFIED_SNAPSHOTS = new Set<string>();
const MAX_VERIFIED_SNAPSHOTS = 16;
const VERIFIED_CONN = new WeakMap<DatabaseSync, { schemaVersion: number; dataVersion: number }>();

interface MasterRow { type: string; name: string; sql: string | null }

/** Length-prefixed, collision-free fingerprint of every table, index and trigger in sqlite_master. */
function masterSnapshot(rows: MasterRow[]): string {
  let out = '';
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    out += `${r.type.length}:${r.type}${r.name.length}:${r.name}${r.sql === null ? 'N' : `${r.sql.length}:${r.sql}`}`;
  }
  return out;
}

/**
 * Compares every trigger in the database with the triggers acrm generates. Returns sorted lines `missing: <name>`, `rewritten: <name>`
 * (same name, different text), `extra: <name>` (a trigger acrm does not generate, whoever made it) and `unexpected table: <name>`
 * (a table no migration of this version creates, or one without an id column); [] when they are the same. Never throws for the shape of the database.
 */
export function triggerProblems(db: DatabaseSync): string[] {
  const sv = (stmt(db, 'PRAGMA schema_version').get() as { schema_version: number }).schema_version;
  const dv = (stmt(db, 'PRAGMA data_version').get() as { data_version: number }).data_version;
  const connHit = VERIFIED_CONN.get(db);
  if (connHit !== undefined && connHit.schemaVersion === sv && connHit.dataVersion === dv) return [];

  const master = stmt(db, "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') ORDER BY type, name").all() as unknown as MasterRow[];
  const snap = masterSnapshot(master);
  if (VERIFIED_SNAPSHOTS.has(snap)) {
    VERIFIED_CONN.set(db, { schemaVersion: sv, dataVersion: dv });
    return [];
  }

  const stored = new Map<string, string | null>();
  const audited: string[] = [];
  for (let i = 0; i < master.length; i++) {
    const r = master[i]!;
    if (r.type === 'trigger') {
      stored.set(r.name, r.sql);
    } else if (r.type === 'table' && !r.name.startsWith('sqlite_') && (r.sql === null || !/^CREATE VIRTUAL/i.test(r.sql)) && !UNAUDITED_SET.has(r.name) && !r.name.startsWith('search_index_')) {
      audited.push(r.name);
    }
  }
  const colCache = new Map<string, string[]>();
  const foreign = foreignTables(db, audited, colCache);
  const problems = foreign.map((t) => `unexpected table: ${t}`);
  const wanted = new Set<string>();
  for (const t of generate(db, audited, new Set(foreign), colCache)) {
    wanted.add(t.name);
    const have = stored.get(t.name);
    if (have === undefined) problems.push(`missing: ${t.name}`);
    else if (have !== t.sql) problems.push(`rewritten: ${t.name}`);
  }
  for (const name of stored.keys()) if (!wanted.has(name)) problems.push(`extra: ${name}`);
  if (problems.length === 0) {
    if (VERIFIED_SNAPSHOTS.size >= MAX_VERIFIED_SNAPSHOTS) VERIFIED_SNAPSHOTS.clear();
    VERIFIED_SNAPSHOTS.add(snap);
    VERIFIED_CONN.set(db, { schemaVersion: sv, dataVersion: dv });
    return [];
  }
  VERIFIED_CONN.delete(db);
  return problems.sort();
}

/**
 * Drops every trigger named acrm_* and recreates them from the live schema:
 * audit triggers, search triggers, and the append-only guards on the two audit tables.
 * search_index has the same columns with and without FTS5, so the trigger SQL is the same in both modes.
 */
export function regenerateTriggers(db: DatabaseSync): void {
  dropGeneratedTriggers(db);
  const list = expectedTriggers(db);
  if (list.length > 0) db.exec(list.map((t) => t.sql).join(';\n'));
  clearStmtCache(db);
}
