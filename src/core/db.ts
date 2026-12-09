import { existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { ftsMode, MIGRATIONS, runMigrations } from './migrations.ts';
import type { Migration } from './migrations.ts';
import type { Runtime } from './types.ts';

export interface Db {
  raw: DatabaseSync;
  fts: boolean;
  schemaVersion(): number;
  beginOp(opId: string): void;
  endOp(): void;
  close(): void;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

function busyTimeout(rt: Runtime): number {
  const n = Number.parseInt(rt.env.ACRM_BUSY_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_BUSY_TIMEOUT_MS;
}

export function openDb(rt: Runtime, opts: { create?: boolean; migrations?: Migration[] } = {}): Db {
  const path = rt.paths.dbPath;
  if (!existsSync(path)) {
    if (!opts.create) throw new AcrmError('not_initialized', `no database at ${path}`, 'run `acrm setup` to create it');
    mkdirSync(rt.paths.home, { recursive: true });
  }
  const raw = new DatabaseSync(path);
  let currentOp: string | null = null;
  const db: Db = {
    raw,
    fts: false,
    schemaVersion: () => (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    beginOp(opId) {
      if (currentOp !== null) throw new AcrmError('internal', `operation ${currentOp} is still active`, 'call endOp before beginning another operation');
      currentOp = opId;
    },
    endOp() { currentOp = null; },
    close() { raw.close(); },
  };
  try {
    // Checked before any pragma or migration so a newer database is left untouched.
    const newest = Math.max(0, ...(opts.migrations ?? MIGRATIONS).map((m) => m.version));
    const found = db.schemaVersion();
    if (found > newest) {
      throw new AcrmError('schema_changed', `database is at schema version ${found}, newer than this code (${newest})`, 'run `acrm update` to get a version that understands this database');
    }
    raw.exec(`PRAGMA busy_timeout = ${busyTimeout(rt)}`);
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec('PRAGMA synchronous = FULL');
    raw.exec('PRAGMA foreign_keys = ON');
    raw.exec('PRAGMA recursive_triggers = ON');
    raw.function('acrm_op', () => {
      if (currentOp === null) throw new Error('acrm: write outside an operation');
      return currentOp;
    });
    runMigrations(rt, db, opts.migrations ?? MIGRATIONS);
    db.fts = ftsMode(raw);
  } catch (e) {
    raw.close();
    throw e;
  }
  return db;
}
