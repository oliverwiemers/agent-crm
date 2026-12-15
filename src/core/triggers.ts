import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { MIGRATIONS } from './migrations.ts';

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
function redactionWhen(db: DatabaseSync, table: 'audit_op' | 'audit_change'): string {
  const listed = (field: string, key: string): string => `EXISTS (SELECT 1 FROM audit_redaction r WHERE ${key} AND r.field = ${lit(field)})`;
  if (table === 'audit_change') {
    const fixed = columnsOf(db, table).filter((c) => c !== 'before' && c !== 'after').map((c) => `NEW.${q(c)} IS OLD.${q(c)}`).join(' AND ');
    const field = (c: string): string => `(NEW.${q(c)} IS OLD.${q(c)} OR ${listed(c, 'r.change_id = OLD.id')})`;
    return `WHEN NOT (${fixed} AND (NOT EXISTS (SELECT 1 FROM audit_op o WHERE o.id = OLD.op_id) OR (${field('before')} AND ${field('after')}))) `;
  }
  const open = ['args', 'result_summary', 'reason', 'attest_human'];
  const fixed = columnsOf(db, table).filter((c) => !open.includes(c)).map((c) => `NEW.${q(c)} IS OLD.${q(c)}`).join(' AND ');
  return `WHEN NOT (${fixed} AND ${open.map((c) => `(NEW.${q(c)} IS OLD.${q(c)} OR ${listed(c, 'r.op_id = OLD.id AND r.change_id IS NULL')})`).join(' AND ')}) `;
}

/** Drops every trigger named acrm_*. Needed before DDL that removes columns the triggers name. */
export function dropGeneratedTriggers(db: DatabaseSync): void {
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'acrm\\_%' ESCAPE '\\'").all() as { name: string }[];
  for (const t of existing) db.exec(`DROP TRIGGER ${q(t.name)}`);
}

/** The tables this version's migrations create. Read at call time: migrations.ts imports this file. */
function knownTables(): Set<string> {
  const names = new Set<string>();
  for (const m of MIGRATIONS) for (const step of m.steps) if (step.kind === 'schema') for (const hit of step.sql.matchAll(/CREATE\s+TABLE\s+"?(\w+)"?/gi)) names.add(hit[1]!);
  return names;
}

/** Audited tables acrm cannot or should not generate triggers for: not created by a migration, or without the id column every audit trigger needs. */
function foreignTables(db: DatabaseSync): string[] {
  const known = knownTables();
  return auditedTables(db).filter((t) => !known.has(t) || !columnsOf(db, t).includes('id'));
}

function generate(db: DatabaseSync, skip: string[]): Trigger[] {
  const triggers: Trigger[] = [];
  for (const table of auditedTables(db)) {
    if (skip.includes(table)) continue;
    triggers.push(...auditTriggerSql(table, columnsOf(db, table)));
  }
  for (const [table, wanted] of Object.entries(SEARCHABLE)) {
    const columns = columnsOf(db, table);
    if (columns.length === 0) continue;
    triggers.push(...searchTriggerSql(table, wanted.filter((c) => columns.includes(c))));
  }
  const redactable = columnsOf(db, 'audit_redaction').length > 0;
  triggers.push(...appendOnlySql(db, 'audit_op', redactable ? redactionWhen(db, 'audit_op') : ''), ...appendOnlySql(db, 'audit_change', redactable ? redactionWhen(db, 'audit_change') : ''));
  if (redactable) triggers.push(...appendOnlySql(db, 'audit_redaction'));
  return triggers;
}

/**
 * Every trigger this version generates for the live schema: audit and search triggers and the append-only guards.
 * `regenerateTriggers` runs exactly this list, and `triggerProblems` compares the database with it.
 */
export function expectedTriggers(db: DatabaseSync): { name: string; sql: string }[] {
  for (const table of auditedTables(db)) {
    if (!columnsOf(db, table).includes('id')) throw new AcrmError('internal', `audited table ${table} has no id column`, 'every audited table needs a TEXT primary key named id; fix the migration that creates it');
  }
  return generate(db, []);
}

/**
 * Compares every trigger in the database with the triggers acrm generates. Returns sorted lines `missing: <name>`, `rewritten: <name>`
 * (same name, different text), `extra: <name>` (a trigger acrm does not generate, whoever made it) and `unexpected table: <name>`
 * (a table no migration of this version creates, or one without an id column); [] when they are the same. Never throws for the shape of the database.
 */
export function triggerProblems(db: DatabaseSync): string[] {
  const stored = new Map((db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[]).map((r) => [r.name, r.sql]));
  const foreign = foreignTables(db);
  const problems = foreign.map((t) => `unexpected table: ${t}`);
  const wanted = new Set<string>();
  for (const t of generate(db, foreign)) {
    wanted.add(t.name);
    const have = stored.get(t.name);
    if (have === undefined) problems.push(`missing: ${t.name}`);
    else if (have !== t.sql) problems.push(`rewritten: ${t.name}`);
  }
  for (const name of stored.keys()) if (!wanted.has(name)) problems.push(`extra: ${name}`);
  return problems.sort();
}

/**
 * Drops every trigger named acrm_* and recreates them from the live schema:
 * audit triggers, search triggers, and the append-only guards on the two audit tables.
 * search_index has the same columns with and without FTS5, so the trigger SQL is the same in both modes.
 */
export function regenerateTriggers(db: DatabaseSync): void {
  dropGeneratedTriggers(db);
  for (const t of expectedTriggers(db)) db.exec(t.sql);
}
