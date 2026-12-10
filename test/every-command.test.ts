import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildRegistry } from '../src/commands/index.ts';
import type { Globals } from '../src/core/types.ts';
import { addAccount, makeEnv } from './helpers.ts';

/**
 * Every registered command that is neither sensitive nor a send runs here with valid arguments and no attestation. It must not answer
 * `attestation_required`, and its handler must be reached: the answer is `ok`, or a failure the entry names in advance with a reason.
 * `validation` and `usage` may not be named: they mean the handler never ran.
 *
 * The arguments are hand-written, not taken from the definitions' `examples`: those are command-line text with placeholders (`per_<id>`),
 * flags in several forms and notes after the command, which cannot be run as they stand.
 */

interface Fixture { person: string; company: string; deal: string; activity: string; task: string; draft: string; draft2: string; revertible: string; dir: string }
// `sweep`: also run the command once for every value the schema allows for that argument, naming `unique` differently each time (a granted role, say).
interface Entry { args: Record<string, unknown>; globals?: Globals; fails?: { code: string; why: string }; sweep?: { arg: string; unique: string } }
type Table = Record<string, (f: Fixture) => Entry>;

// Read commands first, then writes, then the commands that remove what the others used; the order is the table's order.
const TABLE: Table = {
  version: () => ({ args: {} }),
  help: () => ({ args: { command: 'person add' } }),
  doctor: () => ({ args: {} }),
  'agent list': () => ({ args: {} }),
  'agent show': () => ({ args: { name: 'tester' } }),
  'agent whoami': () => ({ args: {} }),
  'policy get': () => ({ args: {} }),
  'person get': (f) => ({ args: { id: f.person } }),
  'person list': () => ({ args: {} }),
  'company get': (f) => ({ args: { id: f.company } }),
  'company list': () => ({ args: {} }),
  'deal get': (f) => ({ args: { id: f.deal } }),
  'deal list': () => ({ args: {} }),
  'activity get': (f) => ({ args: { id: f.activity } }),
  'activity list': () => ({ args: {} }),
  'task get': (f) => ({ args: { id: f.task } }),
  'task list': () => ({ args: {} }),
  'email get': (f) => ({ args: { id: f.draft } }),
  'email list': () => ({ args: {} }),
  'account list': () => ({ args: {} }),
  'suppression list': () => ({ args: {} }),
  search: () => ({ args: { query: 'ada' } }),
  context: (f) => ({ args: { id: f.person } }),
  brief: () => ({ args: {} }),
  'audit log': () => ({ args: {} }),
  'audit show': (f) => ({ args: { op: f.revertible } }),
  'audit history': (f) => ({ args: { id: f.company } }),
  'audit verify': () => ({ args: {} }),
  'audit head': () => ({ args: {} }),
  export: (f) => ({ args: { out: join(f.dir, 'export.jsonl') } }),
  setup: () => ({ args: { agent_name: 'wendy', harness: 'generic', no_link: true, skill: 'skip' } }),
  'agent register': () => ({ args: { name: 'rita', kind: 'x' }, sweep: { arg: 'role', unique: 'name' } }),
  'person add': () => ({ args: { name: 'Grace', email: 'grace@example.com' } }),
  'person update': (f) => ({ args: { id: f.person, name: 'Ada L' } }),
  'person upsert': () => ({ args: { name: 'Ada', email: 'ada@example.com' } }),
  'company add': () => ({ args: { name: 'Beta Ltd', domain: 'beta.example' } }),
  'company update': (f) => ({ args: { id: f.company, name: 'Engines Ltd' } }),
  'company upsert': () => ({ args: { name: 'Engines', domain: 'engines.example' } }),
  'deal add': (f) => ({ args: { title: 'Second deal', company_id: f.company } }),
  'deal update': (f) => ({ args: { id: f.deal, title: 'Pilot, 25 seats' } }),
  'deal move': (f) => ({ args: { id: f.deal, stage: 'qualified' } }),
  'activity add': (f) => ({ args: { body: 'Called back', person_id: f.person } }),
  'activity update': (f) => ({ args: { id: f.activity, body: 'Edited note' } }),
  'task add': (f) => ({ args: { title: 'Follow up', person_id: f.person } }),
  'task update': (f) => ({ args: { id: f.task, title: 'Follow up soon' } }),
  'task done': (f) => ({ args: { id: f.task } }),
  'email draft': () => ({ args: { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi Ada' } }),
  'email update': (f) => ({ args: { id: f.draft, subject: 'Hello again' } }),
  'email record': () => ({ args: { to: ['ada@example.com'], subject: 'Earlier', body_text: 'Sent by hand', sent_at: '2026-01-01T00:00:00Z' } }),
  'suppression add': () => ({ args: { address: 'stop@example.com' }, globals: { reason: 'asked to stop' } }),
  batch: () => ({ args: { commands: [{ command: 'person upsert', args: { name: 'Bo', email: 'bo@example.com' } }] }, globals: { reason: 'import' } }),
  'audit revert': (f) => ({ args: { op: f.revertible }, globals: { reason: 'undo that' } }),
  'email delete': (f) => ({ args: { id: f.draft2 } }),
  'activity delete': (f) => ({ args: { id: f.activity } }),
  'task delete': (f) => ({ args: { id: f.task } }),
  'deal delete': (f) => ({ args: { id: f.deal } }),
  'person delete': (f) => ({ args: { id: f.person, force: true }, globals: { reason: 'clean up' } }),
  'company delete': (f) => ({ args: { id: f.company, force: true }, globals: { reason: 'clean up' } }),
};

test('every ordinary command (not sensitive, not a send) reaches its handler without an attestation, and none asks for one', async (t) => {
  const registry = buildRegistry();
  const ordinary = registry.list().filter((d) => !d.sensitive && !d.sends).map((d) => d.name);
  const missing = ordinary.filter((name) => !(name in TABLE));
  const stale = Object.keys(TABLE).filter((name) => !ordinary.includes(name));
  assert.deepEqual(missing, [], `ordinary commands with no entry in the every-command table: ${missing.join(', ')}`);
  assert.deepEqual(stale, [], `table entries for commands that are gone, or that are now sensitive or sends: ${stale.join(', ')}`);

  const env = makeEnv();
  t.after(env.dispose);
  await addAccount(env);
  const person = (await env.ok('person add', { name: 'Ada Lovelace', email: 'ada.l@example.com' })).id as string;
  const company = (await env.ok('company add', { name: 'Analytical Engines', domain: 'analytical.example' })).id as string;
  const fixture: Fixture = {
    person, company,
    deal: (await env.ok('deal add', { title: 'Pilot, 20 seats', company_id: company })).id,
    activity: (await env.ok('activity add', { body: 'Intro call', person_id: person })).id,
    task: (await env.ok('task add', { title: 'Send the quote', person_id: person })).id,
    draft: (await env.ok('email draft', { to: ['ada.l@example.com'], subject: 'Quote', body_text: 'Hi' })).id,
    draft2: (await env.ok('email draft', { to: ['ada.l@example.com'], subject: 'Spare', body_text: 'Hi' })).id,
    revertible: '',
    dir: env.home,
  };
  // the op that made a company, for audit show and audit revert
  await env.ok('company add', { name: 'To undo', domain: 'undo.example' });
  const ops = await env.ok('audit log', { command: 'company add', limit: 1 });
  fixture.revertible = ops.items[0].op;

  for (const [name, entryFor] of Object.entries(TABLE)) {
    const entry = entryFor(fixture);
    if (entry.fails) assert.ok(!['validation', 'usage'].includes(entry.fails.code) && entry.fails.why.length > 0, `${name}: a named failure must not be validation or usage, and needs a reason`);
    const allowed = entry.sweep === undefined ? [] : (registry.get(name)!.args.properties![entry.sweep.arg]!.enum ?? []);
    assert.ok(entry.sweep === undefined || allowed.length > 0, `${name}: nothing to sweep`);
    const calls = [entry.args, ...allowed.map((v) => ({ ...entry.args, [entry.sweep!.arg]: v, [entry.sweep!.unique]: `${String(entry.args[entry.sweep!.unique])}-${String(v)}` }))];
    for (const args of calls) {
      const answer = await env.run(name, args, entry.globals ?? {});
      const shown = `${name} ${JSON.stringify(args)}: ${JSON.stringify(answer)}`;
      if (answer.ok) { assert.equal(entry.fails, undefined, `${name} succeeded but the table expects ${entry.fails?.code}`); continue; }
      assert.notEqual(answer.error.code, 'attestation_required', shown);
      assert.ok(entry.fails !== undefined && answer.error.code === entry.fails.code, `the handler was not reached or failed unexpectedly: ${shown}`);
    }
  }
});
