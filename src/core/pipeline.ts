import { keyHash, KEY_FILE_ENV, presentedKey } from './agent-key.ts';
import { checkLimits } from './limits.ts';
import { readScope, scopeError, scopeRefusal } from './scope.ts';
import { appendOp } from './audit.ts';
import type { OpInput } from './audit.ts';
import { openDb } from './db.ts';
import type { Db } from './db.ts';
import { stmt } from './stmt.ts';
import { triggerProblems } from './triggers.ts';
import { collectEvidence } from './evidence.ts';
import { AcrmError } from './errors.ts';
import { line, SETUP_LINE } from './hint.ts';
import { newerHint } from './launcher.ts';
import { getPolicy } from '../commands/policy.ts';
import { DAY_MS } from './clock.ts';
import { canonicalJson, sha256Hex } from './json.ts';
import { unknownCommand } from './suggest.ts';
import { ROLE_RANK } from './registry.ts';
import type { CommandDef, HandlerCtx, Registry } from './registry.ts';
import type { Actor, Envelope, Globals, Invocation, Role, Runtime, SendMode } from './types.ts';
import { cutText, isWellFormed, validate } from './validate.ts';

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const BUSY_HINT = 'retry in a moment';
/** Machine-readable: a busy refusal is told apart from the other conflicts (a duplicate, a record still referenced) by details.busy. */
const BUSY_DETAILS = { busy: true };
const MAX_NAME_CHARS = 100;
const MAX_LOGGED_ARG_NAMES = 50;
const MAX_LOGGED_VALUE_CHARS = 8192;
const MAX_REASON_CHARS = 2000;
const MAX_SESSION_CHARS = 200;
const MAX_IDEMPOTENCY_KEY_CHARS = 200;
const REFUSAL_TEXT_CHARS = 200;
const BUSY_AFTER_EFFECT_HINT = "the effect may already have happened; check the record's state with the matching get command before doing anything again";
const cut = (text: string): string => cutText(text, MAX_NAME_CHARS);

/** What a write gets while the database's triggers differ from the ones this version generates; null when they match. */
export function triggerMismatch(rt: Runtime, raw: Db['raw']): AcrmError | null {
  const problems = triggerProblems(raw);
  if (problems.length === 0) return null;
  return new AcrmError('conflict', 'the database triggers do not match this version of acrm',
    `the database triggers do not match this version of acrm; do not write; restore from backup or upgrade (run \`acrm doctor\` for the list). \`${line('update')}\` is refused as well; to upgrade, ${newerHint(rt)}`,
    { reason: 'trigger_mismatch', problems: problems.slice(0, 20), count: problems.length });
}

/** R11: no operation is appended while the database's triggers differ from the ones this version generates. */
function refuseOnTriggerMismatch(rt: Runtime, raw: Db['raw']): void {
  const err = triggerMismatch(rt, raw);
  if (err !== null) throw err;
}

/** Maps anything thrown (handlers, SQLite, openDb) onto an AcrmError. */
export function toAcrmError(rt: Runtime, e: unknown): AcrmError {
  if (e instanceof AcrmError) return e;
  const err = e as { message?: unknown; errcode?: unknown; stack?: unknown };
  const message = typeof err?.message === 'string' ? err.message : String(e);
  const code = typeof err?.errcode === 'number' ? err.errcode : null;
  if ((code !== null && ((code & 0xff) === SQLITE_BUSY || (code & 0xff) === SQLITE_LOCKED)) || /database is locked|SQLITE_BUSY/.test(message)) {
    return new AcrmError('conflict', 'the database is busy', BUSY_HINT, BUSY_DETAILS);
  }
  if (code === SQLITE_CONSTRAINT_UNIQUE || code === SQLITE_CONSTRAINT_PRIMARYKEY || /UNIQUE constraint failed/.test(message)) {
    return new AcrmError('conflict', message, 'a record with these values already exists; look it up with the matching get or list command');
  }
  if (rt.env.ACRM_DEBUG === '1' && typeof err?.stack === 'string') process.stderr.write(`${err.stack}\n`);
  return new AcrmError('internal', message, 're-run with ACRM_DEBUG=1 to see the stack, then report it');
}

export function errorEnvelope(err: AcrmError, op?: string): Envelope {
  const error: { code: typeof err.code; message: string; hint: string; details?: unknown } = { code: err.code, message: err.message, hint: err.hint };
  if (err.details !== undefined) error.details = err.details;
  return op === undefined ? { ok: false, error } : { ok: false, error, op };
}

function summarize(data: unknown): unknown {
  if (typeof data === 'object' && data !== null) {
    const d = data as { id?: unknown; items?: unknown; results?: unknown };
    if (typeof d.id === 'string') return { id: d.id };
    // A batch: how many entries, and the id each one's result carries (null when it has none), in entry order.
    if (Array.isArray(d.results)) return { count: d.results.length, ids: d.results.map((r: unknown) => (typeof r === 'object' && r !== null && typeof (r as { id?: unknown }).id === 'string' ? (r as { id: string }).id : null)) };
    if (Array.isArray(d.items)) return { count: d.items.length };
  }
  return null;
}

/**
 * What may be stored about the arguments. Before the caller is an identified, enabled agent on a known command, only the names
 * (nothing there has been validated, so values could be anything). Afterwards, declared non-secret values are kept and everything else is redacted.
 */
export function loggableArgs(args: Record<string, unknown>, def: CommandDef | undefined, identified: boolean, failed: boolean, registry: Registry): Record<string, unknown> {
  const input = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {};
  if (!def || !identified) {
    return { _arg_names: Object.keys(input).sort().slice(0, MAX_LOGGED_ARG_NAMES).map(cut) };
  }
  const declared = def.args.properties ?? {};
  const out: Record<string, unknown> = {};
  let undeclared = 0;
  for (const [name, value] of Object.entries(def.redactArgs ? def.redactArgs(input, registry, failed) : input)) {
    if (Object.hasOwn(declared, name)) {
      out[name] = def.secretArgs?.includes(name) ? '[redacted]' : failed ? boundValue(value) : value;
    } else if (failed && undeclared++ >= MAX_LOGGED_ARG_NAMES) {
      continue;
    } else {
      out[failed ? cut(name) : name] = '[redacted]';
    }
  }
  return out;
}

/** Failed and refused ops keep the chain small: one oversize value never reaches it. */
function boundValue(value: unknown): unknown {
  try {
    return canonicalJson(value).length > MAX_LOGGED_VALUE_CHARS ? '[too large]' : value;
  } catch {
    return '[too large]';
  }
}

/** Free text from the caller. Unidentified callers and oversize values are stored cut short. */
function boundedText(text: string | undefined, limit: number, identified: boolean): string | null {
  if (text === undefined) return null;
  return identified && text.length <= limit ? text : cutText(text, REFUSAL_TEXT_CHARS);
}

function project(data: unknown, fields: string[] | undefined): unknown {
  if (!fields || typeof data !== 'object' || data === null || Array.isArray(data)) return data;
  const pick = (v: unknown): unknown => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
    return Object.fromEntries(fields.filter((f) => Object.hasOwn(v, f)).map((f) => [f, (v as Record<string, unknown>)[f]]));
  };
  const obj = data as Record<string, unknown>;
  return Array.isArray(obj.items) ? { ...obj, items: obj.items.map(pick) } : pick(obj);
}

function finish(env: Envelope, fields: string[] | undefined): Envelope {
  return env.ok ? { ...env, data: project(env.data, fields) } : env;
}

interface AgentRow { id: string; name: string; kind: string; role: Role; email_send: SendMode | null; disabled: number; key_hash: string | null; scope: string | null; limits: string | null; external_text: number }

/** Optional reusable DB session (used by the long-lived MCP server to avoid reopening SQLite on every tool call). */
export interface DbSession {
  acquire(create: boolean): Db;
  release(db: Db, failed: boolean): void;
}

/**
 * A call that was refused before it reached a command (a command line that did not parse, an MCP call that did not fit its tool).
 * It is logged through the unknown-command path, so only the argument names are stored, and the envelope carries the op id. A name that is
 * a real command is logged as `usage: <name>`, so the log never shows a command that did not run.
 */
export async function refuse(rt: Runtime, registry: Registry, inv: Invocation, err: AcrmError, session?: DbSession): Promise<Envelope> {
  const command = registry.get(inv.command) ? `usage: ${inv.command}` : inv.command;
  let op: string | undefined;
  try { op = (await execute(rt, registry, { ...inv, command }, session)).op; } catch { /* logging is best effort */ }
  return errorEnvelope(err, op);
}

export async function execute(rt: Runtime, registry: Registry, inv: Invocation, session?: DbSession): Promise<Envelope> {
  const { globals } = inv;
  const def = registry.get(inv.command);
  const evidence = collectEvidence(rt, inv.evidence);
  const hashedArgs = (args: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(args).filter(([name]) => !def?.secretArgs?.includes(name)));
  const claimedName = globals.as ?? rt.env.ACRM_AGENT ?? null;
  let db: Db | null = null;
  let dbFailed = false;
  let actor: Actor | null = null;
  let identified = false;
  let limited: { id: string; name: string; limits: string | null } | null = null;
  let parentOp: string | null = null;

  const acquireDb = (create: boolean): Db => (session ? session.acquire(create) : openDb(rt, { create }));

  const newOpId = (): string => rt.deps.ids.next('op');
  const opInput = (id: string, over: Partial<OpInput>): OpInput => ({
    id, ts: rt.deps.clock.now(), agentId: actor?.id ?? null, agentName: actor?.name ?? (def?.bootstrap || def?.terminalConfirm || claimedName === null ? null : cut(claimedName)), session: boundedText(globals.session, MAX_SESSION_CHARS, identified),
    interface: inv.interface, command: cut(inv.command), args: loggableArgs(inv.args, def, identified, over.ok === false, registry), reason: boundedText(globals.reason, MAX_REASON_CHARS, identified),
    attestHuman: boundedText(globals.attestHuman, MAX_REASON_CHARS, identified), ok: true, errorCode: null, resultSummary: null, parentOp: null, evidence,
    schemaVersion: db!.schemaVersion(), ...over,
  });

  /** One audited transaction: BEGIN IMMEDIATE, fn, COMMIT. Rolls back and rethrows on any failure. */
  const inTx = <T>(opId: string, fn: () => T): T => {
    const conn = db!;
    conn.raw.exec('BEGIN IMMEDIATE');
    try {
      conn.beginOp(opId);
      if (parentOp === null) refuseOnTriggerMismatch(rt, conn.raw);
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

  /**
   * Only a sensitive command or a send is handed the attestation; every other handler sees none, so an ordinary command can never come to depend on one
   * (it is still recorded in the log for every command).
   */
  const handlerGlobals: Globals = def?.sensitive || def?.sends ? globals : withoutAttestation(globals);
  const ctxFor = (opId: string): HandlerCtx => ({
    rt, db: db!.raw, fts: db!.fts, schemaVersion: db!.schemaVersion(), actor: actor!, opId, now: rt.deps.clock.now(), globals: handlerGlobals, registry,
    newId: (prefix) => rt.deps.ids.next(prefix),
  });

  /**
   * Who is calling. With a key in the environment, the key names the agent, and a name given with it must be that agent's (a refusal for another
   * name is logged under the key's owner). Without a key, the name is believed only for an agent that has no key, and only while the policy
   * agents.require_key is off.
   */
  const identify = (raw: Db['raw']): AgentRow => {
    const presented = presentedKey(rt.env);
    // The same words on both front ends (I12).
    const where = 'the environment that runs acrm (for an MCP server, the "env" of its acrm entry, then restart it)';
    if (presented !== null) {
      const owner = stmt(raw, 'SELECT * FROM agents WHERE key_hash = ?').get(keyHash(presented.key)) as AgentRow | undefined;
      if (!owner) {
        throw new AcrmError('permission_denied', `the key in ${presented.source} belongs to no agent`,
          `the key was replaced or revoked; ask the person, then an admin gives this agent a new key with \`${line('key issue', '<name> --out <new file>')}\` and you set ${KEY_FILE_ENV} to that file in ${where}`, { reason: 'unknown_key' });
      }
      if (claimedName !== null && claimedName !== owner.name) {
        actor = { id: owner.id, name: owner.name, kind: owner.kind, role: owner.role, emailSend: owner.email_send, auth: 'key', scope: readScope(owner.scope), externalText: owner.external_text === 1 };
        throw new AcrmError('permission_denied', `the key in ${presented.source} belongs to "${owner.name}", not "${cut(claimedName)}"`,
          `act as "${owner.name}": pass --as ${owner.name}, or leave --as and ACRM_AGENT out. One agent cannot use another agent's name`, { reason: 'key_mismatch', claimed: cut(claimedName) });
      }
      return owner;
    }
    if (claimedName === null) {
      throw new AcrmError('agent_required', 'no agent identity was given', inv.interface === 'mcp'
        ? 'set ACRM_AGENT to a registered agent name in the "env" of the acrm MCP server entry in the agent\'s MCP configuration, then restart the MCP server; `acrm agent list` shows registered names'
        : 'pass --as <name> after the command, or set ACRM_AGENT; `acrm agent list` shows registered names');
    }
    const named = stmt(raw, 'SELECT * FROM agents WHERE name = ?').get(claimedName) as AgentRow | undefined;
    // The same words on both front ends (I12): setup runs only in a terminal, so the hint never points at a tool.
    if (!named) {
      throw new AcrmError('unknown_agent', `no agent named "${cut(claimedName)}"`,
        `use a registered name (\`acrm agent list\` shows them): --as on the command line, ACRM_AGENT in the MCP server entry. To register this agent, ask the person to run \`${SETUP_LINE}\` in a terminal (setup does not run over MCP)`);
    }
    if (named.key_hash !== null) {
      throw new AcrmError('permission_denied', `agent "${named.name}" has a key, and this call presented none`,
        `set ${KEY_FILE_ENV} to the path of ${named.name}'s key file in ${where}; its name alone no longer identifies it`, { reason: 'key_required' });
    }
    if (named.id !== 'agt_system' && getPolicy<boolean>(raw, 'agents.require_key')) {
      throw new AcrmError('permission_denied', `every agent needs a key (the policy agents.require_key is on), and "${named.name}" has none`,
        `ask the person; with their approval an admin gives it one with \`${line('key issue', `${named.name} --out <file>`)}\`, then set ${KEY_FILE_ENV} to that file in ${where}`, { reason: 'key_required' });
    }
    return named;
  };

  /** Failed ops are written after the work is rolled back, in their own transaction. Without a usable database there is nothing to write to. */
  const fail = (e: unknown): Envelope => {
    let err = toAcrmError(rt, e);
    const busy = err.code === 'conflict' && (err.details as { busy?: unknown } | undefined)?.busy === true;
    // After the effect ran, "retry" would be the wrong advice: the outcome is unknown.
    if (busy && parentOp !== null) err = new AcrmError('conflict', 'the database was busy after the effect ran', BUSY_AFTER_EFFECT_HINT, BUSY_DETAILS);
    let op: string | undefined;
    // A busy database is not worth a second busy timeout just to log the refusal, unless an effect already ran.
    if (db && !(busy && parentOp === null)) {
      try {
        const id = newOpId();
        inTx(id, () => appendOp(db!.raw, opInput(id, { ok: false, errorCode: err.code, parentOp, ...refusalSummary(err) })));
        op = id;
      } catch (logError) {
        if (rt.env.ACRM_DEBUG === '1') process.stderr.write(`could not record failed op: ${String(logError)}\n`);
      }
    }
    return errorEnvelope(err, op);
  };

  try {
    if (!def) {
      try { db = acquireDb(false); } catch { db = null; }
      throw unknownCommand(registry, cut(inv.command));
    }

    if (def.kind === 'meta') {
      const checked = validate(def.args, inv.args);
      if (!checked.ok) throw validationError(def, checked.errors);
      return finish({ ok: true, data: await def.meta!({ rt, registry, globals: handlerGlobals }, checked.value) }, globals.fields);
    }

    db = acquireDb(def.bootstrap === true);

    // Setup, and a command a person confirms at a terminal, run as the system agent and claim no identity.
    const asSystem = def.bootstrap === true || def.terminalConfirm !== undefined;
    const row = asSystem
      ? stmt(db.raw, 'SELECT * FROM agents WHERE id = ?').get('agt_system') as AgentRow | undefined
      : identify(db.raw);
    // Only bootstrap commands run as the system agent, and they claim no identity.
    if (!asSystem && row?.id === 'agt_system') throw new AcrmError('permission_denied', 'the system agent is internal and cannot be used as an identity', 'register your own agent with `acrm setup --agent-name <name>` and pass that name with --as');
    if (!row) throw new AcrmError('internal', 'the system agent is missing', 'the database is damaged; run `acrm doctor`');
    actor = { id: row.id, name: row.name, kind: row.kind, role: row.role, emailSend: row.email_send, auth: asSystem ? 'system' : row.key_hash === null ? 'name' : 'key', scope: asSystem ? null : readScope(row.scope), externalText: !asSystem && row.external_text === 1 };
    evidence.auth = actor.auth;
    if (def.terminalConfirm !== undefined) {
      evidence.terminal = inv.terminal ?? 'absent';
      if (inv.terminal !== 'confirmed') {
        throw new AcrmError('permission_denied', inv.terminal === 'declined' ? 'the code typed at the terminal did not match, so nothing was changed' : `"${def.name}" needs a person at a terminal, and this call has none`,
          `only the person can run it: in a terminal window of their own, \`${def.shellOnly}\`, then type the code it shows`, { reason: 'terminal' });
      }
    }
    limited = { id: row.id, name: row.name, limits: row.limits };
    if (row.disabled) throw new AcrmError('agent_disabled', `agent "${row.name}" is disabled`, `ask an admin to enable it with \`${line('agent update', `${row.name} --no-disabled`)}\` once the person approves`);

    identified = true;
    if (globals.reason !== undefined && globals.reason.length > MAX_REASON_CHARS) throw new AcrmError('validation', `reason is longer than ${MAX_REASON_CHARS} characters`, `shorten --reason to at most ${MAX_REASON_CHARS} characters`);
    if (globals.attestHuman !== undefined && globals.attestHuman.length > MAX_REASON_CHARS) throw new AcrmError('validation', `attest-human is longer than ${MAX_REASON_CHARS} characters`, `shorten --attest-human to at most ${MAX_REASON_CHARS} characters`);
    if (globals.session !== undefined && globals.session.length > MAX_SESSION_CHARS) throw new AcrmError('validation', `session is longer than ${MAX_SESSION_CHARS} characters`, `shorten --session to at most ${MAX_SESSION_CHARS} characters`);
    if (globals.idempotencyKey !== undefined && globals.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_CHARS) throw new AcrmError('validation', `idempotency key is longer than ${MAX_IDEMPOTENCY_KEY_CHARS} characters`, `shorten --idempotency-key to at most ${MAX_IDEMPOTENCY_KEY_CHARS} characters`);
    for (const [flag, text] of [['reason', globals.reason], ['attest-human', globals.attestHuman], ['session', globals.session], ['idempotency-key', globals.idempotencyKey]] as const) {
      if (text !== undefined && !isWellFormed(text)) throw new AcrmError('validation', `${flag} is not well-formed Unicode text (it holds a lone surrogate)`, `send --${flag} as valid Unicode text`);
    }
    if (!asSystem && def.role !== 'none' && ROLE_RANK[actor.role] < ROLE_RANK[def.role]) {
      throw new AcrmError('permission_denied', `"${inv.command}" needs the ${def.role} role; "${actor.name}" is a ${actor.role}`, `ask an admin to change the role with \`${line('agent update', `${actor.name} --role ${def.role}`)}\` once the person approves`);
    }
    // The scope is judged on the arguments as sent, so a default the command fills in never counts as given.
    if (!asSystem && actor.scope !== null) {
      const refusal = scopeRefusal(actor.scope, def.name, inv.args);
      if (refusal !== null) throw scopeError(actor.name, def.name, refusal);
    }

    const checked = validate(def.args, inv.args);
    if (!checked.ok) throw validationError(def, checked.errors);
    const args = checked.value as Record<string, unknown>;

    if (def.requiresReason && !globals.reason) throw new AcrmError('reason_required', `"${inv.command}" needs a reason`, 'add --reason "<why>"');
    if (def.sensitive && !globals.attestHuman) throw new AcrmError('attestation_required', `"${inv.command}" needs a human attestation`, 'ask the person, then add --attest-human "<their words>"');

    if (def.refusesIdempotencyKey && globals.idempotencyKey !== undefined) {
      throw new AcrmError('usage', `"${inv.command}" does not take --idempotency-key`, 'its answer (for example a sign-in) cannot be replayed: leave out --idempotency-key and run the command again for a fresh answer');
    }
    const conn = db;
    const asRead = def.kind === 'read' || def.readOnlyWhen?.(args) === true;
    const key = !asRead && (def.kind === 'write' || def.kind === 'staged') ? globals.idempotencyKey : undefined;
    const argsHash = key === undefined ? '' : sha256Hex(canonicalJson(hashedArgs(args)));

    /**
     * Runs inside the transaction that holds the write lock, so a concurrent same-key call cannot slip past it.
     * Returns the stored envelope for a finished identical call, null when the key is free (a marker is inserted
     * for staged commands, whose result is filled in by `end`), and throws for a different call or one still in flight.
     */
    const claimKey = (): Envelope | null => {
      if (key === undefined) return null;
      const stored = stmt(conn.raw, 'SELECT agent_id, command, args_hash, envelope FROM idempotency WHERE key = ?').get(key) as
        { agent_id: string; command: string; args_hash: string; envelope: string | null } | undefined;
      if (!stored) {
        if (def.kind === 'staged') {
          stmt(conn.raw, 'INSERT INTO idempotency(key, agent_id, command, args_hash, envelope, created_at) VALUES (?, ?, ?, ?, NULL, ?)')
            .run(key, actor!.id, inv.command, argsHash, rt.deps.clock.now());
        }
        return null;
      }
      if (stored.agent_id !== actor!.id || stored.command !== inv.command || stored.args_hash !== argsHash) {
        throw new AcrmError('idempotency_conflict', 'this idempotency key was already used for a different command or arguments', 'use a new --idempotency-key, or repeat the original command exactly');
      }
      if (stored.envelope === null) {
        throw new AcrmError('conflict', 'this idempotency key is in use by a call that is still running or whose outcome is unknown',
          "the first call with this key has not finished or its outcome is unknown; check the record's state with the matching get command, then retry with a new --idempotency-key");
      }
      return JSON.parse(stored.envelope) as Envelope;
    };
    const replayOp = (opId: string): void => {
      appendOp(conn.raw, opInput(opId, { resultSummary: { idempotent_replay: true } }));
    };
    const remember = (envelope: Envelope): void => {
      if (key === undefined) return;
      if (def.kind === 'staged') stmt(conn.raw, 'UPDATE idempotency SET envelope = ? WHERE key = ? AND agent_id = ? AND args_hash = ? AND envelope IS NULL')
        .run(JSON.stringify(envelope), key, actor!.id, argsHash);
      else {
        stmt(conn.raw, 'INSERT INTO idempotency(key, agent_id, command, args_hash, envelope, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(key, actor!.id, inv.command, argsHash, JSON.stringify(envelope), rt.deps.clock.now());
      }
    };

    if (asRead) {
      const data = runRead(def, args);
      logRead(data);
      return finish({ ok: true, data }, globals.fields);
    }

    if (def.kind === 'write') {
      const opId = newOpId();
      const done = inTx(opId, (): Envelope => {
        const replay = claimKey();
        if (replay) { replayOp(opId); return replay; }
        const ctx = ctxFor(opId);
        const result = def.handler!(ctx, args);
        // A command that needs the person's words is never stopped by a limit, so an admin can always change one.
        if (!asSystem && !def.sensitive) checkLimits(conn.raw, limited!, ctx.now, opId);
        appendOp(conn.raw, opInput(opId, { resultSummary: summarize(result) }));
        const envelope: Envelope = { ok: true, data: result, op: opId };
        remember(envelope);
        return envelope;
      });
      return finish(done, globals.fields);
    }

    // staged: claim, effect with no transaction open, then record the result.
    const stages = def.stages!;
    const firstId = newOpId();
    const started = inTx(firstId, (): { replay: Envelope } | { begun: unknown } => {
      const replay = claimKey();
      if (replay) { replayOp(firstId); return { replay }; }
      const result = stages.begin(ctxFor(firstId), args);
      appendOp(conn.raw, opInput(firstId, { resultSummary: summarize(result) }));
      return { begun: result };
    });
    if ('replay' in started) return finish(started.replay, globals.fields);
    const begun = started.begun;
    parentOp = firstId;
    const effect = await stages.effect(rt, begun, args);
    const secondId = newOpId();
    const outcome = inTx(secondId, () => {
      const result = stages.end(ctxFor(secondId), begun, effect, args);
      if (result.ok) {
        appendOp(conn.raw, opInput(secondId, { resultSummary: result.summary !== undefined ? result.summary : summarize(result.data), parentOp: firstId }));
        remember({ ok: true, data: result.data, op: secondId });
      } else {
        appendOp(conn.raw, opInput(secondId, { ok: false, errorCode: result.error.code, parentOp: firstId, resultSummary: result.summary ?? null }));
        // Any refusal from `end` frees the key, whatever the effect did (a definite failure, an unknown outcome, a conflict), so the same key can be used again.
        // That is safe because the command's own `begin` check, not the key, is what stops a second delivery: it refuses an email that is sending, sent or unknown.
        if (key !== undefined) conn.raw.prepare('DELETE FROM idempotency WHERE key = ? AND agent_id = ? AND args_hash = ? AND envelope IS NULL').run(key, actor!.id, argsHash);
      }
      return result;
    });
    return outcome.ok
      ? finish({ ok: true, data: outcome.data, op: secondId }, globals.fields)
      : errorEnvelope(outcome.error, secondId);
  } catch (e) {
    if (!(e instanceof AcrmError)) dbFailed = true;
    return fail(e);
  } finally {
    if (db) {
      if (session) session.release(db, dbFailed);
      else db.close();
    }
  }

  function runRead(readDef: CommandDef, args: Record<string, unknown>): unknown {
    const conn = db!;
    // query_only makes "a read cannot write" mechanical, including for tables the audit triggers do not cover.
    conn.raw.exec('PRAGMA query_only = ON; BEGIN');
    try {
      const data = readDef.handler!(ctxFor(''), args);
      conn.raw.exec('COMMIT');
      return data;
    } catch (e) {
      if (conn.raw.isTransaction) conn.raw.exec('ROLLBACK');
      throw e;
    } finally {
      conn.raw.exec('PRAGMA query_only = OFF');
    }
  }

  /** Reads go to access_log, outside the chain, without waiting for a disk sync. */
  function logRead(data: unknown): void {
    const conn = db!.raw;
    const days = getPolicy<number>(conn, 'audit.read_retention_days');
    const now = rt.deps.clock.now();
    conn.exec('PRAGMA synchronous = NORMAL');
    try {
      conn.exec('BEGIN IMMEDIATE');
      stmt(conn, 'INSERT INTO access_log(ts, agent_id, agent_name, session, interface, command, args, result_summary, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(now, actor!.id, actor!.name, globals.session ?? null, inv.interface, inv.command,
          canonicalJson(loggableArgs(inv.args, def, true, false, registry)), canonicalJson(summarize(data)), canonicalJson(evidence));
      stmt(conn, 'DELETE FROM access_log WHERE ts < ?').run(new Date(Date.parse(now) - days * DAY_MS).toISOString());
      conn.exec('COMMIT');
    } catch (e) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw e;
    } finally {
      conn.exec('PRAGMA synchronous = FULL');
    }
  }
}

/** Refusals about who is calling or what its scope allows are logged with their reason (the name claimed, the rule that refused), so `audit log` shows an agent trying another's name or a refused command. */
const LOGGED_REASONS = new Set(['key_required', 'key_mismatch', 'unknown_key', 'key_file_open', 'scope', 'change_limit', 'delete_limit', 'terminal']);
function refusalSummary(err: AcrmError): { resultSummary?: unknown } {
  const details = err.details as { reason?: unknown; claimed?: unknown; rule?: unknown; index?: unknown; limit?: unknown; in_last_hour?: unknown } | undefined;
  if (typeof details?.reason !== 'string' || !LOGGED_REASONS.has(details.reason)) return {};
  return { resultSummary: {
    reason: details.reason,
    ...(typeof details.claimed === 'string' ? { claimed: details.claimed } : {}),
    ...(typeof details.rule === 'string' ? { rule: details.rule } : {}),
    ...(typeof details.index === 'number' ? { index: details.index } : {}),
    ...(typeof details.limit === 'number' ? { limit: details.limit, in_last_hour: details.in_last_hour } : {}),
  } };
}

function withoutAttestation(globals: Globals): Globals {
  const { attestHuman, ...rest } = globals;
  void attestHuman;
  return rest;
}

export function validationError(def: CommandDef, errors: { path: string; message: string }[]): AcrmError {
  const first = errors[0]!;
  const where = first.path === '' ? 'arguments' : first.path;
  return new AcrmError('validation', `${where}: ${first.message}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}`,
    def.argHints?.[first.path] ?? `run \`acrm help ${def.name}\` to see the arguments`, errors);
}
