import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { STAKEHOLDER_ROLES } from '../src/commands/stakeholders.ts';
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

interface Fixture { person: string; person2: string; company: string; company2: string; deal: string; activity: string; task: string; draft: string; draft2: string; template: string; revertible: string; dir: string; stakeDeal: string; stakePeople: string[]; stakeholder: string; relation: string; product: string; product2: string; item: string; item2: string; itemDeal: string }
/**
 * Every argument with an `enum` (or an array whose items have one) is swept: the command runs once more for each allowed value, so a handler
 * that behaves differently for one value cannot hide behind the base arguments. `unique` names an argument made different on each run (a name
 * that must not repeat); `per` adds arguments for one value (keyed by its JSON); `skip` names values the fixture cannot run, with the reason.
 */
interface Entry {
  args: Record<string, unknown>; globals?: Globals; fails?: { code: string; why: string };
  unique?: string; per?: Record<string, Record<string, unknown>>; skip?: { values: unknown[]; why: string };
}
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
  'tier list': () => ({ args: {} }),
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
  'template get': (f) => ({ args: { id: f.template } }),
  'template list': () => ({ args: {} }),
  'account list': () => ({ args: {} }),
  'suppression list': () => ({ args: {} }),
  search: () => ({ args: { query: 'ada' } }),
  context: (f) => ({ args: { id: f.person } }),
  brief: () => ({ args: {} }),
  'cadence due': () => ({ args: {} }),
  'report pipeline': () => ({ args: {} }),
  'report won': () => ({ args: {} }),
  'report activity': () => ({ args: {} }),
  'person duplicates': () => ({ args: {} }),
  'audit log': () => ({ args: {} }),
  'audit show': (f) => ({ args: { op: f.revertible } }),
  'audit history': (f) => ({ args: { id: f.company } }),
  'audit verify': () => ({ args: {} }),
  'audit head': () => ({ args: {} }),
  backup: (f) => ({ args: { out: join(f.dir, 'backup.db') } }),
  export: (f) => ({ args: { out: join(f.dir, 'export.jsonl') } }),
  'person export': (f) => ({ args: { id: f.person2, out: join(f.dir, 'person.json') } }),
  'csv export': (f) => ({ args: { entity: 'person', out: join(f.dir, 'people.csv') }, per: Object.fromEntries(['person', 'company', 'deal', 'activity', 'task', 'stakeholder', 'relation', 'product', 'item'].map((e) => [JSON.stringify(e), { out: join(f.dir, `${e}-sweep.csv`) }])) }),
  'key recover': (f) => ({ args: { name: 'tester', out: join(f.dir, 'recovered.key') }, fails: { code: 'permission_denied', why: 'it runs only when a person types back a code at a terminal, which this table has not; test/key-recover.test.ts runs it confirmed' } }),
  setup: () => ({ args: { agent_name: 'wendy', harness: 'generic', no_link: true, skill: 'skip' }, unique: 'agent_name', per: { '"write"': { harness: 'claude-code' } } }),
  'agent register': () => ({ args: { name: 'rita', kind: 'x' }, unique: 'name' }),
  'tier add': () => ({ args: { name: 'vip', cadence_days: 14 } }),
  'tier set': () => ({ args: { name: 'vip', cadence_days: 21 } }),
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
  'activity update': (f) => ({ args: { id: f.activity, body: 'Edited note' }, skip: { values: [null], why: 'kind is required, so null is refused with validation' } }),
  'task add': (f) => ({ args: { title: 'Follow up', person_id: f.person } }),
  'task update': (f) => ({ args: { id: f.task, title: 'Follow up soon' }, skip: { values: [null], why: 'status is required, so null is refused with validation' } }),
  'task done': (f) => ({ args: { id: f.task } }),
  'email draft': () => ({ args: { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi Ada' } }),
  'email update': (f) => ({ args: { id: f.draft, subject: 'Hello again' } }),
  'template add': () => ({ args: { name: 'welcome', subject: 'Welcome, {{first_name|friend}}', body_text: 'Hi {{first_name|there}}' } }),
  'template update': (f) => ({ args: { id: f.template, subject: 'Hi again {{first_name}}' } }),
  'template upsert': () => ({ args: { name: 'welcome', subject: 'Welcome back', body_text: 'Hi' } }),
  'field add': () => ({
    args: { entity: 'person', key: 'sweep', type: 'text' },
    per: {
      '"person"': { key: 'k_person' }, '"company"': { key: 'k_company' }, '"deal"': { key: 'k_deal' },
      '"text"': { key: 'k_text' }, '"number"': { key: 'k_number' }, '"date"': { key: 'k_date' }, '"choice"': { key: 'k_choice', choices: ['a', 'b'] }, '"boolean"': { key: 'k_boolean' },
    },
  }),
  'field list': () => ({ args: {} }),
  'field update': () => ({ args: { entity: 'person', key: 'note_kind', description: 'what kind of note' } }),
  'field delete': () => ({ args: { entity: 'person', key: 'gone' }, per: { '"person"': { key: 'gone_person' }, '"company"': { key: 'gone_company' }, '"deal"': { key: 'gone_deal' } } }),
  'stakeholder add': (f) => ({
    args: { deal_id: f.stakeDeal, person_id: f.stakePeople[0], role: 'champion' },
    per: Object.fromEntries(STAKEHOLDER_ROLES.map((role, i) => [JSON.stringify(role), { person_id: f.stakePeople[i + 1] }])),
  }),
  'stakeholder get': (f) => ({ args: { id: f.stakeholder } }),
  'stakeholder list': (f) => ({ args: { deal_id: f.stakeDeal } }),
  'stakeholder update': (f) => ({ args: { id: f.stakeholder, note: 'signs above 50k' }, skip: { values: [null], why: 'role is required, so null is refused with validation' } }),
  'relation add': (f) => ({ args: { person_id: f.stakePeople[0], kind: 'reports_to', other_person_id: f.stakePeople[1] }, per: { '"reports_to"': { other_person_id: f.stakePeople[2] } } }),
  'relation get': (f) => ({ args: { id: f.relation } }),
  'relation list': (f) => ({ args: { involving: f.stakePeople[0] } }),
  'relation update': (f) => ({ args: { id: f.relation, note: 'met at the conference' }, skip: { values: [null], why: 'kind is required, so null is refused with validation' } }),
  'email record': () => ({ args: { to: ['ada@example.com'], subject: 'Earlier', body_text: 'Sent by hand', sent_at: '2026-01-01T00:00:00Z' } }),
  'email received': () => ({ args: { from: 'ada@example.com', subject: 'Re: Earlier', body_text: 'Thanks', message_id: '<r1@example.com>' } }),
  'suppression add': () => ({ args: { address: 'stop@example.com' }, globals: { reason: 'asked to stop' } }),
  batch: () => ({ args: { commands: [{ command: 'person upsert', args: { name: 'Bo', email: 'bo@example.com' } }] }, globals: { reason: 'import' } }),
  'audit revert': (f) => ({ args: { op: f.revertible }, globals: { reason: 'undo that' } }),
  'person merge': (f) => ({ args: { id: f.person, from: f.person2 } }),
  'company merge': (f) => ({ args: { id: f.company, from: f.company2 } }),
  'company tree': (f) => ({ args: { id: f.company } }),
  'view save': () => ({ args: { name: 'open-deals', command: 'deal list', filter: { open: true } }, unique: 'name' }),
  'view get': () => ({ args: { name: 'kept' } }),
  'view list': () => ({ args: {} }),
  'view run': () => ({ args: { name: 'kept' } }),
  'view delete': () => ({ args: { name: 'to-delete' } }),
  'pipeline add': () => ({ args: { name: 'partners', stages: ['intro', 'pilot', 'won', 'lost'] }, unique: 'name' }),
  'pipeline get': () => ({ args: { name: 'hiring' } }),
  'pipeline list': () => ({ args: {} }),
  'pipeline update': () => ({ args: { name: 'hiring', win_probability: { offer: 0.6 } } }),
  'pipeline delete': () => ({ args: { name: 'empty' } }),
  'product add': () => ({ args: { name: 'Seat', sku: 'SEAT', price: 49 }, unique: 'sku' }),
  'product get': (f) => ({ args: { id: f.product } }),
  'product list': () => ({ args: {} }),
  'product update': (f) => ({ args: { id: f.product, price: 59 } }),
  'product delete': (f) => ({ args: { id: f.product2 } }),
  'product upsert': () => ({ args: { sku: 'UPS-1', name: 'Upserted', price: 5 } }),
  'item add': (f) => ({ args: { deal_id: f.itemDeal, product_id: f.product, quantity: 2 } }),
  'item get': (f) => ({ args: { id: f.item } }),
  'item list': (f) => ({ args: { deal_id: f.itemDeal } }),
  'item update': (f) => ({ args: { id: f.item, quantity: 3 } }),
  'item delete': (f) => ({ args: { id: f.item2 } }),
  'automation add': () => ({ args: { name: 'auto', on: 'deal_added', add_tag: 'fresh' }, unique: 'name', per: { '"deal_stage"': { stage: 'proposal' } } }),
  'automation get': () => ({ args: { name: 'kept-auto' } }),
  'automation list': () => ({ args: {} }),
  'automation update': () => ({ args: { name: 'kept-auto', add_tag: 'other', stage: null }, per: { '"deal_stage"': { stage: 'proposal' } } }),
  'automation delete': () => ({ args: { name: 'gone-auto' } }),
  'email delete': (f) => ({ args: { id: f.draft2 } }),
  'stakeholder delete': (f) => ({ args: { id: f.stakeholder } }),
  'relation delete': (f) => ({ args: { id: f.relation } }),
  'template delete': (f) => ({ args: { id: f.template } }),
  'activity delete': (f) => ({ args: { id: f.activity } }),
  'task delete': (f) => ({ args: { id: f.task } }),
  'deal delete': (f) => ({ args: { id: f.deal } }),
  'person delete': (f) => ({ args: { id: f.person, force: true }, globals: { reason: 'clean up' } }),
  'company delete': (f) => ({ args: { id: f.company, force: true }, globals: { reason: 'clean up' } }),
};

test('every ordinary command (not sensitive, not a send), with every value of every enum argument, reaches its handler without an attestation, and none asks for one', async (t) => {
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
  mkdirSync(join(env.home, 'exports'), { recursive: true });
  const fixture: Fixture = {
    person, company,
    person2: (await env.ok('person add', { name: 'Ada L.' })).id,
    company2: (await env.ok('company add', { name: 'Engines (old)' })).id,
    deal: (await env.ok('deal add', { title: 'Pilot, 20 seats', company_id: company })).id,
    activity: (await env.ok('activity add', { body: 'Intro call', person_id: person })).id,
    task: (await env.ok('task add', { title: 'Send the quote', person_id: person })).id,
    draft: (await env.ok('email draft', { to: ['ada.l@example.com'], subject: 'Quote', body_text: 'Hi' })).id,
    draft2: (await env.ok('email draft', { to: ['ada.l@example.com'], subject: 'Spare', body_text: 'Hi' })).id,
    template: (await env.ok('template add', { name: 'intro', subject: 'Hi {{first_name}}', body_text: 'Hello {{first_name|there}}' })).id,
    revertible: '',
    dir: join(env.home, 'exports'), // files may not be written directly in the home
    stakeDeal: (await env.ok('deal add', { title: 'With stakeholders' })).id,
    stakePeople: [],
    stakeholder: '', relation: '', product: '', product2: '', item: '', item2: '', itemDeal: '',
  };
  for (let i = 0; i < STAKEHOLDER_ROLES.length + 3; i++) fixture.stakePeople.push((await env.ok('person add', { name: `Stake ${i}` })).id);
  const [s1, s2] = fixture.stakePeople.slice(-2) as [string, string];
  fixture.stakeholder = (await env.ok('stakeholder add', { deal_id: fixture.stakeDeal, person_id: s1, role: 'buyer' })).id;
  fixture.relation = (await env.ok('relation add', { person_id: s1, kind: 'knows', other_person_id: s2 })).id;
  // declared fields for field update (on every entity) and field delete (one per call)
  for (const entity of ['person', 'company', 'deal']) {
    await env.ok('field add', { entity, key: 'note_kind', type: 'text' });
    await env.ok('field add', { entity, key: `gone_${entity}`, type: 'text' });
  }
  await env.ok('field add', { entity: 'person', key: 'gone', type: 'number' });
  await env.ok('view save', { name: 'kept', command: 'person list', filter: { limit: 5 } });
  await env.ok('pipeline add', { name: 'hiring', stages: ['sourced', 'offer', 'won', 'lost'] });
  await env.ok('pipeline add', { name: 'empty', stages: ['a', 'won', 'lost'] });
  fixture.product = (await env.ok('product add', { name: 'Seat licence', sku: 'SEAT-FIX', price: 49 })).id;
  fixture.product2 = (await env.ok('product add', { name: 'Spare', price: 1 })).id;
  await env.ok('automation add', { name: 'kept-auto', on: 'deal_added', add_tag: 'fresh' });
  await env.ok('automation add', { name: 'gone-auto', on: 'person_added', task_title: 'Say hello to {{person}}' });
  fixture.itemDeal = (await env.ok('deal add', { title: 'With line items' })).id;
  fixture.item = (await env.ok('item add', { deal_id: fixture.itemDeal, product_id: fixture.product })).id;
  fixture.item2 = (await env.ok('item add', { deal_id: fixture.itemDeal, name: 'Setup', unit_price: 100 })).id;
  await env.ok('view save', { name: 'to-delete', command: 'search', filter: { query: 'ada' } });
  // the op that made a company, for audit show and audit revert
  await env.ok('company add', { name: 'To undo', domain: 'undo.example' });
  const ops = await env.ok('audit log', { command: 'company add', limit: 1 });
  fixture.revertible = ops.items[0].op;

  for (const [name, entryFor] of Object.entries(TABLE)) {
    const entry = entryFor(fixture);
    if (entry.fails) assert.ok(!['validation', 'usage'].includes(entry.fails.code) && entry.fails.why.length > 0, `${name}: a named failure must not be validation or usage, and needs a reason`);
    const calls = [entry.args];
    for (const [arg, schema] of Object.entries(registry.get(name)!.args.properties ?? {})) {
      const values = schema.enum ?? schema.items?.enum;
      if (values === undefined) continue;
      for (const v of values) {
        if (entry.skip?.values.includes(v)) continue;
        const call: Record<string, unknown> = { ...entry.args, ...entry.per?.[JSON.stringify(v)], [arg]: schema.enum ? v : [v] };
        if (entry.unique !== undefined) call[entry.unique] = `${String(entry.args[entry.unique])}-${arg.replaceAll('_', '-')}-${String(v)}`;
        calls.push(call);
      }
    }
    for (const args of calls) {
      const answer = await env.run(name, args, entry.globals ?? {});
      const shown = `${name} ${JSON.stringify(args)}: ${JSON.stringify(answer)}`;
      if (answer.ok) { assert.equal(entry.fails, undefined, `${name} succeeded but the table expects ${entry.fails?.code}`); continue; }
      assert.notEqual(answer.error.code, 'attestation_required', shown);
      assert.ok(entry.fails !== undefined && answer.error.code === entry.fails.code, `the handler was not reached or failed unexpectedly: ${shown}`);
    }
  }
});
