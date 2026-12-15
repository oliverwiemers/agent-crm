import type { DatabaseSync } from 'node:sqlite';
import type { AcrmError } from './errors.ts';
import type { Actor, Globals, Role, Runtime } from './types.ts';
import type { Schema } from './validate.ts';

export interface HandlerCtx {
  rt: Runtime; db: DatabaseSync; fts: boolean; schemaVersion: number; actor: Actor; opId: string; now: string;
  globals: Globals; registry: Registry; newId(prefix: string): string;
}
export interface MetaCtx { rt: Runtime; registry: Registry; globals: Globals }
/**
 * `end`'s result. Either may carry `summary`, stored as the op's result summary in place of the default (`{id}` or `{count}`):
 * for example what the provider answered, or a sign-in's status without the URL or codes that the data holds.
 */
export type StageOutcome = { ok: true; data: unknown; summary?: unknown } | { ok: false; error: AcrmError; summary?: unknown };

export interface CommandDef {
  name: string;                    // one or two lowercase words, e.g. 'setup', 'person add'
  summary: string;
  args: Schema;                    // type 'object', additionalProperties false
  positional?: string[];           // arg names filled from positionals in order
  kind: 'meta' | 'read' | 'write' | 'staged';
  role: Role | 'none';
  bootstrap?: boolean;             // setup only: create the database, run as agt_system, no identity needed
  // Set: run from a terminal only, and this is the command line a person runs there. Every MCP tool refuses it (it has no MCP tool),
  // because it writes files a person controls and makes agents.
  shellOnly?: string;
  // Set (with shellOnly): a person must confirm the command at a terminal. The CLI asks this question there and has the person type back a
  // code it shows; without that (no terminal, another code, any other front end) the pipeline refuses the call. The command runs as the
  // system agent and claims no identity, because it exists for when no agent can prove who it is (a lost key).
  terminalConfirm?(args: any): string;
  sensitive?: boolean;             // requires globals.attestHuman
  requiresReason?: boolean;
  // false: `audit revert` refuses this command's operations (for example agent registration, because agents are never deleted).
  // Sensitive, bootstrap and non-write commands are never revertible whatever this says.
  revertible?: boolean;
  // The hint `audit revert` gives when it refuses a `revertible: false` command: what to do instead.
  notRevertibleHint?: string;
  sends?: boolean;                 // true only on 'email send'
  // `isBatchable` decides: a plain, revertible-by-default write that is not sensitive, bootstrap or sending. true or false here overrides that.
  batchable?: boolean;
  // Logged as "[redacted]" and left out of the idempotency args hash: two calls that differ only in a secret arg count as the same call.
  secretArgs?: string[];
  // A hint for a validation error on one argument (keyed by the argument's name), in place of the generic "run help" hint.
  argHints?: Record<string, string>;
  // true: a call with --idempotency-key is refused with `usage` before anything runs or is stored. For commands whose result must
  // never be replayed or kept in the idempotency table, such as a sign-in whose answer holds a one-time URL, state and code.
  refusesIdempotencyKey?: boolean;
  examples?: string[];
  // Asked with the validated arguments, after the role check. True: the pipeline runs the handler as a read whatever `kind` says (query-only,
  // logged in `access_log`, no operation appended, an idempotency key ignored). `batch --dry-run` uses it.
  readOnlyWhen?(args: any): boolean;
  // What an op logs for this command's args, in place of the default (the declared non-secret args). `batch` uses it to redact its entries' secret args.
  // It must tolerate arguments that failed validation.
  redactArgs?(args: Record<string, unknown>, registry: Registry, failed: boolean): Record<string, unknown>;
  meta?(m: MetaCtx, args: any): unknown | Promise<unknown>;
  handler?(ctx: HandlerCtx, args: any): unknown;
  // Staged contract: `effect` must catch provider errors and return them as a value for `end` to turn into a StageOutcome.
  // A throw from `effect` is treated like a crash: no `end` runs, a failed op is recorded with `parent_op` set to the
  // `begin` op, and the state `begin` wrote stays as it is (an idempotency key stays marked in flight, its outcome unknown).
  // A throw from `end` rolls back its transaction and likewise leaves any idempotency marker in place.
  stages?: {
    begin(ctx: HandlerCtx, args: any): unknown;
    effect(rt: Runtime, begun: any, args: any): Promise<unknown>;
    end(ctx: HandlerCtx, begun: any, effect: any, args: any): StageOutcome;
  };
}

export const ROLE_RANK: Record<Role, number> = { reader: 0, writer: 1, admin: 2 };

/** Whether a command may be one entry of a `batch`: an explicit `batchable` wins; otherwise only plain writes (not sensitive, bootstrap or sending). */
export function isBatchable(def: CommandDef): boolean {
  return def.batchable ?? (def.kind === 'write' && !def.sensitive && !def.bootstrap && !def.sends);
}

export type McpTool = 'acrm_run' | 'acrm_run_sensitive' | 'acrm_send_email';

/**
 * Which MCP tool runs a command, or null for a shell-only command that no tool runs. Sends and sensitive commands each have their own tool,
 * so an agent harness that can only gate by tool name can ask the person about those and allow the rest. The MCP server routes by this,
 * and `help <command>` reports it.
 */
export function mcpToolFor(def: CommandDef): McpTool | null {
  if (def.shellOnly !== undefined) return null;
  return def.sends ? 'acrm_send_email' : def.sensitive ? 'acrm_run_sensitive' : 'acrm_run';
}

export class Registry {
  private readonly byName = new Map<string, CommandDef>();

  constructor(defs: CommandDef[]) {
    for (const def of defs) {
      if (this.byName.has(def.name)) throw new Error(`duplicate command name: ${def.name}`);
      if (def.readOnlyWhen !== undefined && def.handler === undefined) throw new Error(`${def.name} declares readOnlyWhen but has no handler to run as a read`);
      this.byName.set(def.name, def);
    }
  }

  get(name: string): CommandDef | undefined { return this.byName.get(name); }
  list(): CommandDef[] { return [...this.byName.values()]; }
}
