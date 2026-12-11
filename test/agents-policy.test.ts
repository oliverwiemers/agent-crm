import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/core/db.ts';
import { POLICY_KEYS, getPolicy } from '../src/commands/policy.ts';
import type { Envelope } from '../src/core/types.ts';
import { parseArgv } from '../src/cli.ts';
import { buildRegistry } from '../src/commands/index.ts';
import { makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type Row = Record<string, unknown>;
const raw = (env: TestEnv, sql: string, ...params: unknown[]): Row[] => {
  const db = env.openRaw();
  try { return db.raw.prepare(sql).all(...(params as never[])).map((r) => ({ ...r })) as Row[]; } finally { db.close(); }
};
const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};

test('agent register: admin only, role defaults to writer, names are unique and bounded', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const wendy = await env.ok('agent register', { name: 'wendy', kind: 'claude-code' });
  assert.equal(wendy.role, 'writer');
  assert.equal(wendy.kind, 'claude-code');
  assert.equal(wendy.disabled, false);
  assert.equal(wendy.email_send, null);
  assert.equal(failure(await env.run('agent register', { name: 'wendy', kind: 'x' })).code, 'conflict');
  assert.equal(failure(await env.run('agent register', { name: 'Bad Name', kind: 'x' })).code, 'validation');
  assert.equal(failure(await env.run('agent register', { name: 'ok', kind: 'k'.repeat(101) })).code, 'validation');
  assert.equal(failure(await env.run('agent register', { name: 'ok', kind: 'x', role: 'root' })).code, 'validation');
  assert.equal(failure(await env.run('agent register', { name: 'zed', kind: 'x' }, { as: 'wendy' })).code, 'permission_denied');
  assert.equal(raw(env, "SELECT * FROM agents WHERE name = 'zed'").length, 0);
});

test('agent register grants reader or writer only; an admin is made by agent update', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  for (const attestHuman of [undefined, 'Sam: make boss an admin']) {
    const refused = failure(await env.run('agent register', { name: 'boss', kind: 'x', role: 'admin' }, attestHuman === undefined ? {} : { attestHuman }));
    assert.equal(refused.code, 'validation');
    assert.match(refused.hint, /agent update <name> --role admin --attest-human/);
    assert.match(refused.hint, /register/);
  }
  assert.equal(raw(env, "SELECT * FROM agents WHERE name = 'boss'").length, 0);
  assert.equal(raw(env, "SELECT ok, error_code FROM audit_op WHERE command = 'agent register' ORDER BY seq").map((r) => `${r.ok}/${r.error_code}`).join(), '0/validation,0/validation');
  assert.equal((await env.ok('agent register', { name: 'w', kind: 'x', role: 'writer' })).role, 'writer');
  assert.equal((await env.ok('agent register', { name: 'r', kind: 'x', role: 'reader' })).role, 'reader');
  assert.equal((await env.ok('agent register', { name: 'd', kind: 'x' })).role, 'writer');
  // the two steps
  await env.ok('agent register', { name: 'boss', kind: 'x' });
  assert.equal(failure(await env.run('agent update', { name: 'boss', role: 'admin' })).code, 'attestation_required');
  const words = 'Sam: make boss an admin';
  assert.equal((await env.ok('agent update', { name: 'boss', role: 'admin' }, { attestHuman: words })).role, 'admin');
  assert.equal(raw(env, "SELECT attest_human FROM audit_op WHERE command = 'agent update' AND ok = 1")[0]!.attest_human, words);
  const help = (await env.ok('help', { command: 'agent register' })) as { args: { properties: { role: { enum: string[]; default: string } } }; description?: string; summary: string };
  assert.deepEqual(help.args.properties.role.enum, ['reader', 'writer']);
  assert.match(JSON.stringify(help), /agent update/);
});

test('agent list, show and whoami are readable by a reader', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'rita', kind: 'x', role: 'reader' });
  const list = await env.ok('agent list', {}, { as: 'rita' });
  assert.deepEqual(list.items.map((a: { name: string }) => a.name), ['system', 'tester', 'rita']);
  const shown = await env.ok('agent show', { name: 'tester' }, { as: 'rita' });
  assert.equal(shown.role, 'admin');
  const me = await env.ok('agent whoami', {}, { as: 'rita' });
  assert.equal(me.name, 'rita');
  assert.equal(me.role, 'reader');
  const missing = failure(await env.run('agent show', { name: 'ghost' }));
  assert.equal(missing.code, 'not_found');
  assert.match(missing.hint, /agent list/);
});

test('agent update needs admin and attestation; the attestation text is stored on the op', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  assert.equal(failure(await env.run('agent update', { name: 'wendy', role: 'admin' }, { as: 'wendy', attestHuman: 'yes' })).code, 'permission_denied');
  assert.equal(failure(await env.run('agent update', { name: 'wendy', role: 'reader' })).code, 'attestation_required');
  assert.equal(raw(env, "SELECT role FROM agents WHERE name = 'wendy'")[0]!.role, 'writer');
  const words = 'Sam said: "yes, make wendy a reader"\nthanks';
  const updated = await env.ok('agent update', { name: 'wendy', role: 'reader', email_send: 'ask' }, { attestHuman: words });
  assert.equal(updated.role, 'reader');
  assert.equal(updated.email_send, 'ask');
  const op = raw(env, "SELECT attest_human, ok FROM audit_op WHERE command = 'agent update' AND ok = 1")[0]!;
  assert.equal(op.attest_human, words);
  const back = await env.ok('agent update', { name: 'wendy', email_send: 'inherit' }, { attestHuman: 'ok' });
  assert.equal(back.email_send, null);
  assert.equal(failure(await env.run('agent update', { name: 'wendy', email_send: 'sometimes' }, { attestHuman: 'ok' })).code, 'validation');
  assert.equal(failure(await env.run('agent update', { name: 'wendy' }, { attestHuman: 'ok' })).code, 'validation');
  assert.equal(failure(await env.run('agent update', { name: 'ghost', role: 'reader' }, { attestHuman: 'ok' })).code, 'not_found');
});

test('an update that changes nothing writes no row change', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  const before = raw(env, 'SELECT * FROM audit_change').length;
  await env.ok('agent update', { name: 'wendy', role: 'writer', disabled: false }, { attestHuman: 'ok' });
  assert.equal(raw(env, 'SELECT * FROM audit_change').length, before);
});

test('disabled agent is refused; system agent cannot be updated', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  await env.ok('agent update', { name: 'wendy', disabled: true }, { attestHuman: 'ok' });
  assert.equal(failure(await env.run('agent list', {}, { as: 'wendy' })).code, 'agent_disabled');
  await env.ok('agent update', { name: 'wendy', disabled: false }, { attestHuman: 'ok' });
  assert.equal((await env.run('agent list', {}, { as: 'wendy' })).ok, true);

  const sys = failure(await env.run('agent update', { name: 'system', role: 'reader' }, { attestHuman: 'ok' }));
  assert.equal(sys.code, 'permission_denied');
  assert.match(sys.message, /system/);
  assert.equal(raw(env, "SELECT role, disabled FROM agents WHERE id = 'agt_system'")[0]!.role, 'admin');
  assert.equal(failure(await env.run('agent update', { name: 'system', disabled: true }, { attestHuman: 'ok' })).code, 'permission_denied');
});

test('the last enabled admin cannot be demoted or disabled; with two admins one can be demoted', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const snapshot = (): Row[] => raw(env, 'SELECT * FROM agents ORDER BY id');
  const before = snapshot();
  const changes = raw(env, 'SELECT * FROM audit_change').length;
  for (const change of [{ role: 'writer' }, { role: 'reader' }, { disabled: true }, { role: 'writer', disabled: true }]) {
    const err = failure(await env.run('agent update', { name: 'tester', ...change }, { attestHuman: 'ok' }));
    assert.equal(err.code, 'conflict', JSON.stringify(change));
    assert.match(err.hint, /another agent admin/);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(raw(env, 'SELECT * FROM audit_change').length, changes);
  // changes that keep the admin are fine
  await env.ok('agent update', { name: 'tester', role: 'admin', email_send: 'ask' }, { attestHuman: 'ok' });

  await env.ok('agent register', { name: 'second', kind: 'x' });
  await env.ok('agent update', { name: 'second', role: 'admin' }, { attestHuman: 'ok' });
  const demoted = await env.ok('agent update', { name: 'tester', role: 'writer' }, { attestHuman: 'ok' });
  assert.equal(demoted.role, 'writer');
  // now `second` is the only one left, and it is the one acting
  const last = failure(await env.run('agent update', { name: 'second', disabled: true }, { as: 'second', attestHuman: 'ok' }));
  assert.equal(last.code, 'conflict');
  // a disabled admin does not count: disabling one of two leaves one, and then that one is protected
  await env.ok('agent update', { name: 'tester', role: 'admin' }, { as: 'second', attestHuman: 'ok' });
  await env.ok('agent update', { name: 'tester', disabled: true }, { as: 'second', attestHuman: 'ok' });
  assert.equal(failure(await env.run('agent update', { name: 'second', role: 'reader' }, { as: 'second', attestHuman: 'ok' })).code, 'conflict');
});

test('agents cannot be deleted: there is no such command', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  assert.equal(env.registry.get('agent delete'), undefined);
  const out = await env.cli(['agent', 'delete', 'tester', '--as', 'tester']);
  assert.equal(out.code, 2);
});

test('policy get returns every key with its default; one key by name', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const all = await env.ok('policy get', {}, { as: 'tester' });
  const byKey = Object.fromEntries(all.items.map((i: { key: string; value: unknown }) => [i.key, i.value]));
  assert.deepEqual(Object.keys(byKey).sort(), Object.keys(POLICY_KEYS).sort());
  for (const [key, def] of Object.entries(POLICY_KEYS)) assert.deepEqual(byKey[key], def.default, key);
  assert.deepEqual(await env.ok('policy get', { key: 'email.send_mode' }), { key: 'email.send_mode', value: 'ask' });
  const missing = failure(await env.run('policy get', { key: 'no.such' }));
  assert.equal(missing.code, 'not_found');
  assert.match(missing.hint, /policy get/);
});

test('policy set validates the value and requires a reason and attestation', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const g = { reason: 'because', attestHuman: 'the person said so' };
  assert.equal(failure(await env.run('policy set', { key: 'email.send_mode', value: 'auto' }, { attestHuman: 'x' })).code, 'reason_required');
  assert.equal(failure(await env.run('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'x' })).code, 'attestation_required');
  const bad = failure(await env.run('policy set', { key: 'email.send_mode', value: 'bogus' }, g));
  assert.equal(bad.code, 'validation');
  assert.match(bad.hint, /off, ask, auto/);
  assert.equal(failure(await env.run('policy set', { key: 'email.daily_cap', value: -1 }, g)).code, 'validation');
  assert.equal(failure(await env.run('policy set', { key: 'email.daily_cap', value: 1.5 }, g)).code, 'validation');
  assert.equal(failure(await env.run('policy set', { key: 'email.daily_cap', value: '10' }, g)).code, 'validation');
  assert.equal(failure(await env.run('policy set', { key: 'deals.default_currency', value: 'usd' }, g)).code, 'validation');
  const unknown = failure(await env.run('policy set', { key: 'no.such', value: 1 }, g));
  assert.equal(unknown.code, 'validation');
  assert.match(unknown.hint, /policy get/);
  assert.equal(failure(await env.run('policy set', { key: 'email.send_mode' }, g)).code, 'validation');
  assert.deepEqual(await env.ok('policy get', { key: 'email.send_mode' }), { key: 'email.send_mode', value: 'ask' });

  assert.deepEqual(await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, g), { key: 'email.send_mode', value: 'auto' });
  assert.deepEqual(await env.ok('policy get', { key: 'email.send_mode' }), { key: 'email.send_mode', value: 'auto' });
  const op = raw(env, "SELECT reason, attest_human FROM audit_op WHERE command = 'policy set' AND ok = 1")[0]!;
  assert.deepEqual(op, { reason: 'because', attest_human: 'the person said so' });
  assert.equal(failure(await env.run('policy set', { key: 'email.send_mode', value: 'off' }, { ...g, as: 'wendy' })).code, 'unknown_agent');
});

test('policy set: the anchor keys have their bounds and defaults', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const g = { reason: 'because', attestHuman: 'the person said so' };
  assert.deepEqual(await env.ok('policy get', { key: 'audit.anchor_path' }), { key: 'audit.anchor_path', value: null });
  assert.deepEqual(await env.ok('policy get', { key: 'audit.anchor_max_age_hours' }), { key: 'audit.anchor_max_age_hours', value: 168 });
  for (const value of [0, 87601, 1.5, '24', null]) assert.equal(failure(await env.run('policy set', { key: 'audit.anchor_max_age_hours', value }, g)).code, 'validation', String(value));
  assert.equal(failure(await env.run('policy set', { key: 'audit.anchor_path', value: 5 }, g)).code, 'validation');
  assert.equal(failure(await env.run('policy set', { key: 'audit.anchor_path', value: '/' + 'a'.repeat(4096) }, g)).code, 'validation');
  await env.ok('policy set', { key: 'audit.anchor_max_age_hours', value: 87600 }, g);
  assert.equal((await env.ok('policy get', { key: 'audit.anchor_max_age_hours' })).value, 87600);
});

test('policy set: setting the same value again changes no row', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const g = { reason: 'r', attestHuman: 'a' };
  const before = raw(env, 'SELECT * FROM audit_change').length;
  await env.ok('policy set', { key: 'email.daily_cap', value: 25 }, g);
  assert.equal(raw(env, 'SELECT * FROM audit_change').length, before);
});

test('policy set deals.stages must include won and lost, with no duplicates', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const g = { reason: 'r', attestHuman: 'a' };
  for (const value of [['lead', 'won'], ['lead', 'lost'], [], ['won', 'lost', 'won'], ['won', 'lost', 'Bad Stage'], ['won', 'lost', 5], 'won']) {
    assert.equal(failure(await env.run('policy set', { key: 'deals.stages', value }, g)).code, 'validation', JSON.stringify(value));
  }
  const out = await env.ok('policy set', { key: 'deals.stages', value: ['new', 'won', 'lost'] }, g);
  assert.deepEqual(out.value, ['new', 'won', 'lost']);
  assert.deepEqual((await env.ok('policy get', { key: 'deals.stages' })).value, ['new', 'won', 'lost']);
});

test('getPolicy falls back to the default when the stored value is missing, malformed or invalid', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const db = openDb(env.rt);
  try {
    assert.equal(getPolicy<string>(db.raw, 'email.send_mode'), 'ask');
    for (const bad of ['not json', '"bogus"', '7']) {
      withOp(env.rt, db, () => db.raw.prepare("UPDATE policy SET value = ? WHERE id = 'email.send_mode'").run(bad));
      assert.equal(getPolicy<string>(db.raw, 'email.send_mode'), 'ask', bad);
    }
    withOp(env.rt, db, () => db.raw.prepare("UPDATE policy SET value = '\"off\"' WHERE id = 'email.send_mode'").run());
    assert.equal(getPolicy<string>(db.raw, 'email.send_mode'), 'off');
    withOp(env.rt, db, () => db.raw.prepare("UPDATE policy SET id = 'zzz' WHERE id = 'email.daily_cap'").run());
    assert.equal(getPolicy<number>(db.raw, 'email.daily_cap'), 25);
    assert.throws(() => getPolicy(db.raw, 'no.such'), /no\.such/);
  } finally { db.close(); }
});

test('agent register help is short and runnable, and a bad role gets a hint that names the roles and how an admin is made', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const def = env.registry.get('agent register')!;
  assert.ok(def.summary.length <= 60, def.summary);
  assert.match(def.args.properties!.role!.description!, /agent update <name> --role admin/);
  for (const role of ['root', 5, 'admin']) {
    const refused = failure(await env.run('agent register', { name: 'zed', kind: 'x', role }));
    assert.equal(refused.code, 'validation', String(role));
    assert.match(refused.hint, /reader or writer/, String(role));
    assert.match(refused.hint, /agent update <name> --role admin --attest-human/, String(role));
    assert.match(refused.hint, /acrm help agent register/, String(role));
  }
  assert.equal(raw(env, "SELECT * FROM agents WHERE name = 'zed'").length, 0);
});

/** Splits a command line as a POSIX shell would for these examples: quotes, and a redirect from a file at the end. */
function shellWords(line: string): { words: string[]; stdinFrom: string | null } {
  const words: string[] = [];
  let stdinFrom: string | null = null;
  const re = /\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)"|(<)\s+(\S+)|(\S+))/gy;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null && m[0] !== '') {
    if (m[3] !== undefined) { stdinFrom = m[4]!; continue; }
    words.push(m[1] ?? m[2]?.replace(/\\(.)/g, '$1') ?? m[5]!);
  }
  return { words, stdinFrom };
}

test('every example of every command is a command line that runs: no trailing note, and the CLI parses it', () => {
  const registry = buildRegistry();
  let count = 0;
  for (const def of registry.list()) {
    for (const example of def.examples ?? []) {
      count += 1;
      assert.doesNotMatch(example, /\s\(.*\)\s*$/, `${def.name}: no trailing note: ${example}`);
      // `echo '<json>' | acrm ...` feeds stdin from a pipe: the command line is what follows the pipe.
      const piped = example.indexOf(' | acrm ');
      const { words, stdinFrom } = shellWords(piped >= 0 ? example.slice(piped + 3) : example);
      assert.equal(words[0], 'acrm', example);
      let parsed: ReturnType<typeof parseArgv>;
      // A whole-word placeholder (<seq>, <code>) stands for a value the agent fills in; 1 fits every type a placeholder stands for here.
      try { parsed = parseArgv(words.slice(1).map((w) => (/^<[^<>]+>$/.test(w) ? '1' : w)), registry); } catch (e) { assert.fail(`${def.name}: the CLI refuses its example ${example}: ${(e as Error).message}`); }
      if (stdinFrom !== null) assert.equal(parsed.stdinJson, true, `an example that reads a file on stdin passes --json -: ${example}`);
    }
  }
  assert.ok(count > 60, `${count} examples`);
});
