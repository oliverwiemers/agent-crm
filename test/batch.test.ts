import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRegistry } from '../src/commands/index.ts';
import { Registry, isBatchable } from '../src/core/registry.ts';
import type { Envelope } from '../src/core/types.ts';
import { addAccount, makeEnv, mcpSession } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};
const count = (env: TestEnv, table: string): number => {
  const db = env.openRaw();
  try { return (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); }
};
const person = (name: string, email?: string): { command: string; args: Record<string, unknown> } => ({ command: 'person add', args: { name, ...(email ? { email } : {}) } });
const batch = (env: TestEnv, commands: unknown[], globals = {}): Promise<Envelope> => env.run('batch', { commands }, globals);

test('batch of 200 person upserts is one op with 200 changes', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const commands = Array.from({ length: 200 }, (_, i) => ({ command: 'person upsert', args: { email: `p${i}@x.example`, name: `Person ${i}` } }));
  const e = await batch(env, commands, { reason: 'import' });
  assert.ok(e.ok, JSON.stringify(e));
  assert.equal((e.data as { results: unknown[] }).results.length, 200);
  assert.equal(count(env, 'people'), 200);
  const db = env.openRaw();
  try {
    const op = db.raw.prepare('SELECT command, change_count, reason, ok FROM audit_op WHERE id = ?').get(e.op!) as any;
    assert.deepEqual({ ...op }, { command: 'batch', change_count: 200, reason: 'import', ok: 1 });
    assert.equal((db.raw.prepare('SELECT COUNT(*) AS n FROM audit_op WHERE command = ?').get('person upsert') as any).n, 0);
  } finally { db.close(); }
  assert.equal((await env.ok('audit verify')).ok, true);
});

test('batch results are each command\'s own data, in order', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const first = await env.ok('person add', { name: 'Existing', email: 'e@x.example' });
  const e = await batch(env, [person('New', 'n@x.example'), { command: 'person update', args: { id: first.id, name: 'Renamed' } }, { command: 'person upsert', args: { email: 'E@x.example', title: 'Boss' } }]);
  assert.ok(e.ok, JSON.stringify(e));
  const results = (e.data as { results: any[] }).results;
  assert.equal(results[0].email, 'n@x.example');
  assert.equal(results[1].name, 'Renamed');
  assert.equal(results[2].created, false);
  assert.equal(results[2].title, 'Boss');
  // a later entry sees an earlier entry's rows
  const chained = await batch(env, [{ command: 'company add', args: { name: 'Acme', domain: 'acme.example' } }, { command: 'company upsert', args: { domain: 'acme.example', name: 'Acme Inc' } }]);
  assert.ok(chained.ok);
  assert.equal((chained.data as any).results[1].created, false);
});

test('batch is all or nothing: a failing entry at index 3 leaves no rows and reports index 3', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Taken', email: 'taken@x.example' });
  const before = count(env, 'people');
  const e = failure(await batch(env, [person('A'), person('B'), person('C'), person('Dup', 'taken@x.example'), person('E')]));
  assert.equal(e.code, 'conflict');
  assert.equal((e.details as any).index, 3);
  assert.equal((e.details as any).field, 'email');
  assert.match(e.message, /taken@x\.example/);
  assert.ok(e.hint.length > 0);
  assert.equal(count(env, 'people'), before);
  // the failure is logged as a failed op with no row changes
  const db = env.openRaw();
  try {
    const op = db.raw.prepare("SELECT ok, error_code, change_count FROM audit_op WHERE command = 'batch'").get() as any;
    assert.deepEqual({ ...op }, { ok: 0, error_code: 'conflict', change_count: 0 });
  } finally { db.close(); }
  // a handler that fails at run time carries its own code, message and hint
  const missing = failure(await batch(env, [person('F'), { command: 'person update', args: { id: 'per_nope', name: 'x' } }]));
  assert.equal(missing.code, 'not_found');
  assert.equal((missing.details as any).index, 1);
  assert.equal(count(env, 'people'), before);
});

test('every entry is checked before any handler runs: a refused batch does no work and consumes no ids', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const cases: [unknown[], string, number][] = [
    [[person('A'), { command: 'frobnicate', args: {} }], 'usage', 1],
    [[person('A'), { command: 'person add', args: { name: 5 } }], 'validation', 1],
    [[person('A'), person('B'), { command: 'person add', args: { name: 'x', surprise: 1 } }], 'validation', 2],
    [[person('A'), { command: 'person get', args: { id: 'per_x' } }], 'usage', 1],
    [[{ command: 'help', args: {} }], 'usage', 0],
  ];
  for (const [commands, code, index] of cases) {
    const e = failure(await batch(env, commands));
    assert.equal(e.code, code, JSON.stringify(commands));
    assert.equal((e.details as any).index, index, JSON.stringify(commands));
    assert.ok(e.hint.length > 0);
    assert.equal(count(env, 'people'), 0);
  }
  // a handler error is only found by running; an earlier entry is rolled back, not skipped
  assert.equal(failure(await batch(env, [person('A'), { command: 'person update', args: { id: 'per_nope', name: 'x' } }])).code, 'not_found');
  assert.equal(count(env, 'people'), 0);
});

test('batch validates its own arguments: empty, too long, wrong shape', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  assert.equal(failure(await batch(env, [])).code, 'validation');
  assert.equal(failure(await env.run('batch', {})).code, 'validation');
  assert.equal(failure(await batch(env, Array.from({ length: 1001 }, (_, i) => person(`P${i}`)))).code, 'validation');
  assert.equal(count(env, 'people'), 0);
  assert.equal(failure(await batch(env, ['person add'])).code, 'validation');
  assert.equal(failure(await batch(env, [{ args: {} }])).code, 'validation');
  assert.equal(failure(await batch(env, [{ command: 'person add', args: { name: 'x' }, extra: 1 }])).code, 'validation');
  assert.equal(failure(await env.run('batch', { commands: [person('A')], bogus: true })).code, 'validation');
  const thousand = await batch(env, Array.from({ length: 1000 }, (_, i) => person(`P${i}`)));
  assert.ok(thousand.ok, JSON.stringify(thousand).slice(0, 300));
  assert.equal(count(env, 'people'), 1000);
});

test('the batch reason serves every entry; an entry that needs one fails the batch without it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  // no listed write command today needs a reason except audit revert and suppression remove, neither of which is batchable;
  // prove the rule with a registry that has one
  const registry = buildRegistry();
  const plain = registry.get('person add')!;
  const needy = makeEnv({ registry: new Registry([...registry.list(), { ...plain, name: 'person add-needy', requiresReason: true, handler: plain.handler }]) });
  t.after(needy.dispose);
  const noReason = failure(await batch(needy, [person('A'), { command: 'person add-needy', args: { name: 'B' } }]));
  assert.equal(noReason.code, 'reason_required');
  assert.equal((noReason.details as any).index, 1);
  assert.match(noReason.hint, /--reason|reason/);
  assert.equal(count(needy, 'people'), 0);
  const withReason = await batch(needy, [person('A'), { command: 'person add-needy', args: { name: 'B' } }], { reason: 'bulk import' });
  assert.ok(withReason.ok, JSON.stringify(withReason));
  assert.equal(count(needy, 'people'), 2);
});

test('I17: batch refuses email send, account connect, setup, and nested batch', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await addAccount(env);
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  const attempts: [string, Record<string, unknown>][] = [
    ['email send', { id: d.id }],
    ['account connect', { provider: 'gmail' }],
    ['account finish', { provider: 'gmail' }],
    ['account disconnect', { id: 'acct_x' }],
    ['setup', { agent_name: 'evil' }],
    ['batch', { commands: [person('Nested')] }],
    ['policy set', { key: 'email.daily_cap', value: 1 }],
    ['agent update', { name: 'tester', role: 'reader' }],
    ['agent register', { name: 'sneaky', kind: 'x', role: 'writer' }],
    ['suppression remove', { address: 'a@x.example' }],
    ['email resolve', { id: d.id, outcome: 'sent' }],
    ['audit revert', { op: 'op_x' }],
    ['email send ', { id: d.id }],
    ['EMAIL SEND', { id: d.id }],
    ['person list', {}],
    ['help', {}],
    ['version', {}],
  ];
  for (const [command, args] of attempts) {
    const e = failure(await batch(env, [person('First'), { command, args }], { reason: 'x', attestHuman: 'the person said so' }));
    assert.equal(e.code, 'usage', command);
    assert.equal((e.details as any).index, 1, command);
    assert.ok(e.hint.length > 0);
  }
  assert.equal(count(env, 'people'), 0);
  assert.equal((await env.ok('email get', { id: d.id })).status, 'draft');
  assert.equal(count(env, 'agents'), 2);
  const sendHint = failure(await batch(env, [{ command: 'email send', args: { id: d.id } }])).hint;
  assert.match(sendHint, /email send/);
});

test('every batchable command is a revertible write with no flag that needs a person or the network', () => {
  const registry = buildRegistry();
  const batchable = registry.list().filter(isBatchable);
  assert.ok(batchable.length >= 15);
  for (const def of batchable) {
    assert.equal(def.kind, 'write', def.name);
    assert.ok(!def.sensitive && !def.bootstrap && !def.sends && def.revertible !== false, def.name);
  }
  assert.equal(isBatchable(registry.get('batch')!), false);
  for (const name of ['person add', 'person upsert', 'deal move', 'task done', 'email draft', 'suppression add']) assert.equal(isBatchable(registry.get(name)!), true, name);
  for (const name of ['agent register', 'audit revert', 'setup', 'email send', 'account connect', 'help', 'person get']) assert.equal(isBatchable(registry.get(name)!), false, name);
  const base = registry.get('person add')!;
  assert.equal(isBatchable({ ...base, batchable: false }), false);
  assert.equal(isBatchable({ ...base, kind: 'read', batchable: true }), true);
});

test('batch respects roles per entry', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'rita', kind: 'x', role: 'reader' });
  await env.ok('agent register', { name: 'wendy', kind: 'x', role: 'writer' });
  // a reader cannot run the batch command at all
  const reader = failure(await batch(env, [person('A')], { as: 'rita' }));
  assert.equal(reader.code, 'permission_denied');
  assert.equal(count(env, 'people'), 0);
  // a writer can run it, and an entry above the writer role is refused with its index
  const fixture = registryWithAdminWrite();
  const mixed = makeEnv({ registry: fixture });
  t.after(mixed.dispose);
  await mixed.ok('agent register', { name: 'wendy', kind: 'x', role: 'writer' });
  const e = failure(await batch(mixed, [person('A'), { command: 't admin-note', args: {} }], { as: 'wendy' }));
  assert.equal(e.code, 'permission_denied');
  assert.equal((e.details as any).index, 1);
  assert.equal(count(mixed, 'people'), 0);
  const asAdmin = await batch(mixed, [person('A'), { command: 't admin-note', args: {} }]);
  assert.ok(asAdmin.ok, JSON.stringify(asAdmin));
  assert.ok((await batch(mixed, [person('B')], { as: 'wendy' })).ok);
});

function registryWithAdminWrite(): Registry {
  const registry = buildRegistry();
  return new Registry([...registry.list(), {
    name: 't admin-note', summary: 'admin only write', kind: 'write', role: 'admin', args: { type: 'object', additionalProperties: false },
    handler: (ctx: any) => { ctx.db.prepare('INSERT INTO companies(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(ctx.newId('com'), 'Admin note', ctx.now, ctx.now); return { noted: true }; },
  }]);
}

test('batch logs the full command list, redacting secret args of the entries', async (t) => {
  const registry = buildRegistry();
  const plain = registry.get('person add')!;
  const env = makeEnv({ registry: new Registry([...registry.list(), { ...plain, name: 'person add-secret', secretArgs: ['name'] }]) });
  t.after(env.dispose);
  const e = await batch(env, [person('Visible'), { command: 'person add-secret', args: { name: 'Hidden' } }]);
  assert.ok(e.ok, JSON.stringify(e));
  const db = env.openRaw();
  try {
    const args = JSON.parse((db.raw.prepare('SELECT args FROM audit_op WHERE id = ?').get(e.op!) as any).args);
    assert.deepEqual(args, { commands: [{ command: 'person add', args: { name: 'Visible' } }, { command: 'person add-secret', args: { name: '[redacted]' } }] });
  } finally { db.close(); }
  // a failed batch keeps the redaction too
  const bad = await batch(env, [{ command: 'person add-secret', args: { name: 'Hidden2' } }, { command: 'person update', args: { id: 'per_nope', name: 'x' } }]);
  assert.equal(bad.ok, false);
  const db2 = env.openRaw();
  try {
    const raw = (db2.raw.prepare('SELECT args FROM audit_op WHERE id = ?').get(bad.op!) as any).args as string;
    assert.ok(!raw.includes('Hidden2'));
    assert.ok(raw.includes('person add-secret'));
  } finally { db2.close(); }
  // an unknown command's args are not trusted: only names survive
  const unknown = await batch(env, [{ command: 'frobnicate', args: { token: 'sekrit' } }]);
  assert.equal(unknown.ok, false);
  const db3 = env.openRaw();
  try { assert.ok(!(db3.raw.prepare('SELECT args FROM audit_op WHERE id = ?').get(unknown.op!) as any).args.includes('sekrit')); } finally { db3.close(); }
});

test('batch with an idempotency key runs once and replays the stored answer', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const globals = { idempotencyKey: 'import-1' };
  const first = await batch(env, [person('A'), person('B')], globals);
  const again = await batch(env, [person('A'), person('B')], globals);
  assert.deepEqual(again, first);
  assert.equal(count(env, 'people'), 2);
  assert.equal(failure(await batch(env, [person('C')], globals)).code, 'idempotency_conflict');
});

test('audit revert undoes a whole batch in one step; a batch that set do_not_email cannot be reverted', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const e = await batch(env, [person('A', 'a@x.example'), { command: 'company add', args: { name: 'Acme' } }, person('B', 'b@x.example')]);
  assert.ok(e.ok);
  assert.equal(count(env, 'people'), 2);
  const reverted = await env.run('audit revert', { op: e.op }, { reason: 'wrong import' });
  assert.ok(reverted.ok, JSON.stringify(reverted));
  assert.equal(count(env, 'people'), 0);
  assert.equal(count(env, 'companies'), 0);
  const blocked = await batch(env, [person('C', 'c@x.example'), { command: 'person add', args: { name: 'D', email: 'd@x.example', do_not_email: true } }]);
  assert.ok(blocked.ok);
  assert.equal(count(env, 'suppressions'), 1);
  const refused = failure(await env.run('audit revert', { op: blocked.op }, { reason: 'undo' }));
  assert.equal(refused.code, 'not_revertible');
  assert.equal(count(env, 'people'), 2);
});

test('batch reads its commands from --file and from lines on stdin', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = mkdtempSync(join(tmpdir(), 'acrm-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = [JSON.stringify(person('A', 'a@x.example')), '', '   ', JSON.stringify({ command: 'company add', args: { name: 'Acme' } }), JSON.stringify({ command: 'person upsert', args: { email: 'z@x.example', name: 'Z' } })].join('\n');
  const stdin = await env.cli(['batch', '--as', 'tester'], `${lines}\n`);
  assert.equal(stdin.code, 0, stdin.stdout);
  assert.equal(JSON.parse(stdin.stdout).data.results.length, 3);
  assert.equal(count(env, 'people'), 2);
  const file = join(dir, 'cmds.jsonl');
  writeFileSync(file, `${JSON.stringify(person('F', 'f@x.example'))}\r\n${JSON.stringify(person('G', 'g@x.example'))}\r\n`);
  const fromFile = await env.cli(['batch', '--file', file, '--as', 'tester', '--reason', 'import']);
  assert.equal(fromFile.code, 0, fromFile.stdout);
  assert.equal(JSON.parse(fromFile.stdout).data.results.length, 2);
  assert.equal(count(env, 'people'), 4);
  // the ordinary path still works
  const viaJson = await env.cli(['batch', '--json', '-', '--as', 'tester'], JSON.stringify({ commands: [person('H', 'h@x.example')] }));
  assert.equal(viaJson.code, 0, viaJson.stdout);
  const viaFlag = await env.cli(['batch', '--commands', JSON.stringify([person('I', 'i@x.example')]), '--as', 'tester']);
  assert.equal(viaFlag.code, 0, viaFlag.stdout);
  assert.equal(count(env, 'people'), 6);
});

test('batch lines that are not valid JSON are usage errors naming the line', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = mkdtempSync(join(tmpdir(), 'acrm-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bad = `${JSON.stringify(person('A'))}\n\n{oops\n${JSON.stringify(person('B'))}\n`;
  const r = await env.cli(['batch', '--as', 'tester'], bad);
  assert.equal(r.code, 2);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error.code, 'usage');
  assert.match(out.error.message, /line 3/);
  assert.equal(count(env, 'people'), 0);
  for (const [text, line] of [['[1]', 1], ['"x"', 1], ['{"command":"person add"}\n42', 2]] as const) {
    const shaped = await env.cli(['batch', '--as', 'tester'], text);
    assert.equal(JSON.parse(shaped.stdout).error.code, 'usage', text);
    assert.match(JSON.parse(shaped.stdout).error.message, new RegExp(`line ${line}`), text);
  }
  const missing = await env.cli(['batch', '--file', join(dir, 'absent.jsonl'), '--as', 'tester']);
  assert.equal(missing.code, 2);
  assert.equal(JSON.parse(missing.stdout).error.code, 'usage');
  const both = await env.cli(['batch', '--file', join(dir, 'absent.jsonl'), '--json', '-', '--as', 'tester'], '{"commands":[]}');
  assert.equal(JSON.parse(both.stdout).error.code, 'usage');
  const empty = await env.cli(['batch', '--as', 'tester'], '\n\n');
  assert.equal(JSON.parse(empty.stdout).error.code, 'validation');
});

/** Every byte of the database and its write-ahead log, as text. */
function databaseBytes(env: TestEnv): string {
  const path = env.rt.paths.dbPath;
  return [path, `${path}-wal`].filter(existsSync).map((p) => readFileSync(p).toString('latin1')).join('\n');
}

test('I14: a misnamed secret in a refused or failed batch entry is never stored', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const secret = 'S3CR3T-VALUE-9f2a';
  const attempts: unknown[][] = [
    [person('A'), { command: 'account connect', args: { provider: 'gmail', clientSecret: secret } }],
    [{ command: 'person add', args: { name: 5, clientSecret: secret, token: secret } }],
    [person('B'), { command: 'person add', args: { name: 'x', client_secret: secret } }],
    [{ command: 'no such command', args: { client_secret: secret } }],
    [person('C'), { command: 'person update', args: { id: 'per_nope', name: 'x', password: secret } }],
  ];
  const ops: string[] = [];
  for (const commands of attempts) {
    const e = await batch(env, commands, { reason: 'try' });
    assert.equal(e.ok, false, JSON.stringify(commands));
    ops.push(e.op!);
  }
  const db = env.openRaw();
  try {
    for (const op of ops) {
      const args = (db.raw.prepare('SELECT args FROM audit_op WHERE id = ?').get(op) as any).args as string;
      assert.ok(!args.includes(secret), args);
    }
    const entry = JSON.parse((db.raw.prepare('SELECT args FROM audit_op WHERE id = ?').get(ops[0]!) as any).args).commands[1];
    assert.deepEqual(entry, { command: 'account connect', args: { clientSecret: '[redacted]', provider: 'gmail' } });
    const unknown = JSON.parse((db.raw.prepare('SELECT args FROM audit_op WHERE id = ?').get(ops[3]!) as any).args).commands[0];
    assert.deepEqual(unknown, { command: 'no such command', args: { _arg_names: ['client_secret'] } });
  } finally { db.close(); }
  assert.ok(!databaseBytes(env).includes(secret));
  // the same mistake on the command line is redacted the same way
  const cli = await env.cli(['account', 'connect', 'gmail', '--json', JSON.stringify({ clientSecret: secret }), '--as', 'tester']);
  assert.equal(JSON.parse(cli.stdout).ok, false);
  assert.ok(!databaseBytes(env).includes(secret));
});

test('a batch op logs {count, ids}; audit history of a row points at the batch op, audit show lists its changes', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const existing = await env.ok('person add', { name: 'Old', email: 'old@x.example' });
  const e = await batch(env, [person('A', 'a@x.example'), { command: 'person update', args: { id: existing.id, name: 'Older' } }, { command: 'person upsert', args: { email: 'z@x.example', name: 'Z' } }]);
  assert.ok(e.ok, JSON.stringify(e));
  const results = (e.data as { results: any[] }).results;
  const shown = await env.ok('audit show', { op: e.op });
  assert.deepEqual(shown.result_summary, { count: 3, ids: results.map((r) => r.id) });
  assert.equal(shown.change_count, 3);
  assert.equal(shown.changes.length, 3);
  assert.deepEqual(shown.changes.map((c: any) => c.row_id), results.map((r) => r.id));
  const history = await env.ok('audit history', { id: existing.id });
  assert.deepEqual(history.items.map((i: any) => [i.command, i.kind]), [['person add', 'insert'], ['batch', 'update']]);
  assert.equal(history.items[1].op, e.op);
  // a one-entry batch
  const noId = await batch(env, [{ command: 'task done', args: { id: (await env.ok('task add', { title: 'T' })).id } }]);
  assert.ok(noId.ok);
  assert.equal(((await env.ok('audit show', { op: noId.op })).result_summary as any).count, 1);
});

test('batch --file checks the size before reading it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = mkdtempSync(join(tmpdir(), 'acrm-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const big = join(dir, 'big.jsonl');
  writeFileSync(big, Buffer.alloc(17 * 1024 * 1024, 0x20));
  const r = await env.cli(['batch', '--file', big, '--as', 'tester']);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error.message, /too large/);
  const dirAsFile = await env.cli(['batch', '--file', dir, '--as', 'tester']);
  assert.equal(JSON.parse(dirAsFile.stdout).error.code, 'usage');
});

const FIVE = (): unknown[] => [
  person('A', 'a@x.example'),
  { command: 'person addd', args: { name: 'B' } },
  person('C', 'c@x.example'),
  person('D', 'd@x.example'),
  { command: 'person update', args: { id: 'per_x', nonsense: true } },
];
const tally = (env: TestEnv) => ({ ops: count(env, 'audit_op'), people: count(env, 'people'), keys: count(env, 'idempotency'), reads: count(env, 'access_log') });
const dry = (env: TestEnv, commands: unknown[], globals = {}): Promise<Envelope> => env.run('batch', { commands, dry_run: true }, globals);

test('a dry run reports every bad entry and writes nothing', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const before = tally(env);
  const e = await dry(env, FIVE(), { idempotencyKey: 'k-dry' });
  assert.ok(e.ok, JSON.stringify(e));
  assert.equal('op' in e, false);
  const data = e.data as any;
  assert.equal(data.dry_run, true);
  assert.equal(data.ok, false);
  assert.equal(data.entries, 5);
  assert.deepEqual(data.errors.map((x: any) => [x.index, x.code]), [[1, 'usage'], [4, 'validation']]);
  assert.match(data.errors[0].hint, /person add/);
  assert.ok(data.errors[1].hint.length > 0);
  assert.match(data.note, /arguments/);
  assert.match(data.note, /real run/);
  assert.deepEqual(tally(env), { ...before, reads: before.reads + 1 });
});

test('a dry run of a good batch says ok and still writes nothing', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('person add', { name: 'Taken', email: 'taken@x.example' });
  const before = tally(env);
  // the second entry would conflict with an existing record in a real run; a dry run checks arguments only
  const e = await dry(env, [person('A', 'a@x.example'), person('Dup', 'taken@x.example')]);
  assert.ok(e.ok, JSON.stringify(e));
  const data = e.data as any;
  assert.deepEqual({ dry_run: data.dry_run, ok: data.ok, entries: data.entries, errors: data.errors }, { dry_run: true, ok: true, entries: 2, errors: [] });
  assert.deepEqual(tally(env), { ...before, reads: before.reads + 1 });
  const real = failure(await batch(env, [person('A', 'a@x.example'), person('Dup', 'taken@x.example')]));
  assert.equal(real.code, 'conflict');
  assert.equal(count(env, 'people'), 1);
});

test('the same input as a real batch fails as a whole at the first bad entry', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const e = failure(await batch(env, FIVE()));
  assert.equal((e.details as any).index, 1);
  assert.equal(count(env, 'people'), 0);
});

test('a dry run refuses a send, a sensitive command and a nested batch entry the same way a real batch does', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const entries = [{ command: 'email send', args: { id: 'eml_1' } }, { command: 'policy set', args: { key: 'x', value: 1 } }, { command: 'batch', args: { commands: [person('A')] } }, { command: 'person list', args: {} }];
  const answer = await dry(env, entries);
  assert.ok(answer.ok, JSON.stringify(answer));
  const data = answer.data as any;
  assert.deepEqual(data.errors.map((x: any) => [x.index, x.code]), [[0, 'usage'], [1, 'usage'], [2, 'usage'], [3, 'usage']]);
  for (const [i, entry] of entries.entries()) {
    const real = failure(await batch(env, [entry]));
    assert.equal(real.code, data.errors[i].code);
    assert.equal(real.message, data.errors[i].message);
    assert.equal(real.hint, data.errors[i].hint);
  }
});

test('a dry run over MCP gives the same answer as the CLI', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'tester' } });
  t.after(env.dispose);
  const mcp = mcpSession(env);
  t.after(() => mcp.end());
  await env.ok('agent whoami');
  const viaCli = JSON.parse((await env.cli(['batch', '--json', JSON.stringify({ commands: FIVE(), dry_run: true }), '--as', 'tester'])).stdout);
  const reply = await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'batch', args: { commands: FIVE(), dry_run: true } } });
  const viaMcp = JSON.parse(reply.result.content[0].text);
  assert.equal(viaMcp.ok, true, JSON.stringify(viaMcp));
  assert.deepEqual(viaMcp.data, viaCli.data);
  assert.equal(viaMcp.data.errors.length, 2);
  assert.equal(count(env, 'people'), 0);
});

test('the dry-run flag works on the command line with entries on stdin', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const lines = FIVE().map((x) => JSON.stringify(x)).join('\n');
  const r = await env.cli(['batch', '--dry-run', '--as', 'tester'], lines);
  const body = JSON.parse(r.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.data.dry_run, true);
  assert.equal(body.data.errors.length, 2);
  assert.equal(count(env, 'people'), 0);
});

test('a reader cannot dry-run (the role check is the batch\'s own)', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'rita', kind: 'x', role: 'reader' });
  assert.equal(failure(await env.run('batch', { commands: [person('A')], dry_run: true }, { as: 'rita' })).code, 'permission_denied');
});

test('a dry run while the database triggers do not match answers ok false with the refusal a real batch gets, still checks the entries, and the real batch is refused', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent whoami');
  const db = env.openRaw();
  db.raw.exec('DROP TRIGGER acrm_audit_people_del');
  db.close();
  const e = await dry(env, [person('A'), { command: 'person add', args: {} }]);
  assert.ok(e.ok, JSON.stringify(e));
  assert.equal('op' in e, false);
  const data = e.data as { ok: boolean; errors: { index: number | null; code: string; message: string; hint: string; details?: any }[] };
  assert.equal(data.ok, false);
  const refusal = failure(await batch(env, [person('A')]));
  assert.equal((refusal.details as any).reason, 'trigger_mismatch');
  assert.deepEqual(data.errors[0], { index: null, code: 'conflict', message: refusal.message, hint: refusal.hint, details: { reason: 'trigger_mismatch' } });
  assert.deepEqual(data.errors.slice(1).map((x) => [x.index, x.code]), [[1, 'validation']], 'the entries are still checked');
  assert.equal((await dry(env, [person('A')]).then((r) => (r as any).data.errors.length)), 1);
});

test('a dry run names each bad entry by its index (from 0, blank lines skipped); a line that is not JSON stops it at that line', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const good = JSON.stringify(person('A', 'a@x.example'));
  const bad = JSON.stringify({ command: 'person addd', args: { name: 'B' } });
  // line 1 is blank, line 2 is entry 0, line 3 is blank, line 4 is entry 1 (bad)
  const withBlanks = await env.cli(['batch', '--dry-run', '--as', 'tester'], `\n${good}\n\n${bad}\n`);
  const body = JSON.parse(withBlanks.stdout);
  assert.equal(body.ok, true);
  assert.deepEqual(body.data.errors.map((x: any) => x.index), [1], 'index 1, not line 4');
  assert.equal(body.data.entries, 2);

  const notJson = await env.cli(['batch', '--dry-run', '--as', 'tester'], `${good}\n${bad}\nnot json\n`);
  const refused = JSON.parse(notJson.stdout);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'usage');
  assert.match(refused.error.message, /line 3 is not valid JSON/);
  assert.equal(count(env, 'people'), 0);
});

test('the texts that describe the dry run say entries and index, not lines', () => {
  const summary = buildRegistry().get('batch')!.summary;
  assert.match(summary, /index/);
  assert.doesNotMatch(summary, /bad line/);
  const root = join(import.meta.dirname, '..');
  assert.doesNotMatch(readFileSync(join(root, 'skill/SKILL.md'), 'utf8'), /every bad line/);
  assert.doesNotMatch(readFileSync(join(root, 'docs/superpowers/specs/2026-12-09-agent-crm-design.md'), 'utf8'), /every bad line/);
});

test('a command that declares readOnlyWhen must have a handler, so a staged command cannot', () => {
  const base = { summary: 'x y z w v u t', args: { type: 'object', additionalProperties: false } as const, role: 'writer' as const };
  assert.throws(() => new Registry([{ ...base, name: 'fake stage', kind: 'staged', readOnlyWhen: () => true, stages: { begin: () => ({}), effect: async () => null, end: () => ({ ok: true, data: {} }) } }]), /readOnlyWhen/);
  assert.doesNotThrow(() => new Registry([{ ...base, name: 'fake read', kind: 'write', readOnlyWhen: () => true, handler: () => ({}) }]));
});
