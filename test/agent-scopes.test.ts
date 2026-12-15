import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readScope, scopeRefusal } from '../src/core/scope.ts';
import { addAccount, makeEnv, mcpSession } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const ATTEST = { attestHuman: 'the owner said yes' };

const failure = (e: Envelope): { code: string; message: string; hint: string; details?: any } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string; details?: any } }).error;
};
const count = (env: TestEnv, table: string): number => {
  const db = env.openRaw();
  try { return (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); }
};
const lastOp = (env: TestEnv): { agent_name: string; result_summary: string | null; error_code: string | null } => {
  const db = env.openRaw();
  try { return { ...(db.raw.prepare('SELECT agent_name, result_summary, error_code FROM audit_op ORDER BY seq DESC LIMIT 1').get() as any) }; } finally { db.close(); }
};

/** Hestia's wrapper script (tools/sekretariat/crm.sh), written as a scope. */
const HESTIA = {
  allow: ['search', 'context', 'person *', 'company *', 'activity *', 'task add', 'task list'],
  deny: ['* delete', '* --tier', '* --do-not-email', '* --force'],
};

async function hestia(env: TestEnv): Promise<void> {
  await env.ok('agent register', { name: 'hestia', kind: 'hermes', role: 'writer' });
  await env.ok('agent scope', { name: 'hestia', ...HESTIA }, ATTEST);
}
const as = { as: 'hestia' };

test('the wrapper script as a scope: what it allowed runs, everything else is refused with the rule, logged, and changes nothing', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await hestia(env);
  const erika = await env.ok('person upsert', { name: 'Erika Muster', email: 'erika@muster.de', tags: ['interessent'] }, as);
  await env.ok('company upsert', { name: 'Muster GmbH', domain: 'muster.de' }, as);
  await env.ok('activity add', { kind: 'email', person_id: erika.id, body: 'Anfrage' }, as);
  await env.ok('task add', { title: 'Nachfassen', person_id: erika.id }, as);
  await env.ok('search', { query: 'erika' }, as);
  await env.ok('context', { id: erika.id }, as);
  await env.ok('task list', {}, as);
  await env.ok('agent whoami', {}, as);

  const before = { people: count(env, 'people'), deals: count(env, 'deals') };
  const refused: [string, Record<string, unknown>, string][] = [
    ['person delete', { id: erika.id }, 'deny * delete'],
    ['person delete', { id: erika.id, force: true }, 'deny * delete'],
    ['person update', { id: erika.id, tier: 'key' }, 'deny * --tier'],
    ['person upsert', { email: 'erika@muster.de', do_not_email: true }, 'deny * --do-not-email'],
    ['person add', { name: 'X', do_not_email: false }, 'deny * --do-not-email'],
    ['deal add', { title: 'Big deal' }, 'allow'],
    ['email draft', { to: ['a@b.example'], subject: 's', body_text: 'b' }, 'allow'],
    ['policy get', {}, 'allow'],
    ['audit log', {}, 'allow'],
    ['agent list', {}, 'allow'],
    ['task done', { id: 'tsk_x' }, 'allow'],
    ['brief', {}, 'allow'],
    ['batch', { commands: [{ command: 'person add', args: { name: 'Y' } }] }, 'allow'],
  ];
  for (const [command, args, rule] of refused) {
    const err = failure(await env.run(command, args, as));
    assert.equal(err.code, 'permission_denied', command);
    assert.deepEqual(err.details, { reason: 'scope', rule }, `${command} ${JSON.stringify(args)}`);
    const op = lastOp(env);
    assert.equal(op.agent_name, 'hestia');
    assert.deepEqual(JSON.parse(op.result_summary!), { reason: 'scope', rule });
  }
  assert.deepEqual({ people: count(env, 'people'), deals: count(env, 'deals') }, before);
});

test('arguments are judged as sent: a default does not count, an argument inside --json does', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  await env.ok('agent scope', { name: 'wendy', deny: ['task list --status', 'person add --tags'] }, ATTEST);
  await env.ok('task list', {}, { as: 'wendy' });
  assert.equal(failure(await env.run('task list', { status: 'open' }, { as: 'wendy' })).details.rule, 'deny task list --status');
  const viaJson = await env.cli(['person', 'add', '--json', '{"name":"Ada","tags":["vip"]}', '--as', 'wendy']);
  assert.equal(viaJson.code, 4);
  assert.equal(JSON.parse(viaJson.stdout).error.details.rule, 'deny person add --tags');
  assert.equal((await env.cli(['person', 'add', '--name', 'Ada', '--as', 'wendy'])).code, 0);
});

test('every batch entry answers to the scope: the batch is refused at that entry and writes nothing; a dry run lists it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  await env.ok('agent scope', { name: 'wendy', allow: ['batch', 'person *'], deny: ['person delete'] }, ATTEST);
  const ada = await env.ok('person add', { name: 'Ada' });
  const commands = [{ command: 'person add', args: { name: 'B' } }, { command: 'company add', args: { name: 'C' } }, { command: 'person delete', args: { id: ada.id } }];
  const err = failure(await env.run('batch', { commands }, { as: 'wendy' }));
  assert.equal(err.code, 'permission_denied');
  assert.deepEqual(err.details, { reason: 'scope', rule: 'allow', index: 1 });
  assert.deepEqual(JSON.parse(lastOp(env).result_summary!), { reason: 'scope', rule: 'allow', index: 1 });
  assert.equal(count(env, 'people'), 1);
  assert.equal(count(env, 'companies'), 0);
  const dry = (await env.run('batch', { commands, dry_run: true }, { as: 'wendy' }) as any).data;
  assert.deepEqual(dry.errors.map((e: any) => [e.index, e.details.rule]), [[1, 'allow'], [2, 'deny person delete']]);
});

test('over MCP the same rules hold for every tool, including the send', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'wendy' } });
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  await env.ok('agent scope', { name: 'wendy', deny: ['email send', '* delete'] }, ATTEST);
  await addAccount(env);
  const draft = await env.ok('email draft', { to: ['a@b.example'], subject: 's', body_text: 'b' }, { as: 'wendy' });
  const mcp = mcpSession(env);
  t.after(() => mcp.end());
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => JSON.parse((await mcp.request('tools/call', { name, arguments: args })).result.content[0].text);
  assert.equal((await call('acrm_send_email', { email_id: draft.id, reason: 'x' })).error.details.rule, 'deny email send');
  assert.equal((await call('acrm_run', { command: 'email delete', args: { id: draft.id } })).error.details.rule, 'deny * delete');
  assert.equal((await call('acrm_run', { command: 'email get', args: { id: draft.id } })).ok, true);
});

test('agent scope checks its rules and keeps them in one spelling', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ allow: ['persn *'] }, /did you mean/],
    [{ allow: ['person add --name'] }, /allow rules name commands only/],
    [{ deny: ['deal * --do-not-email'] }, /takes --do-not-email/],
    [{ deny: ['person; rm -rf'] }, /not a scope rule/],
    [{ deny: ['a b c'] }, /not a scope rule/],
    [{}, /nothing to change/],
    [{ allow: ['search'], clear: true }, /cannot be combined/],
  ];
  for (const [args, hint] of bad) {
    const err = failure(await env.run('agent scope', { name: 'wendy', ...args }, ATTEST));
    assert.equal(err.code, 'validation', JSON.stringify(args));
    assert.match(`${err.message} ${err.hint}`, hint, JSON.stringify(args));
  }
  const set = await env.ok('agent scope', { name: 'wendy', allow: ['  Person   *', 'person *', 'search'], deny: ['* --do_not_email', 'EMAIL SEND'] }, ATTEST);
  assert.deepEqual(set.scope, { allow: ['person *', 'search'], deny: ['* --do-not-email', 'email send'] });
  assert.deepEqual((await env.ok('agent show', { name: 'wendy' })).scope, set.scope);
  assert.equal((await env.ok('agent scope', { name: 'wendy', clear: true }, ATTEST)).scope, null);
});

test('an admin has no scope: it cannot be given one, and a scoped agent is not made admin until the scope is cleared', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  assert.equal(failure(await env.run('agent scope', { name: 'tester', deny: ['* delete'] }, ATTEST)).code, 'conflict');
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  await env.ok('agent scope', { name: 'wendy', deny: ['* delete'] }, ATTEST);
  assert.equal(failure(await env.run('agent update', { name: 'wendy', role: 'admin' }, ATTEST)).code, 'conflict');
  await env.ok('agent scope', { name: 'wendy', clear: true }, ATTEST);
  assert.equal((await env.ok('agent update', { name: 'wendy', role: 'admin' }, ATTEST)).role, 'admin');
});

test('agent scope is sensitive and admin only, cannot be reverted, and a scoped agent cannot change its own scope', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'x' });
  assert.equal(failure(await env.run('agent scope', { name: 'wendy', deny: ['* delete'] })).code, 'attestation_required');
  assert.equal(failure(await env.run('agent scope', { name: 'wendy', clear: true }, { as: 'wendy', ...ATTEST })).code, 'permission_denied');
  const set = await env.run('agent scope', { name: 'wendy', deny: ['* delete'] }, ATTEST);
  assert.equal(failure(await env.run('audit revert', { op: set.op! }, { reason: 'undo' })).code, 'not_revertible');
  assert.equal(failure(await env.run('batch', { commands: [{ command: 'agent scope', args: { name: 'wendy', clear: true } }] })).code, 'usage');
});

test('a scope and a key together: the agent that reads mail can neither borrow a name nor step outside its scope', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await hestia(env);
  const dir = join(dirname(env.home), 'keys');
  mkdirSync(dir);
  const file = join(realpathSync(dir), 'hestia.key');
  await env.ok('key issue', { name: 'hestia', out: file }, ATTEST);
  env.rt.env.ACRM_AGENT_KEY_FILE = file;
  try {
    assert.equal(failure(await env.run('person delete', { id: 'per_x' }, { as: 'tester' })).details.reason, 'key_mismatch');
    assert.equal(failure(await env.run('person delete', { id: 'per_x' }, { as: 'hestia' })).details.rule, 'deny * delete');
    assert.equal((await env.run('person add', { name: 'Erika' }, { as: 'hestia' })).ok, true);
  } finally { delete env.rt.env.ACRM_AGENT_KEY_FILE; }
});

test('a damaged stored scope refuses everything except agent whoami; no scope refuses nothing', () => {
  for (const text of ['not json', '{"allow":"person *"}', '[]', '{"allow":[1],"deny":[]}']) {
    const damaged = readScope(text)!;
    assert.notEqual(scopeRefusal(damaged, 'person list', {}), null, text);
    assert.equal(scopeRefusal(damaged, 'agent whoami', {}), null, text);
  }
  assert.equal(readScope(null), null);
  assert.notEqual(scopeRefusal({ allow: [], deny: ['bad rule!'] }, 'search', {}), null, 'a stored rule that no longer parses refuses');
  assert.equal(scopeRefusal({ allow: [], deny: [] }, 'person delete', { force: true }), null);
  assert.equal(scopeRefusal({ allow: ['*'], deny: [] }, 'person delete', {}), null);
  assert.notEqual(scopeRefusal({ allow: ['* *'], deny: [] }, 'search', {}), null, '* * matches two-word commands only');
});
