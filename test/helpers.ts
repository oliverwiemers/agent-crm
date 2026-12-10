import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { main } from '../src/cli.ts';
import { buildRegistry } from '../src/commands/index.ts';
import { appendOp } from '../src/core/audit.ts';
import { ungatedLines } from './hint-lines.ts';
import type { OpInput } from '../src/core/audit.ts';
import type { Clock } from '../src/core/clock.ts';
import { openDb } from '../src/core/db.ts';
import type { Db } from '../src/core/db.ts';
import { seededIds } from '../src/core/ids.ts';
import { execute } from '../src/core/pipeline.ts';
import type { Registry } from '../src/core/registry.ts';
import { serveMcp } from '../src/mcp.ts';
import { createRuntime } from '../src/core/runtime.ts';
import type { AccountRow, Deps, Envelope, Globals, MailGateway, OutboundMessage, Runtime, SendResult } from '../src/core/types.ts';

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

  // Every answer a test gets through run, ok or cli is read for command lines that name a sensitive command or a send without its flags.
  const gated = (answer: unknown, label: string): void => {
    const problems = ungatedLines(answer, registry.list());
    assert.deepEqual(problems, [], `${label}: a hint names a gated command without its flags`);
  };
  const run = async (command: string, args: Record<string, unknown> = {}, globals: Globals = {}): Promise<Envelope> => {
    await ready;
    const answer = await execute(rt, registry, { command, args, globals: { as: 'tester', ...globals }, interface: 'cli' });
    gated(answer, command);
    return answer;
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
      try { gated(JSON.parse(stdout), argv.join(' ')); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
      return { code, stdout, stderr };
    },
    openRaw: () => openDb(rt),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * A scripted mail gateway. Each call takes the next script entry: a result, an Error to throw, or 'hang' (no answer until the outbox aborts
 * the call's signal, then `unknown`). Once the script is used up every call is accepted. `onDeliver` runs synchronously at the moment of each
 * call, before the script is read. `signals` holds each call's AbortSignal, so a test can see that the outbox aborted it.
 */
export function fakeMail(script: Array<SendResult | Error | 'hang'> = [], hooks: { onDeliver?(account: AccountRow, msg: OutboundMessage): void } = {}): MailGateway & { calls: OutboundMessage[]; signals: AbortSignal[] } {
  const calls: OutboundMessage[] = [];
  const signals: AbortSignal[] = [];
  const queue = [...script];
  return {
    calls,
    signals,
    async deliver(_rt, account, msg, signal) {
      calls.push(structuredClone(msg));
      signals.push(signal);
      hooks.onDeliver?.(account, msg);
      const next = queue.shift();
      if (next === 'hang') {
        return new Promise<SendResult>((resolve) => {
          const settle = (): void => resolve({ kind: 'unknown', message: 'aborted by the outbox' });
          if (signal.aborted) settle(); else signal.addEventListener('abort', settle, { once: true });
        });
      }
      if (next instanceof Error) throw next;
      return next ?? { kind: 'sent', providerMessageId: `pm_${calls.length}`, threadId: `th_${calls.length}` };
    },
  };
}

export interface FetchCall { url: string; method: string; headers: Record<string, string>; body: string; signal: AbortSignal | null }
export type FetchReply = Response | Error | { status?: number; json?: unknown; text?: string };

/**
 * A recording `fetch`. The handler answers each call with a Response, a plain {status, json|text} description, or an Error to reject with.
 * Every call is kept in `calls` (url, method, lower-cased headers, body text, signal).
 */
export function fakeFetch(handler: (call: FetchCall, index: number) => FetchReply | Promise<FetchReply>): typeof fetch & { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const f = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
    const call: FetchCall = { url: String(input), method: init.method ?? 'GET', headers, body: typeof init.body === 'string' ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : '', signal: init.signal ?? null };
    calls.push(call);
    const reply = await handler(call, calls.length - 1);
    if (reply instanceof Error) throw reply;
    if (reply instanceof Response) return reply;
    const status = reply.status ?? 200;
    const body = reply.json !== undefined ? JSON.stringify(reply.json) : reply.text ?? null;
    return new Response([204, 205, 304].includes(status) ? null : body, { status, headers: reply.json !== undefined ? { 'content-type': 'application/json' } : {} });
  };
  return Object.assign(f as typeof fetch, { calls });
}

/** A fetch rejection the way Node reports one: a TypeError whose cause carries the system error code. */
export function networkError(code: string): Error {
  return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ${code}`), { code }) });
}

/** An unsigned JWT with the given claims, the shape of an id_token. */
export function idToken(claims: Record<string, unknown>): string {
  const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.c2lnbmF0dXJl`;
}

/** Inserts a connected email account through a write op and returns its id. The first account is the default. */
export async function addAccount(env: TestEnv, provider: 'gmail' | 'outlook' = 'gmail', address = 'me@example.com'): Promise<string> {
  await env.ok('agent whoami'); // setup has finished
  const db = env.openRaw();
  try {
    return withOp(env.rt, db, () => {
      const id = env.rt.deps.ids.next('acct');
      const first = (db.raw.prepare('SELECT COUNT(*) AS n FROM email_accounts WHERE is_default = 1').get() as { n: number }).n === 0;
      const now = env.clock.now();
      db.raw.prepare('INSERT INTO email_accounts(id, provider, address, client_id, tenant, is_default, status, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)')
        .run(id, provider, address, 'client-id', first ? 1 : 0, 'connected', now, now);
      return id;
    }).result;
  } finally { db.close(); }
}

export interface McpSession {
  /** Raw lines the server wrote, in order. */
  out: string[];
  /** Feeds one line (an object is sent as JSON). */
  send(message: unknown): void;
  /** Sends a request and waits for the answer with the same id. */
  request(method: string, params?: unknown, id?: string | number): Promise<any>;
  /** Waits until `out` holds at least `n` lines. */
  waitForLines(n: number): Promise<void>;
  /** Closes stdin and waits for the server to finish. */
  end(): Promise<void>;
}

/** An in-process MCP server on the environment's runtime, fed through an async line queue. */
export function mcpSession(env: TestEnv): McpSession {
  const queue: string[] = [];
  const waiters: Array<() => void> = [];
  let closed = false;
  const wakeAll = (): void => { for (const w of waiters.splice(0)) w(); };
  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      const next = queue.shift();
      if (next !== undefined) { yield next; continue; }
      if (closed) return;
      await new Promise<void>((resolve) => { waiters.push(resolve); });
    }
  }
  const out: string[] = [];
  const outWaiters: Array<() => void> = [];
  const finished = serveMcp(env.rt, env.registry, { lines: lines(), write: (line) => { out.push(line); for (const w of outWaiters.splice(0)) w(); } });
  let nextId = 1;
  const waitForLines = async (n: number): Promise<void> => {
    while (out.length < n) await new Promise<void>((resolve) => { outWaiters.push(resolve); });
  };
  const send = (message: unknown): void => { queue.push(typeof message === 'string' ? message : JSON.stringify(message)); wakeAll(); };
  return {
    out, send, waitForLines,
    async request(method, params, id = nextId++) {
      const before = out.length;
      send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      await waitForLines(before + 1);
      const reply = JSON.parse(out[before]!);
      assert.equal(reply.id, id);
      // The tool answers are envelopes inside content text; they and the server's instructions are read for ungated command lines.
      const shown = { ...reply, result: { ...reply.result, content: (reply.result?.content ?? []).map((c: { text?: string }) => { try { return JSON.parse(c.text ?? ''); } catch { return c; } }) } };
      assert.deepEqual(ungatedLines(shown, env.registry.list()), [], `MCP ${method}: a hint names a gated command without its flags`);
      return reply;
    },
    async end() { closed = true; wakeAll(); await finished; },
  };
}
