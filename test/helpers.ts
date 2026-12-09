import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { main } from '../src/cli.ts';
import { buildRegistry } from '../src/commands/index.ts';
import { appendOp } from '../src/core/audit.ts';
import type { OpInput } from '../src/core/audit.ts';
import type { Clock } from '../src/core/clock.ts';
import { openDb } from '../src/core/db.ts';
import type { Db } from '../src/core/db.ts';
import { seededIds } from '../src/core/ids.ts';
import { execute } from '../src/core/pipeline.ts';
import type { Registry } from '../src/core/registry.ts';
import { createRuntime } from '../src/core/runtime.ts';
import type { Deps, Envelope, Globals, Runtime } from '../src/core/types.ts';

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

export interface TestEnv {
  rt: Runtime; home: string; clock: FakeClock; registry: Registry;
  run(command: string, args?: Record<string, unknown>, globals?: Globals): Promise<Envelope>;
  /** Asserts the call succeeded and returns its data. */
  ok(command: string, args?: Record<string, unknown>, globals?: Globals): Promise<any>;
  /** The CLI front end, in process. */
  cli(argv: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }>;
  openRaw(): Db;
  dispose(): void;
}

/**
 * A hermetic environment: temp ACRM_HOME and HOME, a fake clock, seeded ids. Unless `setup` is false, the agent `tester`
 * (the first agent, so an admin) is registered, and `run` and `ok` act as `tester` unless globals say otherwise.
 * `setup` finishes its database work before makeEnv returns; `run`, `ok` and `cli` also wait for it and report a failure.
 */
export function makeEnv(opts: { setup?: boolean; overrides?: Partial<Deps>; env?: Record<string, string>; registry?: Registry } = {}): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-env-'));
  const userHome = join(dir, 'home');
  mkdirSync(userHome);
  const clock = fakeClock();
  const rt = createRuntime({ ACRM_HOME: join(dir, 'acrm-home'), HOME: userHome, ...opts.env }, { clock, ids: seededIds(1), ...opts.overrides });
  const registry = opts.registry ?? buildRegistry();
  const ready: Promise<void> = opts.setup === false
    ? Promise.resolve()
    : execute(rt, registry, { command: 'setup', args: { agent_name: 'tester', harness: 'generic', no_link: true }, globals: {}, interface: 'cli' })
      .then((env) => { if (!env.ok) throw new Error(`makeEnv setup failed: ${JSON.stringify(env)}`); });
  ready.catch(() => {});

  const run = async (command: string, args: Record<string, unknown> = {}, globals: Globals = {}): Promise<Envelope> => {
    await ready;
    return execute(rt, registry, { command, args, globals: { as: 'tester', ...globals }, interface: 'cli' });
  };
  return {
    rt, home: rt.paths.home, clock, registry, run,
    async ok(command, args, globals) {
      const env = await run(command, args, globals);
      assert.ok(env.ok, `${command} failed: ${JSON.stringify(env)}`);
      return env.data;
    },
    async cli(argv, stdin = '') {
      await ready;
      let stdout = '';
      let stderr = '';
      const code = await main(argv, rt, { stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; }, readStdin: async () => stdin }, registry);
      return { code, stdout, stderr };
    },
    openRaw: () => openDb(rt),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
