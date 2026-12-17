import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveRegistryForArgv } from './commands/lazy.ts';
import { AcrmError, exitCodeFor } from './core/errors.ts';
import type { CommandDef, Registry } from './core/registry.ts';
import { LATEST_SCHEMA_VERSION } from './core/schema-meta.ts';
import { COMMAND_WORD, nearest, unknownCommand } from './core/suggest.ts';
import type { Envelope, Globals, Invocation, Runtime } from './core/types.ts';
import type { Schema } from './core/validate.ts';
import { cutText } from './core/validate.ts';
import { VERSION } from './version.ts';

function errorEnvelope(err: AcrmError, op?: string): Envelope {
  const error: { code: typeof err.code; message: string; hint: string; details?: unknown } = { code: err.code, message: err.message, hint: err.hint };
  if (err.details !== undefined) error.details = err.details;
  return op === undefined ? { ok: false, error } : { ok: false, error, op };
}

/** `terminal` is present only when a person can answer: acrm's stdin and stderr are both a terminal. */
export interface Io { stdout(s: string): void; stderr(s: string): void; readStdin(): Promise<string>; terminal?: { ask(question: string): Promise<string> } }

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** A code the person types back, eight letters and digits that cannot be mistaken for one another, such as K7QM-2XPA. */
async function confirmationCode(): Promise<string> {
  const { randomInt } = await import('node:crypto');
  const pick = (): string => CODE_LETTERS[randomInt(CODE_LETTERS.length)]!;
  return `${Array.from({ length: 4 }, pick).join('')}-${Array.from({ length: 4 }, pick).join('')}`;
}

/** For a command a person must confirm: asks on the terminal and checks the code typed back. Never throws. */
async function confirmAtTerminal(def: CommandDef, args: Record<string, unknown>, io: Io): Promise<Invocation['terminal']> {
  if (def.terminalConfirm === undefined) return undefined;
  if (io.terminal === undefined) return 'absent';
  const code = await confirmationCode();
  let answer = '';
  try { answer = await io.terminal.ask(`${def.terminalConfirm(args)}\nType ${code} to go on, or press Enter to stop: `); } catch { /* no answer is a no */ }
  return answer.trim().toUpperCase() === code ? 'confirmed' : 'declined';
}

const GLOBAL_FLAGS = ['as', 'reason', 'session', 'idempotency-key', 'attest-human', 'fields', 'pretty'];
const MAX_STDIN_CHARS = 16 * 1024 * 1024;
const NOT_A_COMMAND = '(none)';
const NUMBER = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

const usage = (message: string, hint: string): AcrmError => new AcrmError('usage', message, hint);
const clip = (text: string): string => (text.length > 60 ? `${cutText(text, 60)}...` : text);
const flagOf = (name: string): string => `--${name.replaceAll('_', '-')}`;

function typesOf(schema: Schema): string[] {
  return schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
}

const hasType = (schema: Schema, type: string): boolean => typesOf(schema).includes(type);

function parseJson(text: string, label: string, hint: string): unknown {
  try { return JSON.parse(text); } catch { throw usage(`${label} is not valid JSON`, hint); }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  const value = parseJson(text, label, `pass one JSON object, for example --json '{"name":"x"}', or --json - to read it from stdin`);
  if (!isObject(value)) throw usage(`${label} must be a JSON object`, `pass one JSON object, for example --json '{"name":"x"}'`);
  return value;
}

/** A boolean flag's value after `=`. A command's own flags also have a --no- form; the global --pretty does not, so its hint names =false. */
function parseBoolean(raw: string, label: string, helpHint: string, negatable = true): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  const off = negatable ? `--no-${label.slice(2)}` : `${label}=false (or leave it out)`;
  throw usage(`${label} takes no value, or true or false after =`, `use ${label} to turn it on and ${off} to turn it off; ${helpHint}`);
}

/** One argument value from the command line, as the type the schema says. A value that does not fit is a usage error. */
function coerce(raw: string, schema: Schema, label: string, helpHint: string): unknown {
  const types = typesOf(schema);
  if (types.length === 0) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (types.includes('null') && raw === 'null') return null;
  const type = types.find((t) => t !== 'null') ?? 'null';
  switch (type) {
    case 'string': return raw;
    case 'integer': {
      const n = Number(raw);
      if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(n)) throw usage(`${label} must be a whole number`, helpHint);
      return n;
    }
    case 'number': {
      const n = Number(raw);
      if (!NUMBER.test(raw) || !Number.isFinite(n)) throw usage(`${label} must be a number`, helpHint);
      return n;
    }
    case 'boolean': return parseBoolean(raw, label, helpHint);
    case 'object': {
      const value = parseJson(raw, label, helpHint);
      if (!isObject(value)) throw usage(`${label} must be a JSON object`, helpHint);
      return value;
    }
    case 'array': {
      const value = parseJson(raw, label, helpHint);
      if (!Array.isArray(value)) throw usage(`${label} must be a JSON array`, helpHint);
      return value;
    }
    default: throw usage(`${label} cannot be given on the command line`, `pass it with --json; ${helpHint}`);
  }
}

/**
 * argv is `<command> [positionals and flags]`. The command is the longest registered name among the first two tokens.
 * A flag takes the next token as its value even when that token starts with `--`; a bare `--` ends the flags.
 * With `--json -` the caller reads stdin and merges it under the explicit flags (`stdinJson`).
 */
export function parseArgv(argv: string[], registry: Registry): { def: CommandDef; args: Record<string, unknown>; globals: Globals; stdinJson: boolean } {
  const first = argv[0];
  if (first === undefined) throw usage('no command given', 'run `acrm help` to list the commands');
  if (first.startsWith('-')) throw usage(`"${clip(first)}" comes before the command`, 'put the command first and flags after it, for example `acrm agent list --as <name>`; run `acrm help` to list the commands');
  if (!COMMAND_WORD.test(first)) throw usage(`"${clip(first)}" is not a command word`, 'the group and verb are separate arguments in lower case, for example `acrm agent list`; run `acrm help` to list the commands');
  const second = argv[1] !== undefined && COMMAND_WORD.test(argv[1]) ? argv[1] : undefined;
  const twoWords = second === undefined ? undefined : registry.get(`${first} ${second}`);
  const def = twoWords ?? registry.get(first);
  if (!def) throw unknownCommand(registry, second === undefined ? first : `${first} ${second}`);
  const rest = argv.slice(twoWords ? 2 : 1);

  const props = def.args.properties ?? {};
  const helpHint = `run \`acrm help ${def.name}\` to see the arguments`;
  const args: Record<string, unknown> = {};
  const globals: Globals = {};
  const seenGlobals = new Set<string>();
  let jsonArgs: Record<string, unknown> = {};
  let jsonSeen = false;
  let stdinJson = false;
  let positionalIndex = 0;
  let flagsEnded = false;

  const assign = (name: string, raw: string): void => {
    const schema = props[name]!;
    const label = flagOf(name);
    if (hasType(schema, 'array')) {
      const items = schema.items ?? {};
      const list = (Array.isArray(args[name]) ? args[name] : []) as unknown[];
      if (hasType(items, 'object')) {
        const value = parseJson(raw, label, helpHint);
        if (Array.isArray(value) && value.every(isObject)) list.push(...value);
        else if (isObject(value)) list.push(value);
        else throw usage(`${label} must be a JSON object or an array of objects`, helpHint);
      } else {
        list.push(coerce(raw, items, label, helpHint));
      }
      args[name] = list;
      return;
    }
    if (Object.hasOwn(args, name)) throw usage(`${label} was given twice`, helpHint);
    args[name] = coerce(raw, schema, label, helpHint);
  };

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!flagsEnded && token === '--') { flagsEnded = true; continue; }
    if (flagsEnded || !token.startsWith('--')) {
      const slot = def.positional?.[positionalIndex++];
      if (slot === undefined) throw usage(`unexpected argument "${clip(token)}"`, `${helpHint}; a boolean flag takes no value: write --flag to turn it on and --no-flag to turn it off`);
      assign(slot, token);
      continue;
    }
    const eq = token.indexOf('=');
    const flagName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const take = (): string => {
      if (inline !== undefined) return inline;
      if (i + 1 >= rest.length) throw usage(`--${flagName} needs a value`, helpHint);
      return rest[++i]!;
    };

    if (flagName === 'json') {
      if (jsonSeen) throw usage('--json was given twice', helpHint);
      jsonSeen = true;
      const value = take();
      if (value === '-') stdinJson = true;
      else jsonArgs = parseJsonObject(value, '--json');
      continue;
    }
    if (GLOBAL_FLAGS.includes(flagName)) {
      if (seenGlobals.has(flagName)) throw usage(`--${flagName} was given twice`, helpHint);
      seenGlobals.add(flagName);
      if (flagName === 'pretty') globals.pretty = inline === undefined ? true : parseBoolean(inline, '--pretty', helpHint, false);
      else if (flagName === 'fields') {
        globals.fields = take().split(',').map((f) => f.trim()).filter((f) => f !== '');
        if (globals.fields.length === 0) throw usage('--fields names no field', 'give a comma-separated list such as --fields id,name, or leave --fields out to get every field');
      }
      else if (flagName === 'as') globals.as = take();
      else if (flagName === 'reason') globals.reason = take();
      else if (flagName === 'session') globals.session = take();
      else if (flagName === 'idempotency-key') globals.idempotencyKey = take();
      else globals.attestHuman = take();
      continue;
    }
    const name = flagName.replaceAll('-', '_');
    const schema = Object.hasOwn(props, name) ? props[name] : undefined;
    if (schema) {
      if (hasType(schema, 'boolean')) {
        if (Object.hasOwn(args, name)) throw usage(`${flagOf(name)} was given twice`, helpHint);
        args[name] = inline === undefined ? true : parseBoolean(inline, flagOf(name), helpHint);
      } else assign(name, take());
      continue;
    }
    const negated = name.startsWith('no_') ? name.slice(3) : undefined;
    if (negated !== undefined && Object.hasOwn(props, negated) && hasType(props[negated]!, 'boolean')) {
      if (inline !== undefined) throw usage(`--${flagName} takes no value`, helpHint);
      if (Object.hasOwn(args, negated)) throw usage(`${flagOf(negated)} was given twice`, helpHint);
      args[negated] = false;
      continue;
    }
    const known = [...Object.keys(props).map((n) => flagOf(n).slice(2)), ...GLOBAL_FLAGS, 'json'];
    const close = nearest(flagName, known);
    throw usage(`unknown flag --${clip(flagName)} for "${def.name}"`, close ? `did you mean --${close}? ${helpHint}` : helpHint);
  }
  return { def, args: { ...jsonArgs, ...args }, globals, stdinJson };
}

/** What can be told about a command line that did not parse: names only, never trusted for anything but the audit log. */
function looseParse(argv: string[]): { command: string; args: Record<string, unknown>; globals: Globals } {
  const words: string[] = [];
  let i = 0;
  while (i < argv.length && words.length < 2 && COMMAND_WORD.test(argv[i]!)) words.push(argv[i++]!);
  const args: Record<string, unknown> = {};
  const globals: Globals = {};
  for (; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--') || token === '--') continue;
    const eq = token.indexOf('=');
    const flagName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (flagName === 'pretty') { globals.pretty = true; continue; }
    const next = argv[i + 1];
    const value = eq !== -1 ? token.slice(eq + 1) : next !== undefined && !next.startsWith('--') ? (i++, next) : '';
    if (flagName === 'as') globals.as = value;
    else if (flagName === 'reason') globals.reason = value;
    else if (flagName === 'session') globals.session = value;
    else if (flagName === 'attest-human') globals.attestHuman = value;
    else if (flagName === 'idempotency-key') globals.idempotencyKey = value;
    else if (flagName === 'fields') globals.fields = [];
    else if (flagName !== '') args[flagName.replaceAll('-', '_')] = true;
  }
  return { command: words.join(' ') || NOT_A_COMMAND, args, globals };
}

interface Outcome { envelope: Envelope; pretty: boolean }

/** A command line that never reached a command. It is logged through the pipeline's refusal path (names only), and the op id is reported. */
async function refuseLine(rt: Runtime, registry: Registry, argv: string[], err: AcrmError): Promise<Outcome> {
  const loose = looseParse(argv);
  const { refuse } = await import('./core/pipeline.ts');
  return { envelope: await refuse(rt, registry, { command: loose.command, args: loose.args, globals: loose.globals, interface: 'cli' }, err), pretty: loose.globals.pretty === true };
}

/**
 * `batch` takes its entries from `--file <path>`, or as lines on stdin when nothing else supplies them. `--json`, `--json -` and `--commands` keep their ordinary meaning.
 * The `file` argument is replaced by the entries it held, so the command itself only ever sees `commands`; with `--run` the file (or stdin) is a CSV and becomes `csv`.
 */
async function batchEntries(args: Record<string, unknown>, stdinJson: boolean, io: Io): Promise<Record<string, unknown>> {
  const { file, ...rest } = args;
  if (file === undefined && (rest.commands !== undefined || rest.csv !== undefined || stdinJson)) return args;
  if (file !== undefined && (rest.commands !== undefined || rest.csv !== undefined || stdinJson)) throw usage('--file cannot be combined with --commands, --csv or --json', 'give the entries one way: --file <path>, lines on stdin, or --json with {"commands":[...]}');
  let text: string;
  try {
    if (file !== undefined && statSync(String(file)).size > MAX_STDIN_CHARS) throw usage('the batch input is too large', `keep it under ${MAX_STDIN_CHARS} characters, or split it into several batches`);
    text = file !== undefined ? readFileSync(String(file), 'utf8') : await io.readStdin();
  } catch (e) {
    if (e instanceof AcrmError) throw e;
    throw usage(file !== undefined ? `could not read the file ${clip(String(file))}` : 'could not read stdin', 'check the path, or pipe one JSON object per line into `acrm batch`');
  }
  if (text.length > MAX_STDIN_CHARS) throw usage('the batch input is too large', `keep it under ${MAX_STDIN_CHARS} characters, or split it into several batches`);
  if (rest.run !== undefined) return { ...rest, csv: text };
  const { parseBatchLines } = await import('./commands/batch.ts');
  return { ...rest, commands: parseBatchLines(text) };
}

async function runCommand(argv: string[], rt: Runtime, io: Io, registry: Registry): Promise<Outcome> {
  let parsed: ReturnType<typeof parseArgv>;
  try { parsed = parseArgv(argv, registry); } catch (e) {
    if (e instanceof AcrmError) return refuseLine(rt, registry, argv, e);
    throw e;
  }
  let args = parsed.args;
  if (parsed.def.name === 'batch') {
    try { args = await batchEntries(args, parsed.stdinJson, io); } catch (e) {
      if (e instanceof AcrmError) return refuseLine(rt, registry, argv, e);
      throw e;
    }
  }
  if (parsed.stdinJson) {
    try {
      let text: string;
      try { text = await io.readStdin(); } catch { throw usage('could not read stdin', 'pass the JSON object inline with --json, or pipe it in with --json -'); }
      if (text.length > MAX_STDIN_CHARS) throw usage('the JSON on stdin is too large', `keep it under ${MAX_STDIN_CHARS} characters`);
      args = { ...parseJsonObject(text, '--json -'), ...args };
    } catch (e) {
      if (e instanceof AcrmError) return refuseLine(rt, registry, argv, e);
      throw e;
    }
  }
  const terminal = await confirmAtTerminal(parsed.def, args, io);
  const { execute } = await import('./core/pipeline.ts');
  const envelope = await execute(rt, registry, { command: parsed.def.name, args, globals: parsed.globals, interface: 'cli', ...(terminal !== undefined ? { terminal } : {}) });
  return { envelope, pretty: parsed.globals.pretty === true };
}

/** Runs one command line. Prints exactly one JSON object and a newline, and returns the exit code. */
export async function main(argv: string[], rt: Runtime, io: Io, registry?: Registry): Promise<number> {
  let outcome: Outcome;
  try {
    outcome = await runCommand(argv, rt, io, registry ?? await resolveRegistryForArgv(argv));
  } catch (e) {
    if (rt.env.ACRM_DEBUG === '1') { try { io.stderr(`${(e as Error)?.stack ?? String(e)}\n`); } catch { /* nothing more to do */ } }
    outcome = { envelope: errorEnvelope(new AcrmError('internal', 'unexpected failure', 're-run with ACRM_DEBUG=1 to see the stack, then report it')), pretty: false };
  }
  let text: string;
  try {
    text = `${JSON.stringify(outcome.envelope, null, outcome.pretty ? 2 : undefined)}\n`;
  } catch {
    outcome = { envelope: errorEnvelope(new AcrmError('internal', 'the result could not be printed', 're-run with ACRM_DEBUG=1 and report it')), pretty: false };
    text = `${JSON.stringify(outcome.envelope)}\n`;
  }
  try { io.stdout(text); } catch { /* a closed pipe must not turn into a crash */ }
  return outcome.envelope.ok ? 0 : exitCodeFor(outcome.envelope.error.code);
}

/** One question on the terminal, written to stderr so that stdout keeps exactly one JSON answer. */
async function askOnTerminal(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return await rl.question(question); } finally { rl.close(); }
}

async function readProcessStdin(): Promise<string> {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > MAX_STDIN_CHARS) break;
  }
  return text;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

/** `acrm mcp`: the MCP server on stdin and stdout. Nothing but protocol lines is ever written to stdout. */
async function runMcp(argv: string[]): Promise<number> {
  if (argv.length > 0) {
    process.stdout.write(`${JSON.stringify(errorEnvelope(usage('acrm mcp takes no arguments', 'set ACRM_AGENT in the MCP server entry instead of passing --as; configure the server as command "acrm" with args ["mcp"]')))}\n`);
    return 2;
  }
  process.stdout.on('error', () => {});
  const [{ serveMcp, streamLines }, { buildRegistry }, { createRuntime }] = await Promise.all([import('./mcp.ts'), import('./commands/index.ts'), import('./core/runtime.ts')]);
  await serveMcp(createRuntime(process.env), buildRegistry(), { lines: streamLines(process.stdin), write: (line) => { process.stdout.write(`${line}\n`); } });
  return 0;
}

if (isEntryPoint()) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === 'version') {
    process.stdout.on('error', () => {});
    try { process.stdout.write(`${JSON.stringify({ ok: true, data: { version: VERSION, node: process.version, schema_version: LATEST_SCHEMA_VERSION } })}\n`); } catch { /* closed pipe */ }
    process.exitCode = 0;
  } else if (argv[0] === 'mcp') {
    process.exitCode = await runMcp(argv.slice(1));
  } else {
    // A reader that went away (`acrm ... | head`) is not a failure of the command: the write is dropped and the exit code stays the command's own.
    process.stdout.on('error', () => {});
    const { createRuntime } = await import('./core/runtime.ts');
    const io: Io = {
      stdout: (s) => { process.stdout.write(s); }, stderr: (s) => { process.stderr.write(s); }, readStdin: readProcessStdin,
      ...(process.stdin.isTTY && process.stderr.isTTY ? { terminal: { ask: askOnTerminal } } : {}),
    };
    process.exitCode = await main(argv, createRuntime(process.env), io);
  }
}
