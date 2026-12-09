import { appendOp } from './audit.ts';
import type { OpInput } from './audit.ts';
import { openDb } from './db.ts';
import type { Db } from './db.ts';
import { collectEvidence } from './evidence.ts';
import { AcrmError } from './errors.ts';
import { canonicalJson, sha256Hex } from './json.ts';
import type { CommandDef, HandlerCtx, Registry } from './registry.ts';
import type { Actor, Envelope, Invocation, Role, Runtime, SendMode } from './types.ts';
import { validate } from './validate.ts';

const ROLE_RANK: Record<Role, number> = { reader: 0, writer: 1, admin: 2 };
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const DEFAULT_READ_RETENTION_DAYS = 90;

/** Maps anything thrown (handlers, SQLite, openDb) onto an AcrmError. */
function toAcrmError(rt: Runtime, e: unknown): AcrmError {
  if (e instanceof AcrmError) return e;
  const err = e as { message?: unknown; errcode?: unknown; stack?: unknown };
  const message = typeof err?.message === 'string' ? err.message : String(e);
  const code = typeof err?.errcode === 'number' ? err.errcode : null;
  if ((code !== null && ((code & 0xff) === SQLITE_BUSY || (code & 0xff) === SQLITE_LOCKED)) || /database is locked|SQLITE_BUSY/.test(message)) {
    return new AcrmError('conflict', 'the database is busy', 'retry in a moment');
  }
  if (code === SQLITE_CONSTRAINT_UNIQUE || code === SQLITE_CONSTRAINT_PRIMARYKEY || /UNIQUE constraint failed/.test(message)) {
    return new AcrmError('conflict', message, 'a record with these values already exists; look it up with the matching get or list command');
  }
  if (rt.env.ACRM_DEBUG === '1' && typeof err?.stack === 'string') process.stderr.write(`${err.stack}\n`);
  return new AcrmError('internal', message, 're-run with ACRM_DEBUG=1 to see the stack, then report it');
}

function errorEnvelope(err: AcrmError, op?: string): Envelope {
  const error: { code: typeof err.code; message: string; hint: string; details?: unknown } = { code: err.code, message: err.message, hint: err.hint };
  if (err.details !== undefined) error.details = err.details;
  return op === undefined ? { ok: false, error } : { ok: false, error, op };
}

function summarize(data: unknown): unknown {
  if (typeof data === 'object' && data !== null) {
    const d = data as { id?: unknown; items?: unknown };
    if (typeof d.id === 'string') return { id: d.id };
    if (Array.isArray(d.items)) return { count: d.items.length };
  }
  return null;
}

function redact(args: Record<string, unknown>, secretArgs: string[] | undefined): Record<string, unknown> {
  if (!secretArgs?.length || typeof args !== 'object' || args === null) return args;
  const out = { ...args };
  for (const name of secretArgs) if (name in out) out[name] = '[redacted]';
  return out;
}

function project(data: unknown, fields: string[] | undefined): unknown {
  if (!fields || typeof data !== 'object' || data === null || Array.isArray(data)) return data;
  const pick = (v: unknown): unknown => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
    return Object.fromEntries(fields.filter((f) => f in v).map((f) => [f, (v as Record<string, unknown>)[f]]));
  };
  const obj = data as Record<string, unknown>;
  return Array.isArray(obj.items) ? { ...obj, items: obj.items.map(pick) } : pick(obj);
}

function finish(env: Envelope, fields: string[] | undefined): Envelope {
  return env.ok ? { ...env, data: project(env.data, fields) } : env;
}

interface AgentRow { id: string; name: string; kind: string; role: Role; email_send: SendMode | null; disabled: number }

export async function execute(rt: Runtime, registry: Registry, inv: Invocation): Promise<Envelope> {
  const { globals } = inv;
  const def = registry.get(inv.command);
  const evidence = collectEvidence(rt, inv.evidence);
  const claimedName = globals.as ?? rt.env.ACRM_AGENT ?? null;
  let db: Db | null = null;
  let actor: Actor | null = null;
  let parentOp: string | null = null;

  const newOpId = (): string => rt.deps.ids.next('op');
  const opInput = (id: string, over: Partial<OpInput>): OpInput => ({
    id, ts: rt.deps.clock.now(), agentId: actor?.id ?? null, agentName: actor?.name ?? (def?.bootstrap ? null : claimedName), session: globals.session ?? null,
    interface: inv.interface, command: inv.command, args: redact(inv.args, def?.secretArgs), reason: globals.reason ?? null,
    attestHuman: globals.attestHuman ?? null, ok: true, errorCode: null, resultSummary: null, parentOp: null, evidence,
    schemaVersion: db!.schemaVersion(), ...over,
  });

  /** One audited transaction: BEGIN IMMEDIATE, fn, COMMIT. Rolls back and rethrows on any failure. */
  const inTx = <T>(opId: string, fn: () => T): T => {
    const conn = db!;
    conn.raw.exec('BEGIN IMMEDIATE');
    try {
      conn.beginOp(opId);
      const result = fn();
      conn.raw.exec('COMMIT');
      return result;
    } catch (e) {
      if (conn.raw.isTransaction) conn.raw.exec('ROLLBACK');
      throw e;
    } finally {
      conn.endOp();
    }
  };

  const ctxFor = (opId: string): HandlerCtx => ({
    rt, db: db!.raw, fts: db!.fts, schemaVersion: db!.schemaVersion(), actor: actor!, opId, now: rt.deps.clock.now(), globals, registry,
    newId: (prefix) => rt.deps.ids.next(prefix),
  });

  /** Failed ops are written after the work is rolled back, in their own transaction. Without a usable database there is nothing to write to. */
  const fail = (e: unknown): Envelope => {
    const err = toAcrmError(rt, e);
    let op: string | undefined;
    if (db) {
      try {
        const id = newOpId();
        inTx(id, () => appendOp(db!.raw, opInput(id, { ok: false, errorCode: err.code, parentOp })));
        op = id;
      } catch (logError) {
        if (rt.env.ACRM_DEBUG === '1') process.stderr.write(`could not record failed op: ${String(logError)}\n`);
      }
    }
    return errorEnvelope(err, op);
  };

  try {
    if (!def) {
      try { db = openDb(rt); } catch { db = null; }
      throw new AcrmError('usage', `unknown command: ${inv.command}`, 'run `acrm help` to list the commands');
    }

    if (def.kind === 'meta') {
      const checked = validate(def.args, inv.args);
      if (!checked.ok) throw validationError(def, checked.errors);
      return finish({ ok: true, data: await def.meta!({ rt, registry, globals }, checked.value) }, globals.fields);
    }

    db = openDb(rt, { create: def.bootstrap === true });

    const row = def.bootstrap
      ? db.raw.prepare('SELECT * FROM agents WHERE id = ?').get('agt_system') as AgentRow | undefined
      : claimedName === null ? undefined : db.raw.prepare('SELECT * FROM agents WHERE name = ?').get(claimedName) as AgentRow | undefined;
    if (!def.bootstrap) {
      if (claimedName === null) throw new AcrmError('agent_required', 'no agent identity was given', 'pass --as <name> after the command, or set ACRM_AGENT; `acrm agent list` shows registered names');
      if (!row) throw new AcrmError('unknown_agent', `no agent named "${claimedName}"`, 'use a registered name; `acrm agent list` shows them, `acrm agent register` adds one');
    }
    if (!row) throw new AcrmError('internal', 'the system agent is missing', 'the database is damaged; run `acrm doctor`');
    actor = { id: row.id, name: row.name, kind: row.kind, role: row.role, emailSend: row.email_send };
    if (row.disabled) throw new AcrmError('agent_disabled', `agent "${row.name}" is disabled`, 'ask an admin to run `acrm agent update` to enable it');

    if (!def.bootstrap && def.role !== 'none' && ROLE_RANK[actor.role] < ROLE_RANK[def.role]) {
      throw new AcrmError('permission_denied', `"${inv.command}" needs the ${def.role} role; "${actor.name}" is a ${actor.role}`, 'ask an admin to change the role with `acrm agent update`');
    }

    const checked = validate(def.args, inv.args);
    if (!checked.ok) throw validationError(def, checked.errors);
    const args = checked.value as Record<string, unknown>;

    if (def.requiresReason && !globals.reason) throw new AcrmError('reason_required', `"${inv.command}" needs a reason`, 'add --reason "<why>"');
    if (def.sensitive && !globals.attestHuman) throw new AcrmError('attestation_required', `"${inv.command}" needs a human attestation`, 'ask the person, then add --attest-human "<their words>"');

    const conn = db;
    const key = def.kind === 'write' || def.kind === 'staged' ? globals.idempotencyKey : undefined;
    const argsHash = sha256Hex(canonicalJson(args));
    if (key !== undefined) {
      const stored = conn.raw.prepare('SELECT agent_id, command, args_hash, envelope FROM idempotency WHERE key = ?').get(key) as
        { agent_id: string; command: string; args_hash: string; envelope: string } | undefined;
      if (stored) {
        if (stored.agent_id !== actor.id || stored.command !== inv.command || stored.args_hash !== argsHash) {
          throw new AcrmError('idempotency_conflict', `idempotency key "${key}" was already used for a different command or arguments`, 'use a new --idempotency-key, or repeat the original command exactly');
        }
        const id = newOpId();
        inTx(id, () => appendOp(conn.raw, opInput(id, { resultSummary: { idempotent_replay: true } })));
        return finish(JSON.parse(stored.envelope) as Envelope, globals.fields);
      }
    }
    const remember = (envelope: Envelope): void => {
      if (key === undefined) return;
      conn.raw.prepare('INSERT INTO idempotency(key, agent_id, command, args_hash, envelope, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(key, actor!.id, inv.command, argsHash, JSON.stringify(envelope), rt.deps.clock.now());
    };

    if (def.kind === 'read') {
      const data = runRead(def, args);
      logRead(data);
      return finish({ ok: true, data }, globals.fields);
    }

    if (def.kind === 'write') {
      const opId = newOpId();
      const data = inTx(opId, () => {
        const result = def.handler!(ctxFor(opId), args);
        appendOp(conn.raw, opInput(opId, { resultSummary: summarize(result) }));
        remember({ ok: true, data: result, op: opId });
        return result;
      });
      return finish({ ok: true, data, op: opId }, globals.fields);
    }

    // staged: claim, effect with no transaction open, then record the result.
    const stages = def.stages!;
    const firstId = newOpId();
    const begun = inTx(firstId, () => {
      const result = stages.begin(ctxFor(firstId), args);
      appendOp(conn.raw, opInput(firstId, { resultSummary: summarize(result) }));
      return result;
    });
    parentOp = firstId;
    const effect = await stages.effect(rt, begun, args);
    const secondId = newOpId();
    const outcome = inTx(secondId, () => {
      const result = stages.end(ctxFor(secondId), begun, effect, args);
      if (result.ok) {
        appendOp(conn.raw, opInput(secondId, { resultSummary: summarize(result.data), parentOp: firstId }));
        remember({ ok: true, data: result.data, op: secondId });
      } else {
        appendOp(conn.raw, opInput(secondId, { ok: false, errorCode: result.error.code, parentOp: firstId }));
      }
      return result;
    });
    return outcome.ok
      ? finish({ ok: true, data: outcome.data, op: secondId }, globals.fields)
      : errorEnvelope(outcome.error, secondId);
  } catch (e) {
    return fail(e);
  } finally {
    db?.close();
  }

  function runRead(readDef: CommandDef, args: Record<string, unknown>): unknown {
    const conn = db!;
    conn.raw.exec('BEGIN');
    try {
      const data = readDef.handler!(ctxFor(''), args);
      conn.raw.exec('COMMIT');
      return data;
    } catch (e) {
      if (conn.raw.isTransaction) conn.raw.exec('ROLLBACK');
      throw e;
    }
  }

  /** Reads go to access_log, outside the chain, without waiting for a disk sync. */
  function logRead(data: unknown): void {
    const conn = db!.raw;
    const days = retentionDays(conn);
    const now = rt.deps.clock.now();
    conn.exec('PRAGMA synchronous = NORMAL');
    try {
      conn.prepare('INSERT INTO access_log(ts, agent_id, agent_name, session, interface, command, args, result_summary, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(now, actor!.id, actor!.name, globals.session ?? null, inv.interface, inv.command,
          canonicalJson(redact(inv.args, def?.secretArgs)), canonicalJson(summarize(data)), canonicalJson(evidence));
      conn.prepare('DELETE FROM access_log WHERE ts < ?').run(new Date(Date.parse(now) - days * 86_400_000).toISOString());
    } finally {
      conn.exec('PRAGMA synchronous = FULL');
    }
  }
}

function retentionDays(conn: Db['raw']): number {
  const row = conn.prepare("SELECT value FROM policy WHERE id = 'audit.read_retention_days'").get() as { value: string } | undefined;
  const n = row ? Number(JSON.parse(row.value)) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_READ_RETENTION_DAYS;
}

function validationError(def: CommandDef, errors: { path: string; message: string }[]): AcrmError {
  const first = errors[0]!;
  const where = first.path === '' ? 'arguments' : first.path;
  return new AcrmError('validation', `${where}: ${first.message}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}`,
    `run \`acrm help ${def.name}\` to see the arguments`, errors);
}
