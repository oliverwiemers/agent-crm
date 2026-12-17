import type { DatabaseSync, StatementSync } from 'node:sqlite';

const MAX_CACHED_PER_DB = 256;
const cache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** Returns a cached prepared statement for `sql` on `db`. */
export function stmt(db: DatabaseSync, sql: string): StatementSync {
  let map = cache.get(db);
  if (map === undefined) {
    map = new Map();
    cache.set(db, map);
  }
  let prepared = map.get(sql);
  if (prepared === undefined) {
    prepared = db.prepare(sql);
    if (map.size >= MAX_CACHED_PER_DB) map.clear();
    map.set(sql, prepared);
  }
  return prepared;
}

/** Clears cached prepared statements for `db` (call after DDL changes). */
export function clearStmtCache(db: DatabaseSync): void {
  cache.get(db)?.clear();
}
