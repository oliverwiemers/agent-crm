import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendOp } from './audit.ts';
import { AcrmError } from './errors.ts';
import { sha256Hex } from './json.ts';
import type { Db } from './db.ts';
import { ftsMode } from './schema-meta.ts';
import { shellWord } from './shell.ts';
import { clearStmtCache, stmt } from './stmt.ts';
import { initial } from './schema/001_initial.ts';
import { cadence } from './schema/002_cadence.ts';
import { agentKeys } from './schema/003_agent_keys.ts';
import { agentScopes } from './schema/004_agent_scopes.ts';
import { agentLimits } from './schema/005_agent_limits.ts';
import { externalText } from './schema/006_external_text.ts';
import { recurringTasks } from './schema/007_recurring_tasks.ts';
import { emailTemplates } from './schema/008_email_templates.ts';
import { inboundEmail } from './schema/009_inbound_email.ts';
import { customFields } from './schema/010_custom_fields.ts';
import { stakeholders } from './schema/011_stakeholders.ts';
import { erasure } from './schema/012_erasure.ts';
import { companyHierarchy } from './schema/013_company_hierarchy.ts';
import { savedViews } from './schema/014_saved_views.ts';
import { pipelines } from './schema/015_pipelines.ts';
import { products } from './schema/016_products.ts';
import { automations } from './schema/017_automations.ts';
import { createSearchIndex, dropGeneratedTriggers, regenerateTriggers } from './triggers.ts';
import type { Runtime } from './types.ts';

export { ftsMode };

export type Step = { kind: 'schema'; sql: string } | { kind: 'data'; run(db: DatabaseSync, now: string): void };
export interface Migration { version: number; name: string; steps: Step[] }

export const MIGRATIONS: Migration[] = [initial, cadence, agentKeys, agentScopes, agentLimits, externalText, recurringTasks, emailTemplates, inboundEmail, customFields, stakeholders, erasure, companyHierarchy, savedViews, pipelines, products, automations];

const tableExists = (raw: DatabaseSync, name: string): boolean =>
  stmt(raw, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const ROW_STATEMENT = /^(insert|update|delete|replace)\b/i;
const sqlHashCache = new Map<string, string>();
const validatedSchemaSql = new Set<string>();

function schemaSqlHash(sql: string): string {
  let h = sqlHashCache.get(sql);
  if (h === undefined) {
    h = sha256Hex(sql);
    if (sqlHashCache.size < 256) sqlHashCache.set(sql, h);
  }
  return h;
}

/** A schema step is DDL only (spec section 6): reject any row-changing statement before running anything. */
function assertDdlOnly(m: Migration, index: number, sql: string): void {
  if (validatedSchemaSql.has(sql)) return;
  const bare = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  for (const statement of bare.split(';')) {
    if (ROW_STATEMENT.test(statement.trim())) {
      throw new AcrmError('internal', `migration ${m.version} step ${index} is a schema step but contains a row-changing statement`, 'move INSERT, UPDATE, DELETE and REPLACE statements into a data step');
    }
  }
  if (validatedSchemaSql.size < 256) validatedSchemaSql.add(sql);
}

interface TriggerState { active: boolean; searchIndexCreated: boolean }

function applyStep(rt: Runtime, db: Db, m: Migration, index: number, step: Step, needTriggersAfter: boolean, state: TriggerState): void {
  const raw = db.raw;
  const now = rt.deps.clock.now();
  const opId = rt.deps.ids.next('op');
  if (step.kind === 'schema') assertDdlOnly(m, index, step.sql);
  db.beginOp(opId);
  try {
    if (step.kind === 'schema') {
      // Generated triggers name every column, so they must go before DDL that could drop one.
      if (state.active) {
        dropGeneratedTriggers(raw);
        state.active = false;
      }
      raw.exec(step.sql);
      clearStmtCache(raw);
      // search_index is unaudited derived data, created once and recorded in meta; it is not part of any step's sql.
      if (!state.searchIndexCreated && !tableExists(raw, 'search_index')) {
        const fts = createSearchIndex(raw, rt.env.ACRM_NO_FTS !== '1');
        stmt(raw, "INSERT INTO meta(key, value) VALUES ('fts', ?)").run(fts ? '1' : '0');
        state.searchIndexCreated = true;
      } else {
        state.searchIndexCreated = true;
      }
      if (needTriggersAfter) {
        regenerateTriggers(raw);
        state.active = true;
      }
    } else {
      step.run(raw, now);
    }
    appendOp(raw, {
      id: opId, ts: now, agentId: 'agt_system', agentName: 'system', session: null, interface: 'system', command: 'system.migrate',
      args: step.kind === 'schema'
        ? { version: m.version, step: index, kind: step.kind, name: m.name, sql_sha256: schemaSqlHash(step.sql) }
        : { version: m.version, step: index, kind: step.kind, name: m.name }, reason: null, attestHuman: null, ok: true,
      errorCode: null, resultSummary: null, parentOp: null, evidence: null, schemaVersion: m.version,
    });
  } finally {
    db.endOp();
  }
}

/** Applies every migration newer than the database's user_version, each in one BEGIN IMMEDIATE (or all in one transaction on a fresh database). */
export function runMigrations(rt: Runtime, db: Db, migrations: Migration[]): void {
  const raw = db.raw;
  const openedAt = db.schemaVersion();
  const sorted = migrations === MIGRATIONS ? migrations : [...migrations].sort((a, b) => a.version - b.version);
  const pending = sorted.filter((m) => m.version > openedAt);
  if (pending.length === 0) return;

  // Fresh database (version 0): run all migrations atomically in a single transaction and only regenerate triggers before data steps and at the end.
  if (openedAt === 0) {
    raw.exec('BEGIN IMMEDIATE');
    try {
      const current = db.schemaVersion();
      if (current === 0) {
        const flat: { m: Migration; index: number; step: Step }[] = [];
        for (const m of pending) m.steps.forEach((step, index) => flat.push({ m, index, step }));
        const state: TriggerState = { active: false, searchIndexCreated: false };
        for (let i = 0; i < flat.length; i++) {
          const { m, index, step } = flat[i]!;
          const next = flat[i + 1];
          const needTriggersAfter = next === undefined || next.step.kind === 'data';
          applyStep(rt, db, m, index, step, needTriggersAfter, state);
        }
        if (!state.active) regenerateTriggers(raw);
        raw.exec(`PRAGMA user_version = ${pending[pending.length - 1]!.version}`);
        raw.exec('COMMIT');
        return;
      }
      raw.exec('COMMIT');
    } catch (e) {
      if (raw.isTransaction) raw.exec('ROLLBACK');
      throw e;
    }
    // Another process migrated while we waited for the lock; fall through for any remaining migrations.
  }

  let backedUp = false;
  let currentVersion = db.schemaVersion();
  for (const m of pending) {
    if (m.version <= currentVersion) continue;
    if (openedAt > 0 && !backedUp) {
      mkdirSync(rt.paths.backupsDir, { recursive: true, mode: 0o700 });
      const stamp = rt.deps.clock.now().replace(/[:.]/g, '-');
      const target = join(rt.paths.backupsDir, `crm-v${openedAt}-${stamp}.db`);
      raw.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
      // The copy holds every contact, like the database: readable by this user only. If that cannot be set, no schema step runs.
      try { chmodSync(target, 0o600); } catch (e) {
        throw new AcrmError('internal', `the copy made before the migration, ${target}, could not be made private (${e instanceof Error ? e.message : String(e)})`,
          `run chmod 600 ${shellWord(target)}, or move that file out of ${rt.paths.backupsDir}, then run the command again; the database was not changed`);
      }
      backedUp = true;
    }
    raw.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have migrated while we waited for the lock.
      currentVersion = db.schemaVersion();
      if (m.version > currentVersion) {
        const state: TriggerState = { active: true, searchIndexCreated: true };
        for (let index = 0; index < m.steps.length; index++) {
          const step = m.steps[index]!;
          const next = m.steps[index + 1];
          const needTriggersAfter = next === undefined || next.kind === 'data';
          applyStep(rt, db, m, index, step, needTriggersAfter, state);
        }
        if (!state.active) regenerateTriggers(raw);
        raw.exec(`PRAGMA user_version = ${m.version}`);
        currentVersion = m.version;
      }
      raw.exec('COMMIT');
    } catch (e) {
      if (raw.isTransaction) raw.exec('ROLLBACK');
      throw e;
    }
  }
}
