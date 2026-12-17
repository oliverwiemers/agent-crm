import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { canonicalJson, sha256Hex } from './json.ts';
import { MIGRATIONS } from './migrations.ts';
import type { Migration } from './migrations.ts';
import { clearStmtCache, stmt } from './stmt.ts';
import { auditedTables, q } from './triggers.ts';

type Image = Record<string, SQLInputValue>;

const sqlHashCache = new Map<string, string>();
function cachedSha256(sql: string): string {
  let h = sqlHashCache.get(sql);
  if (h === undefined) {
    h = sha256Hex(sql);
    if (sqlHashCache.size < 256) sqlHashCache.set(sql, h);
  }
  return h;
}

function sameCols(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function insertImage(db: DatabaseSync, table: string, image: Image): void {
  const cols = Object.keys(image);
  const sql = `INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  const vals = new Array<SQLInputValue>(cols.length);
  for (let i = 0; i < cols.length; i++) vals[i] = image[cols[i]!]!;
  stmt(db, sql).run(...vals);
}

export function updateImage(db: DatabaseSync, table: string, rowId: string, image: Image): void {
  const cols = Object.keys(image);
  const sql = `UPDATE ${q(table)} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')} WHERE id = ?`;
  const vals = new Array<SQLInputValue>(cols.length + 1);
  for (let i = 0; i < cols.length; i++) vals[i] = image[cols[i]!]!;
  vals[cols.length] = rowId;
  stmt(db, sql).run(...vals);
}

export function deleteRow(db: DatabaseSync, table: string, rowId: string): void {
  stmt(db, `DELETE FROM ${q(table)} WHERE id = ?`).run(rowId);
}

interface OpRow { id: string; command: string; args: string | null }
interface ChangeRow { op_id: string; tbl: string; row_id: string; kind: string; after: string | null }

function schemaStepSql(op: OpRow, migrations: Migration[]): string {
  const args = JSON.parse(op.args ?? '{}') as { version: number; step: number; sql_sha256?: string };
  const step = migrations.find((m) => m.version === args.version)?.steps[args.step];
  if (step === undefined || step.kind !== 'schema') {
    throw new AcrmError('internal', `the log has schema step ${args.step} of migration ${args.version}, which the migration list does not contain`, 'replay with the migration list the database was built with');
  }
  if (cachedSha256(step.sql) !== args.sql_sha256) {
    throw new AcrmError('internal', `schema step ${args.step} of migration ${args.version} differs from what ran`, 'a migration that already ran was edited; restore its original sql and add a new migration instead');
  }
  return step.sql;
}

/**
 * Rebuilds the audited tables of `source` in the new, empty database `target` from the log alone.
 * Schema steps re-run their sql; every other op contributes its audit_change rows in id order. The target has no triggers.
 */
export function replayInto(source: DatabaseSync, target: DatabaseSync, migrations: Migration[] = MIGRATIONS): void {
  const existing = target.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
  if (existing !== undefined) {
    throw new AcrmError('internal', 'the replay target already has tables', 'replay into a new, empty database');
  }
  const byOp = new Map<string, ChangeRow[]>();
  const allChanges = source.prepare('SELECT op_id, tbl, row_id, kind, "after" AS after FROM audit_change ORDER BY id').all() as unknown as ChangeRow[];
  for (let i = 0; i < allChanges.length; i++) {
    const c = allChanges[i]!;
    let list = byOp.get(c.op_id);
    if (list === undefined) {
      list = [];
      byOp.set(c.op_id, list);
    }
    list.push(c);
  }

  // Per-table fast statement cache so replaying thousands of rows never rebuilds identical INSERT/UPDATE SQL.
  const insCache = new Map<string, { cols: string[]; s: StatementSync }>();
  const updCache = new Map<string, { cols: string[]; s: StatementSync }>();
  const delCache = new Map<string, StatementSync>();
  const clearLocal = (): void => { insCache.clear(); updCache.clear(); delCache.clear(); clearStmtCache(target); };

  const fastInsert = (table: string, image: Image): void => {
    const cols = Object.keys(image);
    let entry = insCache.get(table);
    if (entry === undefined || !sameCols(entry.cols, cols)) {
      const s = target.prepare(`INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
      entry = { cols, s };
      insCache.set(table, entry);
    }
    const vals = new Array<SQLInputValue>(cols.length);
    for (let i = 0; i < cols.length; i++) vals[i] = image[cols[i]!]!;
    entry.s.run(...vals);
  };
  const fastUpdate = (table: string, rowId: string, image: Image): void => {
    const cols = Object.keys(image);
    let entry = updCache.get(table);
    if (entry === undefined || !sameCols(entry.cols, cols)) {
      const s = target.prepare(`UPDATE ${q(table)} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')} WHERE id = ?`);
      entry = { cols, s };
      updCache.set(table, entry);
    }
    const vals = new Array<SQLInputValue>(cols.length + 1);
    for (let i = 0; i < cols.length; i++) vals[i] = image[cols[i]!]!;
    vals[cols.length] = rowId;
    entry.s.run(...vals);
  };
  const fastDelete = (table: string, rowId: string): void => {
    let s = delCache.get(table);
    if (s === undefined) {
      s = target.prepare(`DELETE FROM ${q(table)} WHERE id = ?`);
      delCache.set(table, s);
    }
    s.run(rowId);
  };

  let inTx = false;
  const endTx = (): void => {
    if (inTx) { target.exec('COMMIT'); inTx = false; }
  };

  // Coalesce consecutive DML changes between schema steps so a row updated N times is only parsed and written once.
  const flushSegment = (segment: ChangeRow[]): void => {
    if (segment.length === 0) return;
    if (!inTx) { target.exec('BEGIN'); inTx = true; }
    // Track per (tbl, row_id) whether the row was freshly inserted in this segment, updated, or deleted.
    type Pending = { kind: 'insert' | 'update' | 'delete'; tbl: string; row_id: string; after: string | null };
    const byKey = new Map<string, Pending>();
    for (let i = 0; i < segment.length; i++) {
      const c = segment[i]!;
      const key = `${c.tbl}\0${c.row_id}`;
      const prev = byKey.get(key);
      if (prev === undefined) {
        byKey.set(key, { kind: c.kind as Pending['kind'], tbl: c.tbl, row_id: c.row_id, after: c.after });
      } else if (c.kind === 'delete') {
        if (prev.kind === 'insert') byKey.delete(key); // inserted and deleted within same segment
        else { prev.kind = 'delete'; prev.after = null; }
      } else if (c.kind === 'update') {
        // insert + update stays insert with newest after; update + update stays update with newest after
        prev.after = c.after;
      } else {
        // delete + insert on same id -> replace with update (or insert if previously deleted)
        prev.kind = prev.kind === 'delete' ? 'update' : 'insert';
        prev.after = c.after;
      }
    }
    // Apply deletes first (to free any unique keys reused by later inserts/updates), then updates, then inserts.
    // If a rare unique-key swap trips a constraint, roll back the savepoint and replay the segment in exact order.
    target.exec('SAVEPOINT acrm_seg');
    try {
      for (const p of byKey.values()) {
        if (p.kind === 'delete') fastDelete(p.tbl, p.row_id);
      }
      for (const p of byKey.values()) {
        if (p.kind === 'update') fastUpdate(p.tbl, p.row_id, JSON.parse(p.after!) as Image);
      }
      for (const p of byKey.values()) {
        if (p.kind === 'insert') fastInsert(p.tbl, JSON.parse(p.after!) as Image);
      }
      target.exec('RELEASE SAVEPOINT acrm_seg');
    } catch {
      target.exec('ROLLBACK TO SAVEPOINT acrm_seg; RELEASE SAVEPOINT acrm_seg');
      for (let i = 0; i < segment.length; i++) {
        const c = segment[i]!;
        if (c.kind === 'insert') fastInsert(c.tbl, JSON.parse(c.after!) as Image);
        else if (c.kind === 'update') fastUpdate(c.tbl, c.row_id, JSON.parse(c.after!) as Image);
        else fastDelete(c.tbl, c.row_id);
      }
    }
  };

  try {
    const ops = source.prepare('SELECT id, command, args FROM audit_op ORDER BY seq').all() as unknown as OpRow[];
    let segment: ChangeRow[] = [];
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi]!;
      if (op.command === 'system.migrate' && (JSON.parse(op.args ?? '{}') as { kind?: string }).kind === 'schema') {
        flushSegment(segment);
        segment = [];
        endTx();
        target.exec(schemaStepSql(op, migrations));
        clearLocal();
        continue;
      }
      const changes = byOp.get(op.id);
      if (changes !== undefined) {
        for (let i = 0; i < changes.length; i++) segment.push(changes[i]!);
      }
    }
    flushSegment(segment);
    endTx();
  } catch (e) {
    if (inTx && target.isTransaction) target.exec('ROLLBACK');
    throw e;
  }
}

/** Rows ordered by id, using SQLite's C-native json_array(quote(...)) so matching tables compare in linear lockstep with zero Maps or JS sorting. */
function orderedRowSigs(db: DatabaseSync, table: string): { columns: string[]; rows: { id: string; sig: string }[] } {
  if (stmt(db, `SELECT 1 FROM ${q(table)} LIMIT 1`).get() === undefined) return { columns: [], rows: [] };
  const columns = (db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[]).map((c) => c.name).sort();
  const expr = `json_array(${columns.map((c) => `quote(${q(c)})`).join(', ')})`;
  const rows = db.prepare(`SELECT ${q('id')} AS id, ${expr} AS sig FROM ${q(table)} ORDER BY ${q('id')}`).all() as unknown as { id: string; sig: string }[];
  return { columns, rows };
}

function quotedRowJson(db: DatabaseSync, table: string, columns: string[], id: string): string {
  const select = columns.map((c) => `quote(${q(c)}) AS ${q(c)}`).join(', ');
  const row = db.prepare(`SELECT ${select} FROM ${q(table)} WHERE ${q('id')} = ?`).get(id) as Record<string, string>;
  return canonicalJson({ ...row });
}

/** Differences over every audited table of either database, as readable lines. [] when identical. */
export function diffAudited(a: DatabaseSync, b: DatabaseSync): string[] {
  const out: string[] = [];
  const inA = auditedTables(a);
  const inB = auditedTables(b);
  for (const table of [...new Set([...inA, ...inB])].sort()) {
    if (!inA.includes(table)) { out.push(`${table}: only in the second database`); continue; }
    if (!inB.includes(table)) { out.push(`${table}: only in the first database`); continue; }
    const da = orderedRowSigs(a, table);
    const db2 = orderedRowSigs(b, table);
    const rowsA = da.rows;
    const rowsB = db2.rows;
    if (rowsA.length === 0 && rowsB.length === 0) continue;
    const colsMatch = sameCols(da.columns, db2.columns);
    if (colsMatch && rowsA.length === rowsB.length) {
      let allEqual = true;
      for (let i = 0; i < rowsA.length; i++) {
        if (rowsA[i]!.id !== rowsB[i]!.id || rowsA[i]!.sig !== rowsB[i]!.sig) { allEqual = false; break; }
      }
      if (allEqual) continue;
    }
    const ra = new Map(rowsA.map((r) => [r.id, r.sig]));
    const rb = new Map(rowsB.map((r) => [r.id, r.sig]));
    for (const id of [...new Set([...ra.keys(), ...rb.keys()])].sort()) {
      const va = ra.get(id);
      const vb = rb.get(id);
      if (vb === undefined) out.push(`${table} ${id}: only in the first database`);
      else if (va === undefined) out.push(`${table} ${id}: only in the second database`);
      else if (!colsMatch || va !== vb) {
        out.push(`${table} ${id}: differs\n  first:  ${quotedRowJson(a, table, da.columns, id)}\n  second: ${quotedRowJson(b, table, db2.columns, id)}`);
      }
    }
  }
  return out;
}
