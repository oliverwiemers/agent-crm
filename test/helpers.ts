import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appendOp } from '../src/core/audit.ts';
import type { OpInput } from '../src/core/audit.ts';
import type { Clock } from '../src/core/clock.ts';
import type { Db } from '../src/core/db.ts';
import { seededIds } from '../src/core/ids.ts';
import { createRuntime } from '../src/core/runtime.ts';
import type { Deps, Runtime } from '../src/core/types.ts';

export interface FakeClock extends Clock { advance(ms: number): void; set(iso: string): void }

export function fakeClock(start = '2026-01-01T00:00:00.000Z'): FakeClock {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    advance(by) { ms += by; },
    set(iso) { ms = Date.parse(iso); },
  };
}

export function tempRuntime(overrides: Partial<Deps> = {}): { rt: Runtime; clock: FakeClock; dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-test-'));
  const clock = fakeClock();
  const rt = createRuntime({ ACRM_HOME: dir, HOME: dir }, { clock, ids: seededIds(1), ...overrides });
  return { rt, clock, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** One operation as the pipeline will run it: BEGIN IMMEDIATE, handler, audit row, COMMIT; ROLLBACK if the handler throws. */
export function withOp<T>(rt: Runtime, db: Db, fn: () => T, over: Partial<OpInput> = {}): { result: T; opId: string } {
  const opId = rt.deps.ids.next('op');
  db.raw.exec('BEGIN IMMEDIATE');
  try {
    db.beginOp(opId);
    const result = fn();
    appendOp(db.raw, {
      id: opId, ts: rt.deps.clock.now(), agentId: 'agt_system', agentName: 'system', session: null, interface: 'system',
      command: 'test.op', args: {}, reason: null, attestHuman: null, ok: true, errorCode: null, resultSummary: null,
      parentOp: null, evidence: null, schemaVersion: db.schemaVersion(), ...over,
    });
    db.raw.exec('COMMIT');
    return { result, opId };
  } catch (e) {
    db.raw.exec('ROLLBACK');
    throw e;
  } finally {
    db.endOp();
  }
}

/** A second connection that never registered acrm_op. */
export function rawConnection(rt: Runtime): DatabaseSync {
  return new DatabaseSync(rt.paths.dbPath);
}
