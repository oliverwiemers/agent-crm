import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import type { Envelope, Globals } from '../../src/core/types.ts';
import type { TestEnv } from '../helpers.ts';

/** The ids that exist right now (`tiers` holds names, the way a command names a tier) (re-read from the database after every action, so it cannot drift) and the successful ops that changed rows. */
export interface Model { people: string[]; companies: string[]; deals: string[]; activities: string[]; tasks: string[]; templates: string[]; fields: string[]; stakeholders: string[]; relations: string[]; products: string[]; items: string[]; tiers: string[]; ops: string[]; batchOps: string[]; keyDir: string; keysIssued: number }
/** The model's lists of ids (or names), the things an action can point at. */
type IdKind = Exclude<keyof Model, 'keyDir' | 'keysIssued' | 'batchOps'>;
export type Action = { command: string; args: (m: Model) => Record<string, unknown>; globals?: Globals };

/** One executed action: what was actually sent and what came back. */
export interface Call { command: string; args: Record<string, unknown>; globals: Globals; envelope: Envelope }

/** What each environment's sequence actually executed, so a failing property can print the concrete calls (the generated actions are closures). */
const transcripts = new WeakMap<TestEnv, Call[]>();
export function transcriptOf(env: TestEnv): string {
  return (transcripts.get(env) ?? []).map((c, i) => `${i}: ${c.command} ${JSON.stringify(c.args)} ${JSON.stringify(c.globals)} -> ${c.envelope.ok ? 'ok' : `${c.envelope.error.code}: ${c.envelope.error.message}`}`).join('\n');
}

/** Reads ACRM_PROP_RUNS: a positive integer, or an error at load (a typo must not silently run the default). */
export function runsFrom(value: string | undefined): number {
  if (value === undefined) return 40;
  if (!/^[1-9]\d{0,5}$/.test(value)) throw new Error(`ACRM_PROP_RUNS must be a positive integer, got "${value}"`);
  return Number(value);
}
/** Default number of generated sequences per property; ACRM_PROP_RUNS=300 gives the thorough run. */
export const RUNS: number = runsFrom(process.env.ACRM_PROP_RUNS);
/** Longest generated sequence. */
export const MAX_ACTIONS = 60;

const EMAILS = ['a@x.example', 'b@x.example', 'c@x.example', 'D@X.example'];
const DOMAINS = ['a.example', 'b.example', 'C.example'];
const STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'];
const KEYS = Array.from({ length: 40 }, (_, i) => `key-${i}`);
const TIMES = ['2026-03-01T09:00:00Z', '2026-03-02T09:00:00.500Z'];

const index = fc.nat(1000);
const maybe = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> => fc.option(a, { nil: undefined, freq: 3 });
const strip = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** An id of the given kind from the model; about one call in ten (and always when none exists) gets one that does not exist. */
function pick(m: Model, kind: IdKind, n: number): string {
  const ids = m[kind];
  return ids.length === 0 || n % 10 === 0 ? `${kind}_unknown` : ids[Math.floor(n / 10) % ids.length]!;
}

/** Like pick, but a missing reference is simply left out when the model has no such id yet. */
function ref(m: Model, kind: IdKind, n: number): string | undefined {
  return m[kind].length === 0 ? undefined : pick(m, kind, n);
}

// Non-ASCII text in every free-text column: accents, NFD (a combining mark), a non-Latin script, an emoji outside the BMP.
const text = fc.constantFrom('Ada', 'Bo', 'Cy', 'Di', 'Eve Smith', 'Z', 'Zoë', 'Zoe\u0308 NFD', 'Müller', '日本語', 'party 🎉');
const longText = fc.constantFrom('Called, wants a quote.', 'Línea dos\nsecond line', '会议记录 🎉', 'tab\tand "quotes"');
const phone = fc.constantFrom('+44 20 7946 0000', '(555) 010-0199', '+81 3-1234-5678');
const titles = fc.constantFrom('CTO', 'Head of Sales', 'Geschäftsführerin');
const custom = fc.constantFrom<Record<string, unknown>>({ source: 'conference' }, { score: 7, vip: true }, { nested: { a: [1, 2] }, note: 'é' }, { source: null }, { 'ключ': 'значение' });
// Fractional amounts, including ones binary floating point cannot hold exactly.
const amount = fc.constantFrom(0, 0.1, 12.25, 1999.99, 100000, 0.30000000000000004);
const currency = fc.constantFrom('USD', 'EUR', 'JPY');
const DATES = ['2026-06-30', '2027-01-15'];
// do_not_email true puts the address on the never-email list, which no revert takes off: kept rare so reverts still get exercised.
const dne = fc.option(fc.constantFrom(false, false, true), { nil: undefined, freq: 8 });
const tags = fc.array(fc.constantFrom('hot', 'cold', 'vip'), { maxLength: 3 });

// Tier names: some the model holds, some it does not yet, and one that never exists. `tier add` on a held name is refused, `tier set` on a missing one is not_found.
const TIER_NAMES = ['vip', 'friend', 'cold', 'hot', 'key', 'weekly'];
const tierName = (m: Model, n: number, fresh: boolean): string => (fresh || m.tiers.length === 0 ? TIER_NAMES[n % TIER_NAMES.length]! : m.tiers[n % m.tiers.length]!);
const days = fc.constantFrom(1, 3, 7, 14, 30, 366);

const action = (command: string, args: (m: Model) => Record<string, unknown>, globals?: Globals): Action => ({ command, args, ...(globals ? { globals } : {}) });

const personAdd = fc.record({ name: text, email: maybe(fc.constantFrom(...EMAILS)), c: index, withCompany: fc.boolean(), tags: maybe(tags), phone: maybe(phone), title: maybe(titles), custom: maybe(custom), dne })
  .map((r) => action('person add', (m) => strip({ name: r.name, email: r.email, company_id: r.withCompany ? ref(m, 'companies', r.c) : undefined, tags: r.tags, phone: r.phone, title: r.title, custom: r.custom, do_not_email: r.dne })));
const personUpdate = fc.record({ i: index, name: maybe(text), email: maybe(fc.constantFrom(...EMAILS, null)), c: maybe(index), add: maybe(tags), remove: maybe(tags), phone: maybe(fc.oneof(phone, fc.constant(null))), title: maybe(fc.oneof(titles, fc.constant(null))), custom: maybe(custom), dne })
  .map((r) => action('person update', (m) => strip({ id: pick(m, 'people', r.i), name: r.name, email: r.email, company_id: r.c === undefined ? undefined : r.c % 4 === 0 ? null : pick(m, 'companies', r.c), add_tags: r.add, remove_tags: r.remove, phone: r.phone, title: r.title, custom: r.custom, do_not_email: r.dne })));
const personDelete = fc.record({ i: index, force: fc.constantFrom(true, true, false) }).map((r) => action('person delete', (m) => ({ id: pick(m, 'people', r.i), force: r.force })));
const personUpsert = fc.record({ email: fc.constantFrom(...EMAILS), name: maybe(text), tags: maybe(tags) }).map((r) => action('person upsert', () => strip({ email: r.email, name: r.name, tags: r.tags })));

const tierAdd = fc.record({ n: index, fresh: fc.boolean(), days })
  .map((r) => action('tier add', (m) => ({ name: tierName(m, r.n, r.fresh), cadence_days: r.days })));
const tierSet = fc.record({ n: index, missing: fc.constantFrom(false, false, false, true), days })
  .map((r) => action('tier set', (m) => ({ name: r.missing ? 'ghost' : tierName(m, r.n, false), cadence_days: r.days })));
// A person's tier: a name the model holds (or may hold), a name no tier has, or null.
const personTier = fc.record({ i: index, n: index, kind: fc.constantFrom('known', 'known', 'unknown', 'clear') })
  .map((r) => action('person update', (m) => ({ id: pick(m, 'people', r.i), tier: r.kind === 'clear' ? null : r.kind === 'unknown' ? 'ghost' : tierName(m, r.n, false) })));

const companyAdd = fc.record({ name: text, domain: maybe(fc.constantFrom(...DOMAINS)), custom: maybe(custom), p: maybe(index) })
  .map((r) => action('company add', (m) => strip({ name: r.name, domain: r.domain, custom: r.custom, parent_id: r.p === undefined ? undefined : ref(m, 'companies', r.p) })));
// A parent may be the company itself or one under it (refused), another company, or null.
const companyUpdate = fc.record({ i: index, name: maybe(text), domain: maybe(fc.constantFrom(...DOMAINS, null)), add: maybe(tags), custom: maybe(custom), p: maybe(index) })
  .map((r) => action('company update', (m) => strip({ id: pick(m, 'companies', r.i), name: r.name, domain: r.domain, add_tags: r.add, custom: r.custom,
    parent_id: r.p === undefined ? undefined : r.p % 5 === 0 ? null : r.p % 7 === 0 ? pick(m, 'companies', r.i) : pick(m, 'companies', r.p) })));
const companyDelete = fc.record({ i: index, force: fc.constantFrom(true, true, false) }).map((r) => action('company delete', (m) => ({ id: pick(m, 'companies', r.i), force: r.force })));
const companyUpsert = fc.record({ domain: fc.constantFrom(...DOMAINS), name: maybe(text) }).map((r) => action('company upsert', () => strip({ domain: r.domain, name: r.name })));

// A deal on the seeded hiring pipeline takes that pipeline's stages (lead and the like are refused there).
const HIRING_STAGES = ['sourced', 'interview', 'won', 'lost'];
const dealAdd = fc.record({ title: text, c: maybe(index), p: maybe(index), amount: maybe(fc.oneof(fc.integer({ min: 0, max: 100000 }), amount)), stage: maybe(fc.constantFrom(...STAGES)), currency: maybe(currency), close: maybe(fc.constantFrom(...DATES)), custom: maybe(custom), pl: maybe(fc.constantFrom('hiring', 'default', 'hiring')) })
  .map((r) => action('deal add', (m) => strip({ title: r.title, company_id: r.c === undefined ? undefined : ref(m, 'companies', r.c), person_id: r.p === undefined ? undefined : ref(m, 'people', r.p), amount: r.amount,
    stage: r.pl === 'hiring' && r.stage !== undefined ? HIRING_STAGES[STAGES.indexOf(r.stage) % HIRING_STAGES.length] : r.stage, currency: r.currency, expected_close: r.close, custom: r.custom, pipeline: r.pl })));
// Moving a deal between pipelines: with a stage of the new one, without one (refused unless its stage is there too), or back to the default.
const dealPipeline = fc.record({ i: index, to: fc.constantFrom('hiring', 'default', null, 'partners'), s: fc.nat(3) })
  .map((r) => action('deal update', (m) => strip({ id: pick(m, 'deals', r.i), pipeline: r.to, stage: r.s === 3 ? undefined : r.to === 'hiring' ? HIRING_STAGES[r.s] : r.to === 'partners' ? ['intro', 'won', 'lost'][r.s] : STAGES[r.s] })));
const PIPELINE_STAGES: unknown[][] = [['intro', 'won', 'lost'], ['intro', 'pilot', 'won', 'lost'], ['sourced', 'interview', 'offer', 'won', 'lost'], ['sourced', 'won'], ['a', 'a', 'won', 'lost']];
const pipelineAdd = fc.record({ n: fc.constantFrom('partners', 'partners', 'hiring', 'default'), s: fc.nat(PIPELINE_STAGES.length - 1) })
  .map((r) => action('pipeline add', () => ({ name: r.n, stages: PIPELINE_STAGES[r.s] })));
const pipelineUpdate = fc.record({ n: fc.constantFrom('partners', 'hiring', 'hiring', 'default'), s: maybe(fc.nat(PIPELINE_STAGES.length - 1)), p: maybe(fc.constantFrom({}, { interview: 0.4 }, { sourced: 0.1 }, { won: 1 })) })
  .map((r) => action('pipeline update', () => strip({ name: r.n, stages: r.s === undefined ? undefined : r.n === 'hiring' ? [...HIRING_STAGES.slice(0, 2), ...PIPELINE_STAGES[r.s]!.filter((x) => !HIRING_STAGES.includes(x as string))].concat(r.s % 2 === 0 ? ['won', 'lost'] : ['won']) : PIPELINE_STAGES[r.s], win_probability: r.p })));
const pipelineDelete = fc.constantFrom('partners', 'hiring').map((n) => action('pipeline delete', () => ({ name: n })));
const dealUpdate = fc.record({ i: index, title: maybe(text), stage: maybe(fc.constantFrom(...STAGES)), amount: maybe(fc.oneof(fc.integer({ min: 0, max: 9999 }), amount, fc.constant(null))), c: maybe(index), currency: maybe(currency), close: maybe(fc.constantFrom(...DATES, null)), custom: maybe(custom) })
  .map((r) => action('deal update', (m) => strip({ id: pick(m, 'deals', r.i), title: r.title, stage: r.stage, amount: r.amount, company_id: r.c === undefined ? undefined : ref(m, 'companies', r.c), currency: r.currency, expected_close: r.close, custom: r.custom })));
const dealDelete = fc.record({ i: index, force: fc.constantFrom(true, true, false) }).map((r) => action('deal delete', (m) => ({ id: pick(m, 'deals', r.i), force: r.force })));
const dealMove = fc.record({ i: index, stage: fc.constantFrom(...STAGES) }).map((r) => action('deal move', (m) => ({ id: pick(m, 'deals', r.i), stage: r.stage })));

const activityAdd = fc.record({ body: fc.oneof(text, longText), kind: maybe(fc.constantFrom('note', 'call', 'meeting', 'email', 'other')), at: maybe(fc.constantFrom(...TIMES)), p: maybe(index), c: maybe(index), d: maybe(index) })
  .map((r) => action('activity add', (m) => {
    const links = { person_id: r.p === undefined ? undefined : ref(m, 'people', r.p), company_id: r.c === undefined ? undefined : ref(m, 'companies', r.c), deal_id: r.d === undefined ? undefined : ref(m, 'deals', r.d) };
    // an activity must link to something; when the draw linked nothing, link a person if one exists
    if (Object.values(links).every((v) => v === undefined)) links.person_id = ref(m, 'people', 0);
    return strip({ body: r.body, kind: r.kind, occurred_at: r.at, ...links });
  }));
const activityUpdate = fc.record({ i: index, body: maybe(text), p: maybe(index) })
  .map((r) => action('activity update', (m) => strip({ id: pick(m, 'activities', r.i), body: r.body, person_id: r.p === undefined ? undefined : r.p % 3 === 0 ? null : pick(m, 'people', r.p) })));
const activityDelete = fc.record({ i: index, force: fc.constantFrom(true, true, false) }).map((r) => action('activity delete', (m) => ({ id: pick(m, 'activities', r.i), force: r.force })));

const taskAdd = fc.record({ title: text, body: maybe(longText), due: maybe(fc.constantFrom(...TIMES)), p: maybe(index), d: maybe(index), agent: maybe(fc.constantFrom('tester', 'wrt')) })
  .map((r) => action('task add', (m) => strip({ title: r.title, body: r.body, due_at: r.due, person_id: r.p === undefined ? undefined : ref(m, 'people', r.p), deal_id: r.d === undefined ? undefined : ref(m, 'deals', r.d), assigned_agent: r.agent })));
const taskUpdate = fc.record({ i: index, status: maybe(fc.constantFrom('open', 'done', 'cancelled')), title: maybe(text), body: maybe(fc.oneof(longText, fc.constant(null))) })
  .map((r) => action('task update', (m) => strip({ id: pick(m, 'tasks', r.i), status: r.status, title: r.title, body: r.body })));

const ATTESTED = { attestHuman: 'the owner said so' };

// The never-email list: adds (with the operation's reason, stored on the entry) and attested removals, over the same addresses people use.
const SUPPRESS = [...EMAILS.map((e) => e.toLowerCase()), 'gone@x.example'];
const suppressionAdd = fc.constantFrom(...SUPPRESS).map((address) => action('suppression add', () => ({ address }), { reason: 'asked to stop' }));
const suppressionRemove = fc.constantFrom(...SUPPRESS).map((address) => action('suppression remove', () => ({ address }), { reason: 'she asked again', ...ATTESTED }));
const taskDone = index.map((i) => action('task done', (m) => ({ id: pick(m, 'tasks', i) })));
// A forced delete of a record that activities point at: the case where one delete removes more than one row (an activity left with no link).
const forceDelete = fc.record({ i: index, table: fc.constantFrom('person', 'company', 'deal') })
  .map((r) => action(`${r.table} delete`, (m) => ({ id: pick(m, r.table === 'person' ? 'people' : r.table === 'company' ? 'companies' : 'deals', r.i), force: true })));
// Templates: a small pool of names, so adds collide with an existing name now and then, and text with known, fallback and unknown placeholders.
const TEMPLATE_TEXT = ['Hi {{first_name}}', 'Hello {{first_name|there}} at {{company|your team}}', 'Plain text', 'Hi {{nickname}}'];
const templateAdd = fc.record({ n: fc.nat(3), subject: fc.constantFrom(...TEMPLATE_TEXT), body: fc.constantFrom(...TEMPLATE_TEXT), upsert: fc.boolean() })
  .map((r) => action(r.upsert ? 'template upsert' : 'template add', () => ({ name: `tpl-${r.n}`, subject: r.subject, body_text: r.body })));
const templateUpdate = fc.record({ i: index, body: fc.constantFrom(...TEMPLATE_TEXT.slice(0, 3)), html: fc.constantFrom(null, '<p>{{name|friend}}</p>') })
  .map((r) => action('template update', (m) => ({ id: pick(m, 'templates', r.i), body_text: r.body, body_html: r.html })));
const templateDelete = index.map((i) => action('template delete', (m) => ({ id: pick(m, 'templates', i) })));
// Declared custom fields on the keys the custom values above use, mostly with a type those values fit; a declared key changes what the adds and updates may write.
const FIELD_DECLS: Record<string, unknown>[] = [
  { key: 'source', type: 'text' }, { key: 'source', type: 'choice', choices: ['conference', 'web'] }, { key: 'score', type: 'number' }, { key: 'vip', type: 'boolean' },
  { key: 'note', type: 'text' }, { key: 'renewal', type: 'date', description: 'when the contract renews' },
];
const FIELD_ENTITIES = ['person', 'company', 'deal'];
const fieldAt = (m: Model, i: number): { entity: string; key: string } => {
  const [entity, key] = (m.fields.length === 0 || i % 10 === 0 ? 'person:unknown' : m.fields[Math.floor(i / 10) % m.fields.length]!).split(':') as [string, string];
  return { entity, key };
};
// Mostly a key not declared yet on that entity (the rest conflict), so declarations come and go.
const fieldAdd = fc.record({ d: fc.nat(FIELD_DECLS.length - 1), e: fc.nat(FIELD_ENTITIES.length - 1), fresh: fc.nat(4) })
  .map((r) => action('field add', (m) => {
    const entity = FIELD_ENTITIES[r.e]!;
    const free = FIELD_DECLS.filter((d) => !m.fields.includes(`${entity}:${String(d.key)}`));
    return { entity, ...(r.fresh > 0 && free.length > 0 ? free[r.d % free.length] : FIELD_DECLS[r.d]) };
  }));
const fieldUpdate = fc.record({ i: index, text: fc.constantFrom('how we met', null, 'Größe ✓') }).map((r) => action('field update', (m) => ({ ...fieldAt(m, r.i), description: r.text })));
const fieldDelete = index.map((i) => action('field delete', (m) => fieldAt(m, i)));
// People on deals and relations between people: pairs repeat (a conflict), and the links make person and deal deletes and merges meet them.
const ROLES = ['decision_maker', 'champion', 'buyer', 'signer', 'other'];
const RELATION_KINDS = ['reports_to', 'introduced_by', 'works_with', 'knows'];
const stakeholderAdd = fc.record({ d: index, p: index, role: maybe(fc.constantFrom(...ROLES)) })
  .map((r) => action('stakeholder add', (m) => strip({ deal_id: pick(m, 'deals', r.d), person_id: pick(m, 'people', r.p), role: r.role })));
const stakeholderUpdate = fc.record({ i: index, role: fc.constantFrom(...ROLES), note: maybe(fc.constantFrom('signs above 50k', null, 'Größe ✓')) })
  .map((r) => action('stakeholder update', (m) => strip({ id: pick(m, 'stakeholders', r.i), role: r.role, note: r.note })));
const stakeholderDelete = index.map((i) => action('stakeholder delete', (m) => ({ id: pick(m, 'stakeholders', i) })));
const relationAdd = fc.record({ p: index, o: index, kind: fc.constantFrom(...RELATION_KINDS) })
  .map((r) => action('relation add', (m) => ({ person_id: pick(m, 'people', r.p), kind: r.kind, other_person_id: pick(m, 'people', r.o + 10) })));
const relationUpdate = fc.record({ i: index, note: fc.constantFrom('met at the conference', null) }).map((r) => action('relation update', (m) => ({ id: pick(m, 'relations', r.i), note: r.note })));
const relationDelete = index.map((i) => action('relation delete', (m) => ({ id: pick(m, 'relations', i) })));
// Erasing a person blanks parts of the log, which the audit properties then verify and replay.
// Views: a few names, good and bad commands and filters (a write, a typo, an unknown argument are refused).
const VIEW_NAMES = ['hot', 'quiet', 'mine'];
const VIEW_SHAPES: [string, Record<string, unknown>][] = [
  ['deal list', { open: true }], ['deal list', { stage: 'proposal', sort: 'amount', order: 'desc' }], ['person list', {}], ['search', { query: 'ada' }],
  ['report pipeline', {}], ['company tree', { id: 'companies_unknown' }], ['deal list', { stag: 'x' }], ['deal add', { title: 'x' }], ['deal lst', {}],
];
const viewSave = fc.record({ n: fc.nat(VIEW_NAMES.length - 1), s: fc.nat(VIEW_SHAPES.length - 1) })
  .map((r) => action('view save', () => ({ name: VIEW_NAMES[r.n]!, command: VIEW_SHAPES[r.s]![0], filter: VIEW_SHAPES[r.s]![1] })));
const viewDelete = fc.nat(VIEW_NAMES.length - 1).map((n) => action('view delete', () => ({ name: VIEW_NAMES[n]! })));
// Products and line items: prices that are fine, zero or negative; lines from a product (whose currency may not be the deal's) or free,
// with quantities and discounts on and past the edges. A deal with lines refuses a direct amount change, so deal update meets that too.
const SKUS = ['SEAT', 'SETUP', 'HOUR'];
const priceArb = fc.oneof(fc.integer({ min: 0, max: 500 }), amount, fc.constant(-1));
const productAdd = fc.record({ name: text, sku: maybe(fc.constantFrom(...SKUS)), price: priceArb, currency: maybe(currency), active: maybe(fc.boolean()) })
  .map((r) => action('product add', () => strip({ name: r.name, sku: r.sku, price: r.price, currency: r.currency, active: r.active })));
const productUpdate = fc.record({ i: index, name: maybe(text), price: maybe(priceArb), active: maybe(fc.boolean()) })
  .map((r) => action('product update', (m) => strip({ id: pick(m, 'products', r.i), name: r.name, price: r.price, active: r.active })));
const productDelete = fc.record({ i: index, force: fc.boolean() }).map((r) => action('product delete', (m) => ({ id: pick(m, 'products', r.i), force: r.force })));
const productUpsert = fc.record({ sku: fc.constantFrom(...SKUS), name: maybe(text), price: maybe(priceArb) })
  .map((r) => action('product upsert', () => strip({ sku: r.sku, name: r.name ?? 'Upserted', price: r.price ?? 5 })));
const itemAdd = fc.record({ d: index, p: maybe(index), name: maybe(text), price: maybe(priceArb), qty: maybe(fc.constantFrom(1, 2, 0.5, 0)), disc: maybe(fc.constantFrom(0, 10, 100, 150)) })
  .map((r) => action('item add', (m) => strip({ deal_id: pick(m, 'deals', r.d), product_id: r.p === undefined ? undefined : ref(m, 'products', r.p), name: r.name ?? (r.p === undefined ? 'Line' : undefined), unit_price: r.price ?? (r.p === undefined ? 10 : undefined), quantity: r.qty, discount_percent: r.disc })));
const itemUpdate = fc.record({ i: index, qty: maybe(fc.constantFrom(1, 3, 0)), price: maybe(priceArb), disc: maybe(fc.constantFrom(0, 25, 101)) })
  .map((r) => action('item update', (m) => strip({ id: pick(m, 'items', r.i), quantity: r.qty ?? (r.price === undefined && r.disc === undefined ? 2 : undefined), unit_price: r.price, discount_percent: r.disc })));
const itemDelete = index.map((i) => action('item delete', (m) => ({ id: pick(m, 'items', i) })));
// Automations: rules that add a task or a tag when a deal enters a stage or a deal or person is added, and rules that are refused.
const AUTOMATION_SHAPES: Record<string, unknown>[] = [
  { on: 'deal_stage', stage: 'proposal', task_title: 'Follow up on {{deal}} with {{person|them}}', task_due_days: 3 }, { on: 'deal_added', add_tag: 'auto' },
  { on: 'person_added', task_title: 'Say hello to {{person}}', add_tag: 'new' }, { on: 'deal_stage', stage: 'won', add_tag: 'closed', pipeline: 'default' },
  { on: 'deal_stage', task_title: 'x' }, { on: 'person_added', task_title: 'About {{deal}}' }, { on: 'deal_added' },
];
const automationAdd = fc.record({ n: fc.constantFrom('a1', 'a2'), s: fc.nat(AUTOMATION_SHAPES.length - 1) })
  .map((r) => action('automation add', () => ({ name: r.n, ...AUTOMATION_SHAPES[r.s] })));
const automationUpdate = fc.record({ n: fc.constantFrom('a1', 'a2', 'seed-auto'), enabled: maybe(fc.boolean()), due: maybe(fc.constantFrom(0, 7, null)), tag: maybe(fc.constantFrom('auto', null)) })
  .map((r) => action('automation update', () => strip({ name: r.n, enabled: r.enabled ?? (r.due === undefined && r.tag === undefined ? false : undefined), task_due_days: r.due, add_tag: r.tag })));
const automationDelete = fc.constantFrom('a1', 'a2', 'seed-auto').map((n) => action('automation delete', () => ({ name: n })));
const personErase = index.map((i) => action('person erase', (m) => ({ id: pick(m, 'people', i) }), { reason: 'deletion request', ...ATTESTED }));

const taskDelete = fc.record({ i: index, force: fc.constantFrom(true, true, false) }).map((r) => action('task delete', (m) => ({ id: pick(m, 'tasks', r.i), force: r.force })));

const POLICY_VALUES: [string, unknown][] = [
  ['deals.stages', ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']],
  ['deals.stages', ['new', 'lead', 'won', 'lost']],
  ['email.daily_cap', 10],
  ['email.max_recipients', 3],
  ['deals.default_currency', 'EUR'],
];
const BAD_POLICY_VALUES: [string, unknown][] = [['deals.stages', ['new', 'won']], ['deals.stages', 'lead'], ['email.daily_cap', -1], ['no.such.key', 1]];
const policySet = fc.constantFrom(...POLICY_VALUES).map((v) => action('policy set', () => ({ key: v[0], value: v[1] }), { ...ATTESTED, reason: 'tune the pipeline' }));

const agentRegister = fc.record({ name: fc.constantFrom('w1', 'w2', 'w3', 'w4'), role: fc.constantFrom('reader', 'writer', 'admin') })
  .map((r) => action('agent register', () => ({ name: r.name, kind: 'claude-code', role: r.role })));
const agentUpdate = fc.record({ name: fc.constantFrom('w1', 'w2', 'w3', 'w4', 'wrt', 'rdr'), role: maybe(fc.constantFrom('reader', 'writer')), disabled: maybe(fc.boolean()) })
  .map((r) => action('agent update', () => strip({ name: r.name, role: r.role, disabled: r.disabled }), ATTESTED));

// A merge of two existing records (or, one draw in ten, an unknown or identical id): the kept one and the one merged into it.
const mergeAction = fc.record({ i: index, j: index, kind: fc.constantFrom('person', 'company') }).map((r) => action(`${r.kind} merge`, (m) => {
  const ids = r.kind === 'person' ? m.people : m.companies;
  const keep = pick(m, r.kind === 'person' ? 'people' : 'companies', r.i);
  const others = ids.filter((id) => id !== keep);
  return { id: keep, from: others.length === 0 || r.j % 10 === 0 ? keep : others[r.j % others.length]! };
}));

// Keys go to the agents the sequence registers and to the reader, never to `tester` or `wrt`, whose calls carry no key: a key on them would only turn the rest
// of the sequence into refusals. Each issue writes a new file, so every call gets its own path, numbered within the sequence (the same sequence names the same files).
// `rdr` always exists, so it is drawn more often; the w agents exist only once the sequence registered them.
const KEYED = ['rdr', 'rdr', 'rdr', 'w1', 'w2', 'w3', 'w4'];
const keyIssue = fc.constantFrom(...KEYED).map((name) => action('key issue', (m) => ({ name, out: join(m.keyDir, `${name}-${++m.keysIssued}.key`) }), ATTESTED));
const keyRevoke = fc.constantFrom(...KEYED).map((name) => action('key revoke', () => ({ name }), ATTESTED));

// Scopes on the same agents as keys: some limit commands, some arguments, some are cleared again.
const SCOPES: Record<string, unknown>[] = [
  { deny: ['* delete'] }, { allow: ['person *', 'search'] }, { deny: ['* --force', 'deal *'] }, { allow: ['company *'], deny: ['company delete'] }, { clear: true },
];
const agentScope = fc.record({ name: fc.constantFrom(...KEYED), scope: fc.constantFrom(...SCOPES) })
  .map((r) => action('agent scope', () => ({ name: r.name, ...r.scope }), ATTESTED));

// Limits small enough that a sequence runs into them, so a refused write (rolled back whole, logged) is part of what the properties see.
const LIMITS: Record<string, unknown>[] = [{ deletes_per_hour: 0 }, { changes_per_hour: 4 }, { changes_per_hour: null }, { deletes_per_hour: 1, changes_per_hour: 50 }, { clear: true }];
const agentLimit = fc.record({ name: fc.constantFrom('wrt', 'wrt', 'w1', 'rdr'), limits: fc.constantFrom(...LIMITS) })
  .map((r) => action('agent limit', () => ({ name: r.name, ...r.limits }), ATTESTED));

// The newest batch, so reverts of a batch are reached however the other draws fall.
const revertBatch = fc.constant(action('audit revert', (m) => ({ op: m.batchOps.at(-1) ?? 'op_unknown' }), { reason: 'undo that batch' }));

const revert = index.map((i) => action('audit revert', (m) => ({ op: m.ops.length === 0 || i % 10 === 0 ? 'op_unknown' : m.ops[m.ops.length - 1 - (Math.floor(i / 10) % Math.min(m.ops.length, 3))]! }), { reason: 'undo that' }));

const reads = fc.oneof(
  fc.constantFrom(...EMAILS).map((email) => action('person list', () => ({ email: email.toLowerCase() }))),
  index.map((i) => action('person get', (m) => ({ id: pick(m, 'people', i) }))),
  fc.constantFrom('Ada', 'x.example', 'zzz').map((query) => action('search', () => ({ query }))),
  fc.constant(action('brief', () => ({}))),
);

/** Calls that must be refused or fail validation: missing or mistyped args, unknown ids, commands and agents, a reader writing. */
const invalid = fc.oneof(
  fc.constant(action('person add', () => ({}))),
  fc.constant(action('person add', () => ({ name: 5 }))),
  fc.constant(action('person add', () => ({ name: 'Ada', email: 'not-an-email' }))),
  fc.constant(action('person add', () => ({ name: 'Ada', surprise: true }))),
  fc.constant(action('company add', () => ({ name: 'A', domain: 'has space' }))),
  fc.constant(action('deal add', () => ({ title: 'T', amount: 'lots' }))),
  fc.constant(action('deal move', () => ({ id: 'deal_unknown', stage: 'won' }))),
  fc.constant(action('task add', () => ({ title: 'T', status: 'bogus' }))),
  fc.constant(action('task add', () => ({ title: 'T', due_at: '2026-02-31T00:00:00Z', assigned_agent: 'nobody' }))),
  fc.constant(action('frobnicate', () => ({}))),
  fc.constant(action('person delete', () => ({ id: 'per_unknown', force: true }))),
  index.map((i) => action('person update', (m) => ({ id: pick(m, 'people', i), email: 12 }))),
  fc.constantFrom('person add', 'company add', 'deal add', 'task add').map((c) => action(c, () => ({ name: 'Ada', title: 'T' }), { as: 'ghost' })),
  fc.constantFrom('person add', 'company add', 'deal add', 'task add').map((c) => action(c, () => ({ name: 'Ada', title: 'T' }), { as: 'rdr' })),
  index.map((i) => action('person delete', (m) => ({ id: pick(m, 'people', i), force: true }), { as: 'rdr' })),
  fc.constant(action('audit revert', () => ({ op: 'op_unknown' }), { reason: 'x' })),
  fc.constant(action('audit revert', (m) => ({ op: m.ops[0] ?? 'op_unknown' }))),
  fc.constantFrom(...BAD_POLICY_VALUES).map((v) => action('policy set', () => ({ key: v[0], value: v[1] }), { ...ATTESTED, reason: 'x' })),
  fc.constantFrom(...POLICY_VALUES).map((v) => action('policy set', () => ({ key: v[0], value: v[1] }), { reason: 'x' })),
  fc.constantFrom(...POLICY_VALUES).map((v) => action('policy set', () => ({ key: v[0], value: v[1] }), ATTESTED)),
  fc.constantFrom(...POLICY_VALUES).map((v) => action('policy set', () => ({ key: v[0], value: v[1] }), { as: 'wrt', ...ATTESTED, reason: 'x' })),
  fc.constant(action('agent register', () => ({ name: 'w9', kind: 'x', role: 'admin' }))),
  fc.constant(action('agent update', () => ({ name: 'w1', disabled: true }))),
  fc.constant(action('deal move', () => ({ id: 'deal_unknown', stage: 'nowhere' }))),
  fc.constant(action('activity add', () => ({ body: 'x', occurred_at: 'not a time', person_id: 'person_unknown' }))),
);

/**
 * One batch of 1 to 5 entries mixing adds, upserts and updates; about one in five carries a single invalid entry (an unknown id, a missing field
 * or a command a batch refuses), which must fail the whole batch and leave nothing behind. Emails come from a pool, so entries clash with each other and with earlier rows.
 */
const batchEntry = fc.record({ kind: fc.constantFrom('person add', 'person upsert', 'person update', 'company add', 'company upsert', 'deal add', 'task add'), i: index, name: text, email: fc.constantFrom(...EMAILS), domain: fc.constantFrom(...DOMAINS), tags: maybe(tags) })
  .map((r) => (m: Model): { command: string; args: Record<string, unknown> } => {
    switch (r.kind) {
      case 'person add': return { command: r.kind, args: strip({ name: r.name, email: r.i % 3 === 0 ? undefined : r.email, tags: r.tags }) };
      case 'person upsert': return { command: r.kind, args: strip({ email: r.email, name: r.name, tags: r.tags }) };
      case 'person update': return { command: r.kind, args: strip({ id: pick(m, 'people', r.i), name: r.name, add_tags: r.tags }) };
      case 'company add': return { command: r.kind, args: strip({ name: r.name, domain: r.i % 3 === 0 ? undefined : r.domain }) };
      case 'company upsert': return { command: r.kind, args: strip({ domain: r.domain, name: r.name }) };
      case 'deal add': return { command: r.kind, args: strip({ title: r.name, company_id: ref(m, 'companies', r.i) }) };
      default: return { command: r.kind, args: strip({ title: r.name, person_id: ref(m, 'people', r.i) }) };
    }
  });
const INVALID_ENTRIES: { command: string; args: Record<string, unknown> }[] = [
  { command: 'person add', args: {} }, { command: 'person update', args: { id: 'per_unknown', name: 'x' } }, { command: 'email send', args: { id: 'eml_unknown' } },
  { command: 'batch', args: { commands: [{ command: 'person add', args: { name: 'Nested' } }] } }, { command: 'person get', args: { id: 'per_unknown' } },
];
const batchAction = fc.record({ entries: fc.array(batchEntry, { minLength: 1, maxLength: 5 }), bad: fc.nat(4), badKind: fc.nat(INVALID_ENTRIES.length - 1), badAt: fc.nat(5), withReason: fc.boolean() })
  .map((r) => action('batch', (m) => {
    const commands = r.entries.map((e) => e(m));
    if (r.bad === 0) commands.splice(r.badAt % (commands.length + 1), 0, INVALID_ENTRIES[r.badKind]!);
    return { commands };
  }, r.withReason ? { reason: 'bulk change' } : undefined));

const writes = fc.oneof(
  { weight: 3, arbitrary: personAdd }, { weight: 2, arbitrary: personUpdate }, { weight: 3, arbitrary: personDelete }, { weight: 2, arbitrary: personUpsert },
  { weight: 2, arbitrary: tierAdd }, { weight: 1, arbitrary: tierSet }, { weight: 3, arbitrary: personTier },
  { weight: 3, arbitrary: companyAdd }, { weight: 2, arbitrary: companyUpdate }, { weight: 3, arbitrary: companyDelete }, { weight: 2, arbitrary: companyUpsert },
  { weight: 3, arbitrary: dealAdd }, { weight: 2, arbitrary: dealUpdate }, { weight: 2, arbitrary: dealDelete }, { weight: 3, arbitrary: dealMove },
  { weight: 2, arbitrary: activityAdd }, { weight: 1, arbitrary: activityUpdate }, { weight: 1, arbitrary: activityDelete },
  { weight: 2, arbitrary: taskAdd }, { weight: 2, arbitrary: taskUpdate }, { weight: 1, arbitrary: taskDone }, { weight: 1, arbitrary: taskDelete },
  { weight: 1, arbitrary: policySet }, { weight: 1, arbitrary: agentRegister }, { weight: 1, arbitrary: agentUpdate },
  { weight: 2, arbitrary: keyIssue }, { weight: 2, arbitrary: keyRevoke }, { weight: 2, arbitrary: agentScope }, { weight: 1, arbitrary: agentLimit }, { weight: 4, arbitrary: mergeAction },
  { weight: 3, arbitrary: templateAdd }, { weight: 2, arbitrary: templateUpdate }, { weight: 2, arbitrary: templateDelete },
  { weight: 2, arbitrary: fieldAdd }, { weight: 2, arbitrary: fieldUpdate }, { weight: 2, arbitrary: fieldDelete },
  { weight: 2, arbitrary: stakeholderAdd }, { weight: 1, arbitrary: stakeholderUpdate }, { weight: 1, arbitrary: stakeholderDelete },
  { weight: 2, arbitrary: relationAdd }, { weight: 1, arbitrary: relationUpdate }, { weight: 1, arbitrary: relationDelete },
  { weight: 2, arbitrary: personErase },
  { weight: 2, arbitrary: viewSave }, { weight: 2, arbitrary: viewDelete },
  { weight: 1, arbitrary: dealPipeline }, { weight: 2, arbitrary: pipelineAdd }, { weight: 2, arbitrary: pipelineUpdate }, { weight: 1, arbitrary: pipelineDelete },
  { weight: 2, arbitrary: productAdd }, { weight: 1, arbitrary: productUpdate }, { weight: 1, arbitrary: productDelete }, { weight: 1, arbitrary: productUpsert },
  { weight: 3, arbitrary: itemAdd }, { weight: 2, arbitrary: itemUpdate }, { weight: 2, arbitrary: itemDelete },
  { weight: 2, arbitrary: automationAdd }, { weight: 2, arbitrary: automationUpdate }, { weight: 2, arbitrary: automationDelete },
  { weight: 1, arbitrary: suppressionAdd }, { weight: 1, arbitrary: suppressionRemove },
  { weight: 6, arbitrary: revert }, { weight: 2, arbitrary: revertBatch }, { weight: 7, arbitrary: batchAction }, { weight: 6, arbitrary: forceDelete },
);

const ADMIN_ONLY = /^(policy set|agent |key |audit revert|person erase|pipeline (add|update|delete)|automation (add|update|delete))/;

/** Any action; about one in eight carry an idempotency key from a pool of 40, so keys are reused with the same and with different calls; one in ten of the writer-level ones run as the writer agent. */
export const actionArb: fc.Arbitrary<Action> = fc.tuple(
  fc.oneof({ weight: 12, arbitrary: writes }, { weight: 2, arbitrary: reads }, { weight: 2, arbitrary: invalid }),
  fc.option(fc.constantFrom(...KEYS), { nil: undefined, freq: 8 }),
  fc.nat(9),
).map(([a, key, n]) => ({
  ...a,
  globals: { ...(n === 0 && !ADMIN_ONLY.test(a.command) ? { as: 'wrt' } : {}), ...(key ? { idempotencyKey: key } : {}), ...a.globals },
}));

const emptyModel = (): Model => ({ people: [], companies: [], deals: [], activities: [], tasks: [], templates: [], fields: [], stakeholders: [], relations: [], products: [], items: [], tiers: [], ops: [], batchOps: [], keyDir: '', keysIssued: 0 });

/** Re-reads the live ids and the ops that changed rows (setup and migrations excluded) from the database. */
function refresh(db: DatabaseSync, m: Model): void {
  const ids = (table: string): string[] => (db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map((r) => r.id);
  m.people = ids('people'); m.companies = ids('companies'); m.deals = ids('deals'); m.activities = ids('activities'); m.tasks = ids('tasks'); m.templates = ids('email_templates');
  m.stakeholders = ids('stakeholders'); m.relations = ids('relations'); m.products = ids('products'); m.items = ids('line_items');
  m.fields = (db.prepare('SELECT entity, key FROM custom_fields ORDER BY entity, key').all() as { entity: string; key: string }[]).map((r) => `${r.entity}:${r.key}`);
  m.tiers = (db.prepare('SELECT name FROM tiers ORDER BY name').all() as { name: string }[]).map((r) => r.name);
  m.ops = (db.prepare("SELECT id FROM audit_op WHERE ok = 1 AND change_count > 0 AND command NOT LIKE 'system.%' AND command != 'setup' ORDER BY seq").all() as { id: string }[]).map((r) => r.id);
  m.batchOps = (db.prepare("SELECT id FROM audit_op WHERE ok = 1 AND change_count > 0 AND command = 'batch' ORDER BY seq").all() as { id: string }[]).map((r) => r.id);
}

/** Registers the two extra agents every sequence may use: `wrt` (writer) and `rdr` (reader). Not part of the generated sequence. */
export async function addAgents(env: TestEnv): Promise<void> {
  await env.ok('agent register', { name: 'wrt', kind: 'claude-code', role: 'writer' });
  await env.ok('agent register', { name: 'rdr', kind: 'claude-code', role: 'reader' });
}

export interface Fixture { company: string; person: string; deal: string; task: string; activity: string }

/** A company, a person at it, a deal linked to both, and a task and an activity linked to all three. `tag` keeps emails and domains unique. */
export async function seedFixture(env: TestEnv, tag: string): Promise<Fixture> {
  const company = (await env.ok('company add', { name: `Seed ${tag}`, domain: `seed-${tag}.example` })).id;
  const person = (await env.ok('person add', { name: `Seed ${tag}`, email: `seed-${tag}@seed.example`, company_id: company })).id;
  const deal = (await env.ok('deal add', { title: `Seed ${tag}`, company_id: company, person_id: person })).id;
  const task = (await env.ok('task add', { title: `Seed ${tag}`, company_id: company, person_id: person, deal_id: deal })).id;
  const activity = (await env.ok('activity add', { body: `Seed ${tag}`, company_id: company, person_id: person, deal_id: deal })).id;
  return { company, person, deal, task, activity };
}

/**
 * Seeds the linked fixture, then runs the actions in order. The model is re-read from the database after every action.
 * `before` runs just ahead of action `index`, `after` sees each executed call right after it ran; the clock moves on one second per action.
 */
export async function runCalls(env: TestEnv, actions: Action[], hooks: { before?(index: number): void; after?(call: Call, index: number): Promise<void> | void; run?(command: string, args: Record<string, unknown>, globals: Globals): Promise<Envelope> } = {}): Promise<Call[]> {
  await addAgents(env);
  const seed = await seedFixture(env, '0');
  // A declared field, a person on the seed deal, a relation, a template, a view, a pipeline, a product, a deal with a line item and an automation from the start, so the update and delete actions have something to aim at;
  // no generated custom value uses the field's key.
  await env.ok('field add', { entity: 'person', key: 'birthday', type: 'date' });
  const partner = (await env.ok('person add', { name: 'Seed partner' })).id;
  await env.ok('stakeholder add', { deal_id: seed.deal, person_id: seed.person, role: 'champion' });
  await env.ok('relation add', { person_id: partner, kind: 'reports_to', other_person_id: seed.person });
  await env.ok('template add', { name: 'seed', subject: 'Hello {{first_name|there}}', body_text: 'Hi {{name|there}}' });
  await env.ok('view save', { name: 'hot', command: 'deal list', filter: { open: true } });
  await env.ok('pipeline add', { name: 'hiring', stages: HIRING_STAGES });
  const seat = (await env.ok('product add', { name: 'Seed seat', sku: 'SEAT', price: 49 })).id;
  await env.ok('item add', { deal_id: (await env.ok('deal add', { title: 'Seed order' })).id, product_id: seat, quantity: 2 });
  await env.ok('automation add', { name: 'seed-auto', on: 'deal_stage', stage: 'proposal', task_title: 'Follow up on {{deal}}', task_due_days: 2 });
  const reader = env.openRaw();
  try {
    const model = emptyModel();
    mkdirSync(join(dirname(env.home), 'keys'), { recursive: true });
    model.keyDir = realpathSync(join(dirname(env.home), 'keys'));
    refresh(reader.raw, model);
    const calls: Call[] = [];
    transcripts.set(env, calls);
    for (const [index, a] of actions.entries()) {
      env.clock.advance(1000);
      hooks.before?.(index);
      const args = a.args(model);
      const globals = a.globals ?? {};
      const call: Call = { command: a.command, args, globals, envelope: await (hooks.run ?? env.run)(a.command, args, globals) };
      refresh(reader.raw, model);
      calls.push(call);
      await hooks.after?.(call, index);
    }
    return calls;
  } finally { reader.close(); }
}

export async function runActions(env: TestEnv, actions: Action[]): Promise<Envelope[]> {
  return (await runCalls(env, actions)).map((c) => c.envelope);
}
