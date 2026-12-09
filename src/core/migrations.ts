import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendOp } from './audit.ts';
import type { Db } from './db.ts';
import { initial } from './schema/001_initial.ts';
import { createSearchIndex, regenerateTriggers } from './triggers.ts';
import type { Runtime } from './types.ts';

export type Step = { kind: 'schema'; sql: string } | { kind: 'data'; run(db: DatabaseSync, now: string): void };
export interface Migration { version: number; name: string; steps: Step[] }

export const MIGRATIONS: Migration[] = [initial];

const tableExists = (raw: DatabaseSync, name: string): boolean =>
  raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

function applyStep(rt: Runtime, db: Db, m: Migration, index: number, step: Step): void {
  const raw = db.raw;
  const now = rt.deps.clock.now();
  const opId = rt.deps.ids.next('op');
  db.beginOp(opId);
  try {
    if (step.kind === 'schema') {
      raw.exec(step.sql);
      // search_index is unaudited derived data, created once and recorded in meta; it is not part of any step's sql.
      if (!tableExists(raw, 'search_index')) {
        const fts = createSearchIndex(raw, rt.env.ACRM_NO_FTS !== '1');
        raw.prepare("INSERT INTO meta(key, value) VALUES ('fts', ?)").run(fts ? '1' : '0');
      }
      regenerateTriggers(raw, ftsMode(raw));
    } else {
      step.run(raw, now);
    }
    appendOp(raw, {
      id: opId, ts: now, agentId: 'agt_system', agentName: 'system', session: null, interface: 'system', command: 'system.migrate',
      args: { version: m.version, step: index, kind: step.kind, name: m.name }, reason: null, attestHuman: null, ok: true,
      errorCode: null, resultSummary: null, parentOp: null, evidence: null, schemaVersion: m.version,
    });
  } finally {
    db.endOp();
  }
}

export function ftsMode(raw: DatabaseSync): boolean {
  const row = raw.prepare("SELECT value FROM meta WHERE key = 'fts'").get() as { value: string } | undefined;
  return row?.value === '1';
}

/** Applies every migration newer than the database's user_version, each in one BEGIN IMMEDIATE. */
export function runMigrations(rt: Runtime, db: Db, migrations: Migration[]): void {
  const raw = db.raw;
  let backedUp = false;
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (m.version <= db.schemaVersion()) continue;
    const from = db.schemaVersion();
    if (from > 0 && !backedUp) {
      mkdirSync(rt.paths.backupsDir, { recursive: true });
      const stamp = rt.deps.clock.now().replace(/[:.]/g, '-');
      const target = join(rt.paths.backupsDir, `crm-v${from}-${stamp}.db`);
      raw.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
      backedUp = true;
    }
    raw.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have migrated while we waited for the lock.
      if (m.version > db.schemaVersion()) {
        m.steps.forEach((step, index) => applyStep(rt, db, m, index, step));
        raw.exec(`PRAGMA user_version = ${m.version}`);
      }
      raw.exec('COMMIT');
    } catch (e) {
      raw.exec('ROLLBACK');
      throw e;
    }
  }
}
