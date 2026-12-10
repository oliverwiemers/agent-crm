import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, parseArgv } from '../src/cli.ts';
import { buildRegistry } from '../src/commands/index.ts';
import { AcrmError } from '../src/core/errors.ts';
import { Registry } from '../src/core/registry.ts';
import type { CommandDef } from '../src/core/registry.ts';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const echo: CommandDef = {
  name: 't echo', summary: 'returns its args', kind: 'read', role: 'reader', positional: ['id'],
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      id: { type: 'string' }, s: { type: 'string' }, n: { type: 'integer' }, f: { type: 'number' }, b: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'string' } }, nums: { type: 'array', items: { type: 'integer' } },
      obj: { type: 'object' }, objs: { type: 'array', items: { type: 'object' } }, any: {}, maybe: { type: ['string', 'null'] },
      long_name: { type: 'string' }, no_thing: { type: 'boolean' },
      maybe_flag: { type: ['null', 'boolean'] }, maybe_list: { type: ['null', 'array'], items: { type: 'string' } },
    },
  },
  handler: (_ctx, args) => ({ args }),
};
const boom: CommandDef = { name: 't boom', summary: 'throws', kind: 'write', role: 'writer', args: { type: 'object', additionalProperties: false }, handler: () => { throw new Error('kaput at /secret/path'); } };
const registryWithExtras = (): Registry => new Registry([...buildRegistry().list(), echo, boom]);
const env0 = (opts: Parameters<typeof makeEnv>[0] = {}): TestEnv => makeEnv({ registry: registryWithExtras(), ...opts });
const json = (stdout: string): any => JSON.parse(stdout);
const echoed = async (env: TestEnv, argv: string[], stdin?: string): Promise<any> => {
  const r = await env.cli(['t', 'echo', ...argv, '--as', 'tester'], stdin);
  assert.equal(r.code, 0, r.stdout);
  return json(r.stdout).data.args;
};
const usageOf = async (env: TestEnv, argv: string[], stdin?: string): Promise<any> => {
  const r = await env.cli(argv, stdin);
  assert.equal(r.code, 2, `${argv.join(' ')} -> ${r.stdout}`);
  const out = json(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'usage', r.stdout);
  assert.ok(out.error.hint.length > 0);
  return out.error;
};

test('I16: success and every error kind print exactly one JSON object and a trailing newline', async (t) => {
  const env = env0();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'rita', kind: 'x', role: 'reader' });
  await env.ok('agent register', { name: 'dina', kind: 'x', role: 'writer' });
  await env.ok('agent update', { name: 'dina', disabled: true }, { attestHuman: 'ok' });
  const cases: [string[], string | null][] = [
    [['agent', 'list', '--as', 'tester'], null],
    [['version'], null],
    [['agent', 'lst'], 'usage'],
    [['agent', 'list', '--as'], 'usage'],
    [['agent', 'show', '--as', 'tester'], 'validation'],
    [['agent', 'show', 'ghost', '--as', 'tester'], 'not_found'],
    [['agent', 'list'], 'agent_required'],
    [['agent', 'list', '--as', 'ghost'], 'unknown_agent'],
    [['agent', 'list', '--as', 'dina'], 'agent_disabled'],
    [['agent', 'register', 'x', '--as', 'rita'], 'usage'],
    [['agent', 'register', '--name', 'x', '--kind', 'k', '--as', 'rita'], 'permission_denied'],
    [['agent', 'register', '--name', 'tester', '--kind', 'k', '--as', 'tester'], 'conflict'],
    [['agent', 'update', 'rita', '--role', 'writer', '--as', 'tester'], 'attestation_required'],
    [['policy', 'set', 'email.send_mode', 'auto', '--as', 'tester', '--attest-human', 'x'], 'reason_required'],
    [['t', 'boom', '--as', 'tester'], 'internal'],
    [['agent', 'list', '--as', 'tester', '--idempotency-key', 'k'.repeat(201)], 'validation'],
  ];
  for (const [argv, code] of cases) {
    const r = await env.cli(argv);
    assert.ok(r.stdout.endsWith('\n') && !r.stdout.slice(0, -1).includes('\n'), `${argv.join(' ')}: one line`);
    const out = json(r.stdout);
    assert.equal(r.stderr, '');
    if (code === null) { assert.equal(out.ok, true); assert.equal(r.code, 0); } else { assert.equal(out.ok, false, argv.join(' ')); assert.equal(out.error.code, code, argv.join(' ')); assert.ok(out.error.hint.length > 0); }
  }
  const bare = makeEnv({ setup: false });
  t.after(bare.dispose);
  const r = await bare.cli(['agent', 'list', '--as', 'x']);
  assert.equal(json(r.stdout).error.code, 'not_initialized');
});

test('I17: a flag before the command is a usage error', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const r = await env.cli(['--as', 'tester', 'agent', 'list']);
  assert.equal(r.code, 2);
  assert.equal(json(r.stdout).error.code, 'usage');
  assert.match(json(r.stdout).error.hint, /flags after it/);
  for (const argv of [['--json', '{}', 'agent', 'list'], ['--pretty', 'version'], ['--reason=x', 'version'], ['-x', 'version'], ['--', 'version']]) {
    assert.equal((await env.cli(argv)).code, 2, argv.join(' '));
  }
  assert.equal((await env.cli([])).code, 2);
  assert.match(json((await env.cli([])).stdout).error.hint, /acrm help/);
});

test('I17: a command token must be one command word', async (t) => {
  const env = env0();
  t.after(env.dispose);
  for (const argv of [['agent list'], ['policy set', 'k', 'v'], [' agent', 'list'], ['agent ', 'list'], ['agent', ' list'], ['agent', 'list '], ['\tagent', 'list'], ['agent\tlist'], ['Agent', 'list'], ['agent', 'List'], ['AGENT list'], [''], ['', 'agent', 'list'], ['version\n'], ['agent', 'list\n--as']]) {
    const r = await env.cli([...argv, '--as', 'tester']);
    assert.equal(r.code, 2, JSON.stringify(argv));
    assert.equal(json(r.stdout).error.code, 'usage', JSON.stringify(argv));
  }
  assert.throws(() => parseArgv(['agent list'], env.registry), (e: unknown) => e instanceof AcrmError && e.code === 'usage');
  assert.throws(() => parseArgv(['policy set', 'k', 'v'], env.registry), (e: unknown) => e instanceof AcrmError && e.code === 'usage');
  // refused lines are logged under no command name that could be taken for a real one
  const db = env.openRaw();
  try {
    const names = (db.raw.prepare("SELECT command FROM audit_op WHERE error_code = 'usage'").all() as { command: string }[]).map((r) => r.command);
    assert.ok(names.length > 0 && !names.some((n) => env.registry.get(n)));
  } finally { db.close(); }
});

test('I17: --json cannot name the command', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const r = await env.cli(['agent', 'list', '--json', '{"command":"email send"}', '--as', 'tester']);
  assert.equal(r.code, 2);
  const out = json(r.stdout);
  assert.equal(out.error.code, 'validation');
  assert.match(out.error.message, /command/);
  // nor globals
  for (const key of ['as', 'reason', 'attest_human', 'idempotency_key', 'session', 'fields', 'pretty']) {
    const g = await env.cli(['agent', 'list', '--json', JSON.stringify({ [key]: 'x' }), '--as', 'tester']);
    assert.equal(json(g.stdout).error.code, 'validation', key);
  }
  // and the command word is never taken from the first tokens when they are flags or JSON
  assert.equal((await env.cli(['--json', '{"command":"agent list"}'])).code, 2);
});

test('value starting with -- is taken as the value', async (t) => {
  const env = env0();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'x', kind: '--weird' });
  const r = await env.cli(['agent', 'register', '--name', 'y', '--kind', '--weird', '--as', 'tester']);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(json(r.stdout).data.kind, '--weird');
  const shown = await env.cli(['agent', 'show', 'y', '--as', 'tester']);
  assert.equal(json(shown.stdout).data.kind, '--weird');
  assert.equal((await echoed(env, ['--s', '--as'])).s, '--as');
  assert.equal((await echoed(env, ['--s', '--pretty'])).s, '--pretty');
  const reason = await env.cli(['agent', 'list', '--reason', '--as', '--as', 'tester']);
  assert.equal(reason.code, 0, reason.stdout);
});

test('a bare -- ends the flags, so a positional can start with --', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const r = await env.cli(['t', 'echo', '--as', 'tester', '--s', 'v', '--', '--odd']);
  assert.deepEqual(json(r.stdout).data.args, { id: '--odd', s: 'v' });
  assert.deepEqual(await echoed(env, ['-5']), { id: '-5' });
});

test('--flag=value, repeated flags for arrays, --no-flag for booleans, JSON for objects', async (t) => {
  const env = env0();
  t.after(env.dispose);
  assert.deepEqual(await echoed(env, ['--s=a=b', '--n=-3', '--f', '2.5', '--b']), { s: 'a=b', n: -3, f: 2.5, b: true });
  assert.deepEqual(await echoed(env, ['--s=']), { s: '' });
  assert.deepEqual(await echoed(env, ['--no-b']), { b: false });
  assert.deepEqual(await echoed(env, ['--b=false']), { b: false });
  assert.deepEqual(await echoed(env, ['--tags', 'x', '--tags=y,z', '--tags', '--q']), { tags: ['x', 'y,z', '--q'] });
  assert.deepEqual(await echoed(env, ['--nums', '1', '--nums=2']), { nums: [1, 2] });
  assert.deepEqual(await echoed(env, ['--obj', '{"a":{"b":[1,2]},"c":null}']), { obj: { a: { b: [1, 2] }, c: null } });
  assert.deepEqual(await echoed(env, ['--objs', '{"a":1}', '--objs', '{"b":2}']), { objs: [{ a: 1 }, { b: 2 }] });
  assert.deepEqual(await echoed(env, ['--objs', '[{"a":1},{"b":2}]']), { objs: [{ a: 1 }, { b: 2 }] });
  assert.deepEqual(await echoed(env, ['--long-name', 'v']), { long_name: 'v' });
  assert.deepEqual(await echoed(env, ['first', '--s', 'v']), { id: 'first', s: 'v' });
  assert.deepEqual(await echoed(env, ['--any', '{"k":1}']), { any: { k: 1 } });
  assert.deepEqual(await echoed(env, ['--any', 'plain']), { any: 'plain' });
  assert.deepEqual(await echoed(env, ['--any', '12']), { any: 12 });
  assert.deepEqual(await echoed(env, ['--maybe', 'null']), { maybe: null });
  assert.deepEqual(await echoed(env, ['--maybe', 'text']), { maybe: 'text' });
  // an argument literally named no_thing is set by --no-thing, not negated
  assert.deepEqual(await echoed(env, ['--no-thing']), { no_thing: true });
});

test('values that cannot be coerced are usage errors', async (t) => {
  const env = env0();
  t.after(env.dispose);
  for (const argv of [
    ['--n', 'abc'], ['--n', '1.5'], ['--n', ''], ['--n', '1e3'], ['--n', '0x10'], ['--n', '9007199254740993'], ['--n', ' 4'],
    ['--f', 'x'], ['--f', ''], ['--f', 'Infinity'], ['--f', 'NaN'], ['--f', '0x10'],
    ['--b=maybe'], ['--no-b=true'], ['--obj', '[1]'], ['--obj', '{bad'], ['--obj', '"str"'], ['--obj', 'null'],
    ['--objs', '[1]'], ['--objs', '3'], ['--nums', '1', '--nums', 'x'],
  ]) {
    const error = await usageOf(env, ['t', 'echo', ...argv, '--as', 'tester']);
    assert.match(error.hint, /acrm help t echo/, argv.join(' '));
  }
});

test('other malformed command lines are usage errors', async (t) => {
  const env = env0();
  t.after(env.dispose);
  await usageOf(env, ['t', 'echo', '--s', 'a', '--s', 'b', '--as', 'tester']);
  await usageOf(env, ['t', 'echo', '--s']);
  await usageOf(env, ['t', 'echo', 'one', 'two', '--as', 'tester']);
  await usageOf(env, ['t', 'echo', 'one', '--id', 'two', '--as', 'tester']);
  await usageOf(env, ['t', 'echo', '--as', 'a', '--as', 'b']);
  // The hint names spellings that work: --no-pretty is not one of them.
  const pretty = await usageOf(env, ['t', 'echo', '--pretty=x']);
  assert.doesNotMatch(pretty.hint, /--no-pretty/);
  for (const spelling of pretty.hint.match(/--pretty(?:=\w+)?/g) ?? []) assert.equal((await env.cli(['version', spelling])).code, 0, spelling);
  assert.match(pretty.hint, /--pretty=false/);
  const bool = await usageOf(env, ['agent', 'update', 'tester', '--disabled', 'true', '--as', 'tester']);
  assert.match(bool.hint, /--no-/);
  await usageOf(env, ['t', 'echo', '--json']);
  await usageOf(env, ['t', 'echo', '--json', '{}', '--json', '{}']);
  await usageOf(env, ['t', 'echo', '--json', '[1]']);
  await usageOf(env, ['t', 'echo', '--json', '"x"']);
  await usageOf(env, ['t', 'echo', '--json', 'not json']);
  await usageOf(env, ['t', 'echo', '--json', '-'], '{"s": ');
  await usageOf(env, ['t', 'echo', '--json', '-'], '[]');
  await usageOf(env, ['t', 'echo', '--json', '-'], '');
  await usageOf(env, ['t', 'echo', '---x', 'y']);
  await usageOf(env, ['t', 'echo', '--=x']);
});

test('--json: keys become args, explicit flags override them, stdin works', async (t) => {
  const env = env0();
  t.after(env.dispose);
  assert.deepEqual(await echoed(env, ['--json', '{"s":"from json","n":4}', '--s', 'from flag']), { s: 'from flag', n: 4 });
  assert.deepEqual(await echoed(env, ['pos', '--json', '{"id":"from json","tags":["a"]}']), { id: 'pos', tags: ['a'] });
  assert.deepEqual(await echoed(env, ['--json', '-', '--n', '9'], '{"s":"x","n":1}'), { s: 'x', n: 9 });
  assert.deepEqual(await echoed(env, ['--json', '-'], '  {"s":"padded"}\n'), { s: 'padded' });
  // a JSON arg is not coerced: a wrong type is a validation error from the pipeline
  const wrong = await env.cli(['t', 'echo', '--json', '{"n":"5"}', '--as', 'tester']);
  assert.equal(json(wrong.stdout).error.code, 'validation');
});

test('a 200 KB string passed through --json - arrives byte for byte', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const big = ('0123456789abcdef"\\\n\té中😀'.repeat(12_000)).slice(0, 200_000);
  assert.ok(big.length >= 200_000);
  const r = await env.cli(['t', 'echo', '--json', '-', '--as', 'tester'], JSON.stringify({ s: big }));
  assert.equal(r.code, 0);
  assert.equal(json(r.stdout).data.args.s, big);
  assert.equal(Buffer.from(json(r.stdout).data.args.s).equals(Buffer.from(big)), true);
});

test('quotes and newlines in values survive', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const tricky = `She said "hi"\nand 'bye'\r\n\ttab \\ back\\slash $HOME \`tick\` ; | & <>`;
  assert.equal((await echoed(env, ['--s', tricky])).s, tricky);
  assert.equal((await echoed(env, [`--s=${tricky}`])).s, tricky);
  assert.equal((await echoed(env, ['--json', '-'], JSON.stringify({ s: tricky }))).s, tricky);
  assert.deepEqual((await echoed(env, ['--obj', JSON.stringify({ k: tricky })])).obj, { k: tricky });
  await env.ok('agent register', { name: 'q', kind: tricky });
  assert.equal((await env.ok('agent show', { name: 'q' })).kind, tricky);
  const r = await env.cli(['agent', 'list', '--as', 'tester', '--reason', tricky]);
  assert.equal(r.code, 0);
});

test('unknown command suggests the nearest one', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const r = await env.cli(['agnt', 'list']);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error.hint, /agent list/);
  assert.match(json((await env.cli(['agent', 'lst'])).stdout).error.hint, /agent list/);
  assert.match(json((await env.cli(['vrsion'])).stdout).error.hint, /acrm version/);
  assert.match(json((await env.cli(['policy', 'sett', 'a', 'b'])).stdout).error.hint, /policy set/);
  const far = json((await env.cli(['qqqqqqqqqqqq'])).stdout).error;
  assert.match(far.hint, /acrm help/);
  assert.doesNotMatch(far.hint, /did you mean/);
  const group = json((await env.cli(['agent'])).stdout).error;
  assert.match(group.hint, /agent list/);
  assert.match(group.hint, /agent register/);
});

test('unknown flag suggests the nearest flag', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const e = await usageOf(env, ['agent', 'register', '--nme', 'x', '--kind', 'k', '--as', 'tester']);
  assert.match(e.hint, /--name/);
  assert.match(e.message, /--nme/);
  assert.match((await usageOf(env, ['agent', 'list', '--reasn', 'x', '--as', 'tester'])).hint, /--reason/);
  assert.match((await usageOf(env, ['agent', 'list', '--idempotency', 'x'])).hint, /--idempotency-key/);
  const none = await usageOf(env, ['agent', 'list', '--zzzzzzzzzz', 'x']);
  assert.match(none.hint, /acrm help agent list/);
  // nothing was registered by the typo
  assert.equal((await env.ok('agent list')).items.length, 2);
});

test('hostile flag names and JSON keys never reach the handler', async (t) => {
  const env = env0();
  t.after(env.dispose);
  for (const flag of ['--__proto__', '--constructor', '--prototype', '--hasOwnProperty', '--to-string']) {
    await usageOf(env, ['t', 'echo', flag, 'x', '--as', 'tester']);
  }
  for (const body of ['{"__proto__":{"role":"admin"}}', '{"constructor":{"x":1}}', '{"toString":"x"}']) {
    const r = await env.cli(['t', 'echo', '--json', body, '--as', 'tester']);
    assert.equal(json(r.stdout).error.code, 'validation', body);
  }
  const reg = await env.cli(['agent', 'register', '--json', '{"__proto__":{"role":"admin"},"name":"evil","kind":"k"}', '--as', 'tester']);
  assert.equal(json(reg.stdout).error.code, 'validation');
  assert.equal((await env.ok('agent list')).items.some((a: { name: string }) => a.name === 'evil'), false);
});

test('exit codes: 0 ok, 2 validation, 3 not_found, 4 permission_denied, 5 conflict, 1 internal', async (t) => {
  const env = env0();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'rita', kind: 'x', role: 'reader' });
  const code = async (argv: string[]): Promise<number> => (await env.cli([...argv, '--as', argv[0] === 'agent' && argv[1] === 'register' && argv.includes('r') ? 'rita' : 'tester'])).code;
  assert.equal(await code(['agent', 'list']), 0);
  assert.equal(await code(['agent', 'show']), 2);
  assert.equal(await code(['agent', 'show', 'ghost']), 3);
  assert.equal((await env.cli(['agent', 'register', '--name', 'n', '--kind', 'k', '--as', 'rita'])).code, 4);
  assert.equal(await code(['agent', 'register', '--name', 'tester', '--kind', 'k']), 5);
  assert.equal(await code(['t', 'boom']), 1);
  assert.equal(await code(['nope']), 2);
});

test('an internal error prints one JSON object and no stack or internal path', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const r = await env.cli(['t', 'boom', '--as', 'tester']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, '');
  const out = json(r.stdout);
  assert.equal(out.error.code, 'internal');
  assert.doesNotMatch(r.stdout, /at .*\.ts/);
});

test('--pretty indents; --fields projects', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const compact = await env.cli(['agent', 'list', '--as', 'tester']);
  const pretty = await env.cli(['agent', 'list', '--as', 'tester', '--pretty']);
  assert.ok(!compact.stdout.slice(0, -1).includes('\n'));
  assert.ok(pretty.stdout.includes('\n  "ok": true'));
  assert.ok(pretty.stdout.endsWith('}\n'));
  assert.deepEqual(json(pretty.stdout).data, json(compact.stdout).data);
  const fields = await env.cli(['agent', 'list', '--as', 'tester', '--fields', 'name,role']);
  assert.deepEqual(json(fields.stdout).data.items.map((i: object) => Object.keys(i)), [['name', 'role'], ['name', 'role']]);
  const one = await env.cli(['agent', 'whoami', '--as', 'tester', '--fields', 'name']);
  assert.deepEqual(json(one.stdout).data, { name: 'tester' });
  const err = await env.cli(['agent', 'show', 'ghost', '--as', 'tester', '--pretty']);
  assert.equal(json(err.stdout).error.code, 'not_found');
  assert.ok(err.stdout.includes('\n  '));
});

test('--fields with nothing in it is a usage error', async (t) => {
  const env = env0();
  t.after(env.dispose);
  for (const value of [',', '', ' , ']) {
    const e = await usageOf(env, ['agent', 'list', '--as', 'tester', '--fields', value]);
    assert.match(e.hint, /--fields/);
  }
});

test('union types are detected the same way everywhere: [null, boolean] is a no-value flag, [null, array] repeats', async (t) => {
  const env = env0();
  t.after(env.dispose);
  assert.deepEqual(await echoed(env, ['--maybe-flag']), { maybe_flag: true });
  assert.deepEqual(await echoed(env, ['--no-maybe-flag']), { maybe_flag: false });
  assert.deepEqual(await echoed(env, ['--maybe-flag=false']), { maybe_flag: false });
  assert.deepEqual(await echoed(env, ['--maybe-list', 'a', '--maybe-list=b']), { maybe_list: ['a', 'b'] });
  const help = json((await env.cli(['help', 't', 'echo'])).stdout).data.usage as string;
  assert.match(help, /\[--maybe-flag\]/);
  assert.match(help, /--maybe-list <value, repeatable>/);
});

test('globals reach the pipeline: reason, session, idempotency key', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const args = ['agent', 'register', '--name', 'k1', '--kind', 'x', '--as', 'tester', '--reason', 'why not', '--session', 's-1', '--idempotency-key', 'key-1'];
  const first = json((await env.cli(args)).stdout);
  const second = json((await env.cli(args)).stdout);
  assert.equal(first.ok, true);
  assert.deepEqual(second, first);
  const db = env.openRaw();
  try {
    const op = db.raw.prepare("SELECT reason, session, interface FROM audit_op WHERE id = ?").get(first.op);
    assert.deepEqual({ ...op }, { reason: 'why not', session: 's-1', interface: 'cli' });
  } finally { db.close(); }
});

test('any command before setup -> not_initialized with a hint naming setup', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const r = await env.cli(['agent', 'list', '--as', 'tester']);
  assert.equal(r.code, 4);
  const out = json(r.stdout);
  assert.equal(out.error.code, 'not_initialized');
  assert.match(out.error.hint, /acrm setup/);
  assert.equal(existsSync(env.rt.paths.dbPath), false);
  // meta commands and usage errors still work without a database, and never create one
  assert.equal((await env.cli(['version'])).code, 0);
  assert.equal((await env.cli(['help'])).code, 0);
  assert.equal((await env.cli(['agnt', 'list', '--email', 'x'])).code, 2);
  assert.equal((await env.cli(['--as', 'x', 'agent', 'list'])).code, 2);
  assert.equal(existsSync(env.rt.paths.dbPath), false);
});

test('setup through the CLI, then use the new agent', async (t) => {
  const env = makeEnv({ setup: false });
  t.after(env.dispose);
  const s = await env.cli(['setup', '--agent-name', 'alpha', '--harness', 'claude-code', '--no-link']);
  assert.equal(s.code, 0, s.stdout);
  assert.deepEqual(json(s.stdout).data.agent, { name: 'alpha', role: 'admin', created: true });
  const who = await env.cli(['agent', 'whoami', '--as', 'alpha']);
  assert.equal(json(who.stdout).data.role, 'admin');
  assert.equal(json((await env.cli(['setup', '--agent-name', 'Bad Name'])).stdout).error.code, 'validation');
  assert.equal(json((await env.cli(['setup'])).stdout).error.code, 'validation');
});

test('ACRM_AGENT names the agent when --as is absent', async (t) => {
  const env = env0({ env: { ACRM_AGENT: 'tester' } });
  t.after(env.dispose);
  const r = await env.cli(['agent', 'whoami']);
  assert.equal(json(r.stdout).data.name, 'tester');
});

test('version and help', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const v = json((await env.cli(['version'])).stdout).data;
  assert.match(v.version, /^\d+\.\d+\.\d+/);
  assert.equal(v.node, process.version);
  assert.equal(typeof v.schema_version, 'number');
  const all = json((await env.cli(['help'])).stdout).data.commands;
  assert.deepEqual(Object.keys(all[0]).sort(), ['kind', 'name', 'role', 'summary']);
  for (const name of ['setup', 'help', 'version', 'agent register', 'agent list', 'agent show', 'agent update', 'agent whoami', 'policy get', 'policy set']) {
    assert.ok(all.some((c: { name: string }) => c.name === name), name);
  }
  const one = json((await env.cli(['help', 'policy', 'set'])).stdout).data;
  assert.equal(one.name, 'policy set');
  assert.equal(one.sensitive, true);
  assert.equal(one.requires_reason, true);
  assert.deepEqual(one.positional, ['key', 'value']);
  assert.equal(one.args.type, 'object');
  assert.ok(one.examples.length > 0);
  assert.match(one.usage, /acrm policy set <key> <value>/);
  assert.equal(json((await env.cli(['help', 'setup'])).stdout).data.name, 'setup');
  assert.deepEqual(json((await env.cli(['help', '--json', '{"command":"agent","verb":"list"}'])).stdout).data.name, 'agent list');
  const missing = json((await env.cli(['help', 'agnt', 'list'])).stdout).error;
  assert.equal(missing.code, 'not_found');
  assert.match(missing.hint, /agent list/);
});

test('parseArgv: pure parse results', () => {
  const registry = buildRegistry();
  const p = parseArgv(['agent', 'show', 'wendy', '--as', 'a', '--reason', 'r', '--session', 's', '--idempotency-key', 'k', '--attest-human', 'h', '--fields', 'a, b,,c', '--pretty'], registry);
  assert.equal(p.def.name, 'agent show');
  assert.deepEqual(p.args, { name: 'wendy' });
  assert.deepEqual(p.globals, { as: 'a', reason: 'r', session: 's', idempotencyKey: 'k', attestHuman: 'h', fields: ['a', 'b', 'c'], pretty: true });
  assert.equal(p.stdinJson, false);
  assert.equal(parseArgv(['agent', 'list', '--json', '-'], registry).stdinJson, true);
  assert.throws(() => parseArgv(['agent', 'nope'], registry), (e: unknown) => e instanceof AcrmError && e.code === 'usage');
  // the longest registered name wins: `help` takes `agent` as an argument, `agent list` is one command
  assert.equal(parseArgv(['help', 'agent', 'list'], registry).def.name, 'help');
  assert.equal(parseArgv(['agent', 'list'], registry).def.name, 'agent list');
});

test('usage failures are logged through the unknown-command path, names only, and nothing runs', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const secret = 'secret-value-123@example.com';
  const typo = await env.cli(['agnt', 'list', '--email', secret, '--reason', 'r', '--as', 'tester']);
  const bad = await env.cli(['agent', 'register', '--name', 'ghostly', '--kind', 'k', '--bogus', secret, '--as', 'tester']);
  const notFirst = await env.cli(['--as', 'tester', 'agent', 'list', '--zeta', secret]);
  const badJson = await env.cli(['agent', 'list', '--json', '{nope' + secret, '--as', 'tester']);
  for (const r of [typo, bad, notFirst, badJson]) {
    assert.equal(json(r.stdout).error.code, 'usage');
    assert.match(json(r.stdout).op, /^op_/, 'a usage error carries the op that logged it');
  }
  const db = env.openRaw();
  try {
    const ops = db.raw.prepare("SELECT command, args, ok, error_code, agent_id, reason FROM audit_op WHERE error_code = 'usage' ORDER BY seq").all() as { command: string; args: string; ok: number; error_code: string; agent_id: string | null; reason: string | null }[];
    assert.equal(ops.length, 4);
    assert.ok(ops.every((o) => o.ok === 0 && o.agent_id === null));
    assert.equal(ops[0]!.command, 'agnt list');
    assert.deepEqual(JSON.parse(ops[0]!.args), { _arg_names: ['email'] });
    assert.notEqual(ops[1]!.command, 'agent register', 'a known command with a bad flag is not logged under its own name');
    assert.match(ops[1]!.command, /agent register/);
    assert.deepEqual(JSON.parse(ops[1]!.args)._arg_names.sort(), ['bogus', 'kind', 'name']);
    assert.ok(ops[2]!.command.length > 0);
    assert.deepEqual(JSON.parse(ops[3]!.args)._arg_names, ['json']);
    const everything = JSON.stringify(db.raw.prepare('SELECT * FROM audit_op').all()) + JSON.stringify(db.raw.prepare('SELECT * FROM audit_change').all());
    assert.ok(!everything.includes(secret), 'no value from a refused command line reaches the chain');
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM agents WHERE name = 'ghostly'").get()!.n, 0);
  } finally { db.close(); }
  assert.equal(json((await env.cli(['agent', 'list', '--as', 'tester'])).stdout).ok, true);
});

test('a usage error never fails because the database is missing, broken or busy', async (t) => {
  const missing = makeEnv({ setup: false });
  t.after(missing.dispose);
  assert.equal(json((await missing.cli(['agnt', 'list'])).stdout).error.code, 'usage');

  const garbage = makeEnv({ setup: false });
  t.after(garbage.dispose);
  mkdirSync(garbage.home, { recursive: true });
  writeFileSync(garbage.rt.paths.dbPath, 'this is not a database'.repeat(100));
  const u = await garbage.cli(['agnt', 'list']);
  assert.equal(json(u.stdout).error.code, 'usage');
  assert.equal(u.stderr, '');
  assert.equal(json(u.stdout).op, undefined);

  const fileHome = makeEnv({ setup: false });
  t.after(fileHome.dispose);
  writeFileSync(join(fileHome.rt.paths.home, '..', 'afile'), 'x');
  const asFile = makeEnv({ setup: false, env: { ACRM_HOME: join(fileHome.rt.paths.home, '..', 'afile') } });
  t.after(asFile.dispose);
  assert.equal(json((await asFile.cli(['agnt', 'list'])).stdout).error.code, 'usage');
});

test('broken states: a damaged database, a home that is a file, unreadable stdin', async (t) => {
  const garbage = env0({ setup: false });
  t.after(garbage.dispose);
  mkdirSync(garbage.home, { recursive: true });
  writeFileSync(garbage.rt.paths.dbPath, 'this is not a database'.repeat(100));
  for (const argv of [['agent', 'list', '--as', 'x'], ['setup', '--agent-name', 'a', '--no-link']]) {
    const r = await garbage.cli(argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.stderr, '');
    const out = json(r.stdout);
    assert.equal(out.error.code, 'internal');
    assert.ok(out.error.hint.length > 0);
  }

  const dir = mkdtempSync(join(tmpdir(), 'acrm-file-home-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'afile'), 'x');
  const fileHome = env0({ setup: false, env: { ACRM_HOME: join(dir, 'afile') } });
  t.after(fileHome.dispose);
  const s = await fileHome.cli(['setup', '--agent-name', 'a', '--no-link']);
  assert.equal(s.code, 1);
  assert.equal(json(s.stdout).error.code, 'internal');
  const l = await fileHome.cli(['agent', 'list', '--as', 'a']);
  assert.equal(json(l.stdout).error.code, 'not_initialized');

  const env = env0();
  t.after(env.dispose);
  let out = '';
  const code = await main(['t', 'echo', '--json', '-', '--as', 'tester'], env.rt, { stdout: (x) => { out += x; }, stderr: () => {}, readStdin: async () => { throw new Error('EIO boom'); } }, env.registry);
  assert.equal(code, 2);
  assert.equal(JSON.parse(out).error.code, 'usage');
  assert.doesNotMatch(out, /EIO boom/);
  const huge = await env.cli(['t', 'echo', '--json', '-'], '{"s":"' + 'a'.repeat(20_000_000) + '"}');
  assert.equal(json(huge.stdout).error.code, 'usage');
});

test('main never rejects: a throwing io still ends in an exit code', async (t) => {
  const env = env0();
  t.after(env.dispose);
  let calls = 0;
  const code = await main(['agent', 'list', '--as', 'tester'], env.rt, { stdout: () => { calls++; if (calls === 1) throw new Error('EPIPE'); }, stderr: () => {}, readStdin: async () => '' }, env.registry);
  assert.equal(typeof code, 'number');
  assert.equal(calls, 1, 'stdout is written exactly once');
});

test('main: a registry that blows up still yields one internal JSON object and exit 1', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const exploding = new Proxy({}, { get() { throw new Error('registry exploded'); } }) as unknown as Registry;
  let out = '';
  let writes = 0;
  const code = await main(['agent', 'list'], env.rt, { stdout: (x) => { out += x; writes++; }, stderr: () => {}, readStdin: async () => '' }, exploding);
  assert.equal(code, 1);
  assert.equal(writes, 1);
  assert.ok(out.endsWith('\n'));
  assert.equal(JSON.parse(out).error.code, 'internal');
  assert.doesNotMatch(out, /exploded/);
});

test('a database written by a newer version is reported, not touched', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const db = env.openRaw();
  db.raw.exec('PRAGMA user_version = 9999');
  db.close();
  const r = await env.cli(['agent', 'list', '--as', 'tester']);
  assert.equal(r.code, 5);
  assert.equal(json(r.stdout).error.code, 'schema_changed');
});

test('launcher end to end in a home path containing a space', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const userHome = join(dir, 'user home');
  mkdirSync(userHome);
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: userHome, ACRM_HOME: join(dir, 'my home') };
  const launcher = join(import.meta.dirname, '..', 'bin', 'acrm');
  const run = (cmd: string, args: string[], input?: string) => {
    const r = spawnSync(cmd, args, { env, encoding: 'utf8', input });
    assert.equal(r.stderr, '', args.join(' '));
    assert.ok(r.stdout.endsWith('\n') && !r.stdout.slice(0, -1).includes('\n'));
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  const setup = run(launcher, ['setup', '--agent-name', 'tester', '--harness', 'generic']);
  assert.equal(setup.status, 0, JSON.stringify(setup.out));
  assert.equal(setup.out.data.link.status, 'created');
  const list = run(launcher, ['agent', 'list', '--as', 'tester']);
  assert.equal(list.status, 0);
  assert.deepEqual(list.out.data.items.map((a: { name: string }) => a.name), ['system', 'tester']);
  // through the symlink the setup created, with the body on stdin
  const linked = run(setup.out.data.link.path, ['agent', 'register', '--json', '-', '--as', 'tester'], '{"name":"w","kind":"x y"}');
  assert.equal(linked.status, 0, JSON.stringify(linked.out));
  assert.equal(linked.out.data.kind, 'x y');
  const bad = run(launcher, ['nope']);
  assert.equal(bad.status, 2);
  assert.equal(bad.out.error.code, 'usage');
  assert.equal(run(launcher, ['agent', 'list', '--as', 'ghost']).status, 4);
});

const deepCustom = (levels: number): string => `{"name":"Deep","custom":${'{"a":'.repeat(levels)}1${'}'.repeat(levels)}}`;

test('--json - nested 20,000 levels deep is a validation error, not an internal one', async (t) => {
  const env = env0();
  t.after(env.dispose);
  const r = await env.cli(['person', 'add', '--json', '-', '--as', 'tester'], deepCustom(20_000));
  const out = json(r.stdout);
  assert.equal(out.ok, false, r.stdout);
  assert.equal(out.error.code, 'validation', r.stdout);
  assert.match(out.error.message, /nested deeper than 32 levels/);
  assert.equal(r.code, 2);
  assert.equal((await env.ok('person list')).items.length, 0);
});

test('a closed stdout is not an error: no stack trace, and the exit code is the command\'s own', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-pipe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(dir, 'home'), ACRM_HOME: join(dir, 'acrm'), CLAUDE_CONFIG_DIR: join(dir, 'claude') };
  const launcher = join(import.meta.dirname, '..', 'bin', 'acrm');
  assert.equal(spawnSync(launcher, ['setup', '--agent-name', 'pipe', '--no-link', '--skill', 'skip'], { env }).status, 0);
  // `acrm ... | true`: the reader is gone before anything is written. The launcher's stderr and exit code are kept in files.
  const err = join(dir, 'stderr');
  const code = join(dir, 'code');
  const piped = (args: string[]): { status: string; stderr: string } => {
    spawnSync('sh', ['-c', '{ "$0" "$@" 2>"$ERR"; echo "$?" >"$CODE"; } | true', launcher, ...args], { env: { ...env, ERR: err, CODE: code }, timeout: 30_000 });
    return { status: readFileSync(code, 'utf8').trim(), stderr: readFileSync(err, 'utf8') };
  };
  const added = piped(['person', 'add', '--name', 'PipeTest', '--as', 'pipe']);
  assert.deepEqual(added, { status: '0', stderr: '' });
  const refused = piped(['person', 'get', 'per_missing', '--as', 'pipe']);
  assert.deepEqual(refused, { status: '3', stderr: '' }, 'a not_found keeps its exit code');
  const list = JSON.parse(spawnSync(launcher, ['person', 'list', '--as', 'pipe'], { env, encoding: 'utf8' }).stdout) as { data: { items: unknown[] } };
  assert.equal(list.data.items.length, 1, 'the write committed once');
});
