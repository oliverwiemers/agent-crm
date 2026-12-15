import { AcrmError } from '../core/errors.ts';
import { loggableArgs, toAcrmError, triggerMismatch, validationError } from '../core/pipeline.ts';
import { ROLE_RANK, isBatchable } from '../core/registry.ts';
import type { CommandDef, Registry } from '../core/registry.ts';
import { nearest } from '../core/suggest.ts';
import type { Actor } from '../core/types.ts';
import { scopeError, scopeRefusal } from '../core/scope.ts';
import { cutText, validate } from '../core/validate.ts';
import { commandLine, line } from '../core/hint.ts';

export const MAX_BATCH_ENTRIES = 1000;
const LINE_HINT = 'give one JSON object per line, for example {"command":"person add","args":{"name":"Ada"}}';

interface Entry { command: string; args: Record<string, unknown> }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The same error with `index` (the entry's position, from 0) added to its details. */
function atIndex(e: AcrmError, index: number): AcrmError {
  const details = isObject(e.details) ? { ...e.details, index } : e.details === undefined ? { index } : { index, errors: e.details };
  return new AcrmError(e.code, e.message, e.hint, details);
}

/** Why a known command cannot be an entry, and what to do instead. */
function notBatchable(def: CommandDef): AcrmError {
  if (def.sends) return new AcrmError('usage', `"${def.name}" sends email and cannot be part of a batch`, `send with \`${line('email send', '<id>')}\` (the MCP tool acrm_send_email), one email at a time, after the person has approved it`);
  if (def.name === 'batch') return new AcrmError('usage', 'a batch cannot contain a batch', 'put the entries of the inner batch into the outer one');
  if (def.kind !== 'write') return new AcrmError('usage', `"${def.name}" does not change anything, so it does not belong in a batch`, `run it on its own: \`${commandLine(def)}\``);
  return new AcrmError('usage', `"${def.name}" cannot be part of a batch`, `run it on its own: \`acrm help ${def.name}\` shows how; a batch takes plain writes such as \`person add\` and \`company upsert\``);
}

const batch: CommandDef = {
  name: 'batch', kind: 'write', role: 'writer', batchable: false,
  summary: `Run up to ${MAX_BATCH_ENTRIES} write commands as one operation, all or nothing; one --reason serves every entry. With --dry-run it checks every entry, lists every bad entry by its index (counted from 0, blank lines skipped) and changes nothing; a line that is not JSON stops it at that line, and a database whose triggers do not match adds one error with index null, the refusal the real batch would get. Not allowed in a batch: sending, sensitive, account and setup commands, reads, and batch itself`,
  args: {
    type: 'object', additionalProperties: false, required: ['commands'],
    properties: {
      commands: {
        type: 'array', minItems: 1, maxItems: MAX_BATCH_ENTRIES, description: 'the entries, run in order',
        items: {
          type: 'object', additionalProperties: false, required: ['command'],
          properties: {
            command: { type: 'string', minLength: 1, maxLength: 100, description: 'a batchable command name, for example "person upsert"' },
            args: { type: 'object', default: {}, description: 'that command\'s arguments, as `acrm help <command>` shows them' },
          },
        },
      },
      dry_run: { type: 'boolean', description: 'check every entry and report every error, change nothing and run no entry; needs the same role as a real batch' },
      file: { type: 'string', maxLength: 4096, description: 'command line only: a file of JSON lines, one {"command","args"} object per line (the same lines can be piped on stdin)' },
    },
  },
  readOnlyWhen: (args) => args.dry_run === true,
  examples: [
    'acrm batch --file people.jsonl --dry-run --as me',
    'acrm batch --file people.jsonl --reason "import from the spreadsheet" --as me',
    `echo '{"command":"person upsert","args":{"email":"ada@example.com","name":"Ada"}}' | acrm batch --as me`,
    `echo '{"commands":[{"command":"person add","args":{"name":"Ada"}}]}' | acrm batch --json - --as me`,
  ],
  // Each entry is logged by the same rule as a command run on its own (`loggableArgs`): declared non-secret args kept, secret and undeclared ones
  // redacted, an unknown command's arg names only, and on a failure oversize values bounded.
  redactArgs(args, registry, failed) {
    if (!Array.isArray(args.commands)) return args;
    const commands = args.commands.map((entry: unknown): unknown => {
      if (!isObject(entry)) return '[invalid entry]';
      const def = typeof entry.command === 'string' ? registry.get(entry.command) : undefined;
      return { command: typeof entry.command === 'string' ? cutText(entry.command, 100) : '[invalid]', args: loggableArgs(isObject(entry.args) ? entry.args : {}, def, true, failed, registry) };
    });
    return { ...args, commands };
  },
  handler(ctx, args) {
    if (args.file !== undefined) throw new AcrmError('usage', '"file" is read by the command line only', 'put the entries in "commands", or run `acrm batch --file <path>` from the command line');
    const entries = args.commands as Entry[];

    if (args.dry_run === true) {
      const errors: { index: number | null; code: string; message: string; hint: string; details?: unknown }[] = [];
      // The real batch would be refused before any entry ran: say so first, with the same words, under no index.
      const mismatch = triggerMismatch(ctx.rt, ctx.db);
      if (mismatch !== null) errors.push({ index: null, code: mismatch.code, message: mismatch.message, hint: mismatch.hint, details: { reason: 'trigger_mismatch' } });
      entries.forEach((entry, index) => {
        try { checkEntry(ctx.registry, ctx.actor, ctx.globals.reason, entry); } catch (e) {
          if (!(e instanceof AcrmError)) throw e;
          errors.push({ index, code: e.code, message: e.message, hint: e.hint, ...(e.details === undefined ? {} : { details: e.details }) });
        }
      });
      return {
        dry_run: true, ok: errors.length === 0, entries: entries.length, errors,
        note: 'only the arguments were checked and no entry ran; a conflict with an existing record shows in the real run, which writes nothing when it fails',
      };
    }

    // Every entry is checked before any handler runs, so a refused batch has done no work.
    const plan = entries.map((entry, index): { def: CommandDef; args: unknown } => {
      try { return checkEntry(ctx.registry, ctx.actor, ctx.globals.reason, entry); } catch (e) {
        throw e instanceof AcrmError ? atIndex(e, index) : e;
      }
    });

    // One operation holds all of them: a failure anywhere rolls the whole operation back.
    const results = plan.map(({ def, args: entryArgs }, index) => {
      try { return def.handler!(ctx, entryArgs); } catch (e) {
        throw atIndex(toAcrmError(ctx.rt, e), index);
      }
    });
    return { results };
  },
};

function checkEntry(registry: Registry, actor: Actor, reason: string | undefined, entry: Entry): { def: CommandDef; args: unknown } {
  const role = actor.role;
  const def = registry.get(entry.command);
  if (def === undefined) {
    const close = nearest(entry.command, registry.list().filter(isBatchable).map((d) => d.name));
    throw new AcrmError('usage', `unknown command: ${cutText(entry.command, 60)}`, close ? `did you mean "${close}"? \`acrm help\` lists the commands` : 'run `acrm help` to list the commands');
  }
  if (!isBatchable(def)) throw notBatchable(def);
  if (def.role !== 'none' && ROLE_RANK[role] < ROLE_RANK[def.role]) {
    throw new AcrmError('permission_denied', `"${def.name}" needs the ${def.role} role; you are a ${role}`, `ask an admin to change the role with \`${line('agent update', '<name> --role <role>')}\` once the person approves`);
  }
  // Each entry answers to the agent's scope exactly as the command run on its own would.
  if (actor.scope !== null) {
    const refusal = scopeRefusal(actor.scope, def.name, entry.args);
    if (refusal !== null) throw scopeError(actor.name, def.name, refusal);
  }
  const checked = validate(def.args, entry.args);
  if (!checked.ok) throw validationError(def, checked.errors);
  if (def.requiresReason && !reason) throw new AcrmError('reason_required', `"${def.name}" needs a reason`, 'add --reason "<why>" to the batch; it serves every entry');
  return { def, args: checked.value };
}

/** Command-line input for `batch`: one JSON object per line, blank lines skipped. A line that is not valid JSON, or not an object, is a usage error naming its number. */
export function parseBatchLines(text: string): Entry[] {
  const entries: Entry[] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new AcrmError('usage', `line ${i + 1} is not valid JSON`, LINE_HINT); }
    if (!isObject(value)) throw new AcrmError('usage', `line ${i + 1} is not a JSON object`, LINE_HINT);
    entries.push(value as unknown as Entry);
  }
  return entries;
}

export const batchCommands: CommandDef[] = [batch];
