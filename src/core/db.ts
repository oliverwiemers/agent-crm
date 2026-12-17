import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import type { Migration } from './migrations.ts';
import { ftsMode, LATEST_SCHEMA_VERSION } from './schema-meta.ts';
import { shellWord } from './shell.ts';
import { stmt } from './stmt.ts';
import type { Runtime } from './types.ts';

type MigrationsModule = typeof import('./migrations.ts');
let migrationsMod: MigrationsModule | null = null;
function loadMigrations(): MigrationsModule {
  if (migrationsMod === null) migrationsMod = createRequire(import.meta.url)('./migrations.ts') as MigrationsModule;
  return migrationsMod;
}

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
    // Contacts and email bodies live here: only this user may enter the home or read the database, and the -wal and -shm files take the database's mode.
    mkdirSync(rt.paths.home, { recursive: true, mode: 0o700 });
    try { closeSync(openSync(path, 'wx', 0o600)); } catch (e) { if ((e as { code?: string }).code !== 'EEXIST') throw e; }
  }
  const raw = new DatabaseSync(path);
  let currentOp: string | null = null;
  const db: Db = {
    raw,
    fts: false,
    schemaVersion: () => (stmt(raw, 'PRAGMA user_version').get() as { user_version: number }).user_version,
    beginOp(opId) {
      if (currentOp !== null) throw new AcrmError('internal', `operation ${currentOp} is still active`, 'call endOp before beginning another operation');
      currentOp = opId;
    },
    endOp() { currentOp = null; },
    close() { raw.close(); },
  };
  try {
    // Checked before any pragma or migration so a newer database is left untouched.
    const newest = opts.migrations ? Math.max(0, ...opts.migrations.map((m) => m.version)) : LATEST_SCHEMA_VERSION;
    const found = db.schemaVersion();
    if (found > newest) {
      throw new AcrmError('schema_changed', `database is at schema version ${found}, newer than this code (${newest})`, `update the code by hand with: git -C ${shellWord(rt.paths.appDir)} pull --ff-only, then run the command that failed again`);
    }
    raw.exec(`PRAGMA busy_timeout = ${busyTimeout(rt)}; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON`);
    raw.exec('PRAGMA synchronous = FULL');
    raw.function('acrm_op', () => {
      if (currentOp === null) throw new Error('acrm: write outside an operation');
      return currentOp;
    });
    if (found < newest) {
      const mod = loadMigrations();
      mod.runMigrations(rt, db, opts.migrations ?? mod.MIGRATIONS);
    }
    db.fts = ftsMode(raw);
  } catch (e) {
    raw.close();
    throw e;
  }
  return db;
}
