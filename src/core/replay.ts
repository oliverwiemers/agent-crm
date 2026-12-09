import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { canonicalJson, sha256Hex } from './json.ts';
import { MIGRATIONS } from './migrations.ts';
import type { Migration } from './migrations.ts';
import { auditedTables } from './triggers.ts';

type Image = Record<string, SQLInputValue>;

const q = (name: string): string => `"${name.replace(/"/g, '""')}"`;

export function insertImage(db: DatabaseSync, table: string, image: Image): void {
  const cols = Object.keys(image);
  db.prepare(`INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => image[c]!));
}

export function updateImage(db: DatabaseSync, table: string, rowId: string, image: Image): void {
  const cols = Object.keys(image);
  db.prepare(`UPDATE ${q(table)} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => image[c]!), rowId);
}

export function deleteRow(db: DatabaseSync, table: string, rowId: string): void {
  db.prepare(`DELETE FROM ${q(table)} WHERE id = ?`).run(rowId);
}

interface OpRow { id: string; command: string; args: string | null }
interface ChangeRow { tbl: string; row_id: string; kind: string; after: string | null }

function schemaStepSql(op: OpRow, migrations: Migration[]): string {
  const args = JSON.parse(op.args ?? '{}') as { version: number; step: number; sql_sha256?: string };
  const step = migrations.find((m) => m.version === args.version)?.steps[args.step];
  if (step === undefined || step.kind !== 'schema') {
    throw new AcrmError('internal', `the log has schema step ${args.step} of migration ${args.version}, which the migration list does not contain`, 'replay with the migration list the database was built with');
  }
  if (sha256Hex(step.sql) !== args.sql_sha256) {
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
  const changesOf = source.prepare('SELECT tbl, row_id, kind, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id');
  for (const op of source.prepare('SELECT id, command, args FROM audit_op ORDER BY seq').iterate() as Iterable<unknown> as Iterable<OpRow>) {
    if (op.command === 'system.migrate' && (JSON.parse(op.args ?? '{}') as { kind?: string }).kind === 'schema') {
      target.exec(schemaStepSql(op, migrations));
      continue;
    }
    for (const c of changesOf.all(op.id) as unknown as ChangeRow[]) {
      if (c.kind === 'insert') insertImage(target, c.tbl, JSON.parse(c.after!) as Image);
      else if (c.kind === 'update') updateImage(target, c.tbl, c.row_id, JSON.parse(c.after!) as Image);
      else deleteRow(target, c.tbl, c.row_id);
    }
  }
}

/** Rows keyed by id, each column as quote(col) so the storage type (5, 5.0, '5', X'35') is part of the comparison. */
function rowsById(db: DatabaseSync, table: string): Map<string, string> {
  const columns = (db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[]).map((c) => c.name);
  const select = columns.map((c) => `quote(${q(c)}) AS ${q(c)}`).join(', ');
  const rows = db.prepare(`SELECT ${q('id')} AS __id, ${select} FROM ${q(table)}`).all() as unknown as ({ __id: string } & Record<string, string>)[];
  return new Map(rows.map(({ __id, ...quoted }) => [__id, canonicalJson(quoted)]));
}

/** Differences over every audited table of either database, as readable lines. [] when identical. */
export function diffAudited(a: DatabaseSync, b: DatabaseSync): string[] {
  const out: string[] = [];
  const inA = auditedTables(a);
  const inB = auditedTables(b);
  for (const table of [...new Set([...inA, ...inB])].sort()) {
    if (!inA.includes(table)) { out.push(`${table}: only in the second database`); continue; }
    if (!inB.includes(table)) { out.push(`${table}: only in the first database`); continue; }
    const ra = rowsById(a, table);
    const rb = rowsById(b, table);
    for (const id of [...new Set([...ra.keys(), ...rb.keys()])].sort()) {
      if (!rb.has(id)) out.push(`${table} ${id}: only in the first database`);
      else if (!ra.has(id)) out.push(`${table} ${id}: only in the second database`);
      else if (ra.get(id) !== rb.get(id)) out.push(`${table} ${id}: differs\n  first:  ${ra.get(id)}\n  second: ${rb.get(id)}`);
    }
  }
  return out;
}
