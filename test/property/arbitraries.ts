import fc from 'fast-check';
import type { Envelope, Globals } from '../../src/core/types.ts';
import type { TestEnv } from '../helpers.ts';

/** The ids the generated sequence has seen created so far, kept in step with the results of earlier actions. */
export interface Model { people: string[]; companies: string[]; deals: string[]; activities: string[]; tasks: string[]; ops: string[] }
export type Action = { command: string; args: (m: Model) => Record<string, unknown>; globals?: Globals };

/** One executed action: what was actually sent and what came back. */
export interface Call { command: string; args: Record<string, unknown>; globals: Globals; envelope: Envelope }

/** What each environment's sequence actually executed, so a failing property can print the concrete calls (the generated actions are closures). */
const transcripts = new WeakMap<TestEnv, Call[]>();
export function transcriptOf(env: TestEnv): string {
  return (transcripts.get(env) ?? []).map((c, i) => `${i}: ${c.command} ${JSON.stringify(c.args)} ${JSON.stringify(c.globals)} -> ${c.envelope.ok ? 'ok' : `${c.envelope.error.code}: ${c.envelope.error.message}`}`).join('\n');
}

/** Default number of generated sequences per property; ACRM_PROP_RUNS=300 gives the thorough run. */
export const RUNS: number = Number(process.env.ACRM_PROP_RUNS ?? 50);
/** Longest generated sequence. */
export const MAX_ACTIONS = 60;

const EMAILS = ['a@x.example', 'b@x.example', 'c@x.example', 'D@X.example'];
const DOMAINS = ['a.example', 'b.example', 'C.example'];
const STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost', 'nowhere'];
const KEYS = Array.from({ length: 40 }, (_, i) => `key-${i}`);
const TIMES = ['2026-03-01T09:00:00Z', '2026-03-02T09:00:00.500Z', 'not a time', '2026-02-31T00:00:00Z'];

const modelIds: Record<string, keyof Model> = { person: 'people', company: 'companies', deal: 'deals', activity: 'activities', task: 'tasks' };

const index = fc.nat(1000);
const maybe = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> => fc.option(a, { nil: undefined, freq: 3 });
const strip = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** An id of the given kind from the model, or (when none exists or n lands past the end) one that does not exist. */
function pick(m: Model, kind: keyof Model, n: number): string {
  const ids = m[kind];
  return n % (ids.length + 1) === ids.length ? `${kind}_unknown` : ids[n % (ids.length + 1)]!;
}

/** Like pick, but a missing reference is simply left out when the model has no such id yet, so adds can succeed early on. */
function ref(m: Model, kind: keyof Model, n: number): string | undefined {
  return m[kind].length === 0 ? undefined : pick(m, kind, n);
}

const text = fc.constantFrom('Ada', 'Bo', 'Cy', 'Di', 'Eve Smith', 'Z');
const tags = fc.array(fc.constantFrom('hot', 'cold', 'vip'), { maxLength: 3 });

const action = (command: string, args: (m: Model) => Record<string, unknown>, globals?: Globals): Action => ({ command, args, ...(globals ? { globals } : {}) });

const personAdd = fc.record({ name: text, email: maybe(fc.constantFrom(...EMAILS)), c: index, withCompany: fc.boolean(), tags: maybe(tags) })
  .map((r) => action('person add', (m) => strip({ name: r.name, email: r.email, company_id: r.withCompany ? ref(m, 'companies', r.c) : undefined, tags: r.tags })));
const personUpdate = fc.record({ i: index, name: maybe(text), email: maybe(fc.constantFrom(...EMAILS, null)), c: maybe(index), add: maybe(tags), remove: maybe(tags) })
  .map((r) => action('person update', (m) => strip({ id: pick(m, 'people', r.i), name: r.name, email: r.email, company_id: r.c === undefined ? undefined : r.c % 4 === 0 ? null : pick(m, 'companies', r.c), add_tags: r.add, remove_tags: r.remove })));
const personDelete = fc.record({ i: index, force: fc.boolean() }).map((r) => action('person delete', (m) => ({ id: pick(m, 'people', r.i), force: r.force })));
const personUpsert = fc.record({ email: fc.constantFrom(...EMAILS), name: maybe(text), tags: maybe(tags) }).map((r) => action('person upsert', () => strip({ email: r.email, name: r.name, tags: r.tags })));

const companyAdd = fc.record({ name: text, domain: maybe(fc.constantFrom(...DOMAINS)) }).map((r) => action('company add', () => strip({ name: r.name, domain: r.domain })));
const companyUpdate = fc.record({ i: index, name: maybe(text), domain: maybe(fc.constantFrom(...DOMAINS, null)), add: maybe(tags) })
  .map((r) => action('company update', (m) => strip({ id: pick(m, 'companies', r.i), name: r.name, domain: r.domain, add_tags: r.add })));
const companyDelete = fc.record({ i: index, force: fc.boolean() }).map((r) => action('company delete', (m) => ({ id: pick(m, 'companies', r.i), force: r.force })));
const companyUpsert = fc.record({ domain: fc.constantFrom(...DOMAINS), name: maybe(text) }).map((r) => action('company upsert', () => strip({ domain: r.domain, name: r.name })));

const dealAdd = fc.record({ title: text, c: maybe(index), p: maybe(index), amount: maybe(fc.integer({ min: 0, max: 100000 })), stage: maybe(fc.constantFrom(...STAGES)) })
  .map((r) => action('deal add', (m) => strip({ title: r.title, company_id: r.c === undefined ? undefined : ref(m, 'companies', r.c), person_id: r.p === undefined ? undefined : ref(m, 'people', r.p), amount: r.amount, stage: r.stage })));
const dealUpdate = fc.record({ i: index, title: maybe(text), stage: maybe(fc.constantFrom(...STAGES)), amount: maybe(fc.oneof(fc.integer({ min: 0, max: 9999 }), fc.constant(null))), c: maybe(index) })
  .map((r) => action('deal update', (m) => strip({ id: pick(m, 'deals', r.i), title: r.title, stage: r.stage, amount: r.amount, company_id: r.c === undefined ? undefined : ref(m, 'companies', r.c) })));
const dealDelete = fc.record({ i: index, force: fc.boolean() }).map((r) => action('deal delete', (m) => ({ id: pick(m, 'deals', r.i), force: r.force })));
const dealMove = fc.record({ i: index, stage: fc.constantFrom(...STAGES) }).map((r) => action('deal move', (m) => ({ id: pick(m, 'deals', r.i), stage: r.stage })));

const activityAdd = fc.record({ body: text, kind: maybe(fc.constantFrom('note', 'call', 'meeting', 'email', 'other')), at: maybe(fc.constantFrom(...TIMES)), p: maybe(index), c: maybe(index), d: maybe(index) })
  .map((r) => action('activity add', (m) => {
    const links = { person_id: r.p === undefined ? undefined : ref(m, 'people', r.p), company_id: r.c === undefined ? undefined : ref(m, 'companies', r.c), deal_id: r.d === undefined ? undefined : ref(m, 'deals', r.d) };
    // an activity must link to something; when the draw linked nothing, link a person if one exists
    if (Object.values(links).every((v) => v === undefined)) links.person_id = ref(m, 'people', 0);
    return strip({ body: r.body, kind: r.kind, occurred_at: r.at, ...links });
  }));
const activityUpdate = fc.record({ i: index, body: maybe(text), p: maybe(index) })
  .map((r) => action('activity update', (m) => strip({ id: pick(m, 'activities', r.i), body: r.body, person_id: r.p === undefined ? undefined : r.p % 3 === 0 ? null : pick(m, 'people', r.p) })));
const activityDelete = fc.record({ i: index, force: fc.boolean() }).map((r) => action('activity delete', (m) => ({ id: pick(m, 'activities', r.i), force: r.force })));

const taskAdd = fc.record({ title: text, due: maybe(fc.constantFrom(...TIMES)), p: maybe(index), d: maybe(index), agent: maybe(fc.constantFrom('tester', 'wrt', 'nobody')) })
  .map((r) => action('task add', (m) => strip({ title: r.title, due_at: r.due, person_id: r.p === undefined ? undefined : ref(m, 'people', r.p), deal_id: r.d === undefined ? undefined : ref(m, 'deals', r.d), assigned_agent: r.agent })));
const taskUpdate = fc.record({ i: index, status: maybe(fc.constantFrom('open', 'done', 'cancelled', 'bogus')), title: maybe(text) })
  .map((r) => action('task update', (m) => strip({ id: pick(m, 'tasks', r.i), status: r.status, title: r.title })));
const taskDone = index.map((i) => action('task done', (m) => ({ id: pick(m, 'tasks', i) })));
const taskDelete = fc.record({ i: index, force: fc.boolean() }).map((r) => action('task delete', (m) => ({ id: pick(m, 'tasks', r.i), force: r.force })));

const POLICY_VALUES: [string, unknown][] = [
  ['deals.stages', ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']],
  ['deals.stages', ['new', 'won', 'lost']],
  ['deals.stages', ['new', 'won']],
  ['deals.stages', 'lead'],
  ['email.daily_cap', 10],
  ['email.daily_cap', -1],
  ['email.send_mode', 'off'],
  ['no.such.key', 1],
];
const policySet = fc.record({ v: fc.constantFrom(...POLICY_VALUES), attest: fc.boolean(), reason: fc.boolean() })
  .map((r) => action('policy set', () => ({ key: r.v[0], value: r.v[1] }), { ...(r.attest ? { attestHuman: 'the owner said so' } : {}), ...(r.reason ? { reason: 'tune the pipeline' } : {}) }));

const agentRegister = fc.record({ name: fc.constantFrom('w1', 'w2', 'Bad Name', 'wrt'), role: fc.constantFrom('reader', 'writer', 'admin'), attest: fc.boolean() })
  .map((r) => action('agent register', () => ({ name: r.name, kind: 'claude-code', role: r.role }), r.attest ? { attestHuman: 'the owner said so' } : {}));
const agentUpdate = fc.record({ name: fc.constantFrom('wrt', 'rdr', 'w1', 'ghost'), role: maybe(fc.constantFrom('reader', 'writer')), disabled: maybe(fc.boolean()), attest: fc.boolean() })
  .map((r) => action('agent update', () => strip({ name: r.name, role: r.role, disabled: r.disabled }), r.attest ? { attestHuman: 'the owner said so' } : {}));

const revert = fc.record({ i: index, reason: fc.boolean() })
  .map((r) => action('audit revert', (m) => ({ op: m.ops.length === 0 ? 'op_unknown' : m.ops[r.i % m.ops.length]! }), r.reason ? { reason: 'undo that' } : {}));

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
  fc.constant(action('frobnicate', () => ({}))),
  fc.constant(action('person delete', () => ({ id: 'per_unknown', force: true }))),
  index.map((i) => action('person update', (m) => ({ id: pick(m, 'people', i), email: 12 }))),
  fc.constantFrom('person add', 'company add', 'deal add', 'task add').map((c) => action(c, () => ({ name: 'Ada', title: 'T' }), { as: 'ghost' })),
  fc.constantFrom('person add', 'company add', 'deal add', 'task add').map((c) => action(c, () => ({ name: 'Ada', title: 'T' }), { as: 'rdr' })),
  index.map((i) => action('person delete', (m) => ({ id: pick(m, 'people', i), force: true }), { as: 'rdr' })),
  fc.constant(action('audit revert', () => ({ op: 'op_unknown' }), { reason: 'x' })),
  fc.constant(action('policy set', () => ({ key: 'deals.stages', value: ['a', 'won', 'lost'] }), { as: 'wrt', attestHuman: 'me', reason: 'x' })),
);

const writes = fc.oneof(
  { weight: 3, arbitrary: personAdd }, { weight: 2, arbitrary: personUpdate }, { weight: 2, arbitrary: personDelete }, { weight: 2, arbitrary: personUpsert },
  { weight: 3, arbitrary: companyAdd }, { weight: 2, arbitrary: companyUpdate }, { weight: 2, arbitrary: companyDelete }, { weight: 2, arbitrary: companyUpsert },
  { weight: 3, arbitrary: dealAdd }, { weight: 2, arbitrary: dealUpdate }, { weight: 1, arbitrary: dealDelete }, { weight: 3, arbitrary: dealMove },
  { weight: 2, arbitrary: activityAdd }, { weight: 1, arbitrary: activityUpdate }, { weight: 1, arbitrary: activityDelete },
  { weight: 2, arbitrary: taskAdd }, { weight: 2, arbitrary: taskUpdate }, { weight: 1, arbitrary: taskDone }, { weight: 1, arbitrary: taskDelete },
  { weight: 1, arbitrary: policySet }, { weight: 1, arbitrary: agentRegister }, { weight: 1, arbitrary: agentUpdate },
  { weight: 3, arbitrary: revert },
);

/** Any action; about one in eight carry an idempotency key from a small pool, so keys are reused with the same and with different calls, and some act as the writer agent. */
export const actionArb: fc.Arbitrary<Action> = fc.tuple(
  fc.oneof({ weight: 12, arbitrary: writes }, { weight: 2, arbitrary: reads }, { weight: 3, arbitrary: invalid }),
  fc.option(fc.constantFrom(...KEYS), { nil: undefined, freq: 8 }),
  fc.constantFrom(undefined, undefined, undefined, 'wrt'),
).map(([a, key, as]) => ({
  ...a,
  globals: { ...(as ? { as } : {}), ...(key ? { idempotencyKey: key } : {}), ...a.globals },
}));

const emptyModel = (): Model => ({ people: [], companies: [], deals: [], activities: [], tasks: [], ops: [] });

const READS = /^((person|company|deal|activity|task) (get|list)|search|brief|context|audit (?!revert))/;

function track(m: Model, command: string, envelope: Envelope): void {
  if (!envelope.ok) return;
  if (envelope.op !== undefined && !READS.test(command)) m.ops.push(envelope.op);
  const noun = command.split(' ')[0]!;
  const kind = modelIds[noun];
  const data = envelope.data as { id?: string; deleted?: string[] } | null;
  if (kind === undefined || data === null || typeof data !== 'object') return;
  if (/ (add|upsert)$/.test(command) && typeof data.id === 'string' && !m[kind].includes(data.id)) m[kind].push(data.id);
  if (/ delete$/.test(command) && Array.isArray(data.deleted)) {
    for (const k of Object.values(modelIds)) m[k] = m[k].filter((id) => !data.deleted!.includes(id));
  }
}

/** Registers the two extra agents every sequence may use: `wrt` (writer) and `rdr` (reader). Not part of the generated sequence. */
export async function addAgents(env: TestEnv): Promise<void> {
  await env.ok('agent register', { name: 'wrt', kind: 'claude-code', role: 'writer' });
  await env.ok('agent register', { name: 'rdr', kind: 'claude-code', role: 'reader' });
}

/**
 * Runs the actions in order against the environment, keeping the model in step with the results.
 * `before` runs just ahead of action `index`, `after` sees each executed call right after it ran; the clock moves on one second per action.
 */
export async function runCalls(env: TestEnv, actions: Action[], hooks: { before?(index: number): void; after?(call: Call, index: number): Promise<void> | void } = {}): Promise<Call[]> {
  await addAgents(env);
  const model = emptyModel();
  const calls: Call[] = [];
  transcripts.set(env, calls);
  for (const [index, a] of actions.entries()) {
    env.clock.advance(1000);
    hooks.before?.(index);
    const args = a.args(model);
    const globals = a.globals ?? {};
    const call: Call = { command: a.command, args, globals, envelope: await env.run(a.command, args, globals) };
    track(model, a.command, call.envelope);
    calls.push(call);
    await hooks.after?.(call, index);
  }
  return calls;
}

export async function runActions(env: TestEnv, actions: Action[]): Promise<Envelope[]> {
  return (await runCalls(env, actions)).map((c) => c.envelope);
}
