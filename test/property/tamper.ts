import type { DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../../src/core/audit.ts';

export interface Column { name: string; notnull: boolean }
type Row = Record<string, unknown>;

/** Columns come from the schema, so a column added later is swept without anyone remembering to list it. */
export function columnsOf(db: DatabaseSync, table: string): Column[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; notnull: number; pk: number }[]).map((c) => ({ name: c.name, notnull: c.notnull === 1 || c.pk === 1 }));
}

/** Same JSON with the keys in the opposite order at every level. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)]));
  return value;
}

/** Values to try in a cell: empty, NULL where the schema allows, other types, and JSON that reads the same but is stored differently. */
export function candidatesFor(column: Column, value: unknown): unknown[] {
  const out: unknown[] = ['', 'x', 0, 1, -1, 2, 7, 1_000_000, new Uint8Array([1, 2]), 9223372036854775807n, -9223372036854775808n, 9007199254740993n];
  if (!column.notnull) out.unshift(null);
  if (typeof value === 'number') out.push(value + 1, value - 1, value + 1000, value + 2000, value + 0.5, `${value}.0`, `${value}x`);
  if (value === null) out.push('null', '{}', 'x');
  if (typeof value === 'string') {
    out.push(`${value}x`, `x${value}`, ` ${value}`, `${value} `, value.toUpperCase(), value.slice(0, -1), '{"tampered":true}', 'null', '[]', 0, Number.isNaN(Number(value)) ? 1 : Number(value) + 1);
    try {
      const parsed = JSON.parse(value) as unknown;
      out.push(JSON.stringify(parsed, null, 1), JSON.stringify(reversed(parsed)), value.replace(/(?<![\w."])(\d+)(?![\w."])/, '$1.0'), value.replace(/"/, '\\u0022'));
    } catch { /* not JSON */ }
  }
  return out;
}

export interface SweepReport { applied: Record<string, number>; undetected: string[] }

/**
 * Overwrites each column of one audit row, one candidate at a time, on a raw connection (the append-only triggers must already be dropped).
 * A candidate the database refuses, or that is stored exactly as the original (same storage type and quote()), is not a tamper and is skipped.
 * Every other one must make verifyChain fail; the row is restored after each.
 */
export function sweepRow(tamper: DatabaseSync, live: DatabaseSync, table: string, key: string, row: Row, columns: Column[] = columnsOf(tamper, table)): SweepReport {
  const report: SweepReport = { applied: {}, undetected: [] };
  const cell = (at: unknown, name: string): { t: string; q: string } | undefined =>
    tamper.prepare(`SELECT typeof("${name}") AS t, quote("${name}") AS q FROM ${table} WHERE ${key} = ?`).get(at as number) as { t: string; q: string } | undefined;
  const write = (name: string, value: unknown, at: unknown): boolean => {
    try { tamper.prepare(`UPDATE ${table} SET "${name}" = ? WHERE ${key} = ?`).run(value as null, at as number); } catch { return false; }
    return true;
  };
  for (const column of columns) {
    const original = row[column.name];
    const was = cell(row[key], column.name)!;
    for (const value of candidatesFor(column, original)) {
      if (!write(column.name, value, row[key])) continue;
      // editing the key column moves the row; the new key is the value written (compared with the column's affinity)
      const movedTo = column.name === key ? value : row[key];
      const now = cell(movedTo, column.name);
      const unchanged = now !== undefined && now.t === was.t && now.q === was.q;
      if (!unchanged) {
        report.applied[column.name] = (report.applied[column.name] ?? 0) + 1;
        if (verifyChain(live).ok) report.undetected.push(`${table} ${key}=${String(row[key])} column ${column.name}: ${was.q} -> ${now?.q ?? '?'}`);
        if (!write(column.name, original, movedTo)) throw new Error(`could not restore ${table}.${column.name}`);
      }
      const restored = cell(row[key], column.name);
      if (restored === undefined || restored.t !== was.t || restored.q !== was.q) throw new Error(`restored ${table}.${column.name} differs: ${restored?.q} vs ${was.q}`);
    }
  }
  return report;
}
