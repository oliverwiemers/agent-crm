import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startFakeProvider } from './fake-provider.ts';
import type { FakeProvider } from './fake-provider.ts';
import { endpoints } from '../../src/email/oauth.ts';
import { buildRegistry } from '../../src/commands/index.ts';
import { ungatedLines } from '../hint-lines.ts';
import type { Runtime } from '../../src/core/types.ts';

const LAUNCHER = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'acrm');

const CLIENT_ID = 'e2e-client.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-e2e-client-secret-7f3a';
const GMAIL_CODE = '4/e2e-authorization-code-9c1d';
const OUTLOOK_CLIENT_ID = 'e2e00000-0000-0000-0000-000000000001';
const WORDS = 'Yes, I approve that';
/** A wrong approval code that cannot occur by chance in other bytes: 128 random bits. Every code the test supplies, right or wrong, is looked for in step 13. */
const WRONG_CODE = randomBytes(16).toString('hex').toUpperCase();

interface Envelope { ok: boolean; data?: any; error?: { code: string; message: string; hint: string; details?: any }; op?: string }

/** One answer the launcher printed: what was run, and the exact bytes of stdout and stderr. */
interface Captured { label: string; stdout: string; stderr: string; status: number | null }

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

test('end to end: two agents and an MCP agent through the real launcher, a fake Gmail and Outlook, and a verified audit log', { timeout: 120_000 }, async (t) => {
  const started = Date.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acrm-scenario-')));
  const home = join(root, 'home');
  const acrmHome = join(home, '.agent-crm');
  mkdirSync(home);
  const provider: FakeProvider = await startFakeProvider();
  t.after(async () => { await provider.close(); rmSync(root, { recursive: true, force: true }); });

  // Nothing of the real environment reaches a process the scenario starts: these five variables and PATH, nothing else.
  const envFor = (extra: Record<string, string> = {}, homeDir = acrmHome): Record<string, string> => ({
    PATH: process.env.PATH ?? '', HOME: home, ACRM_HOME: homeDir, CLAUDE_CONFIG_DIR: join(home, '.claude'), ACRM_DEV_ENDPOINTS: provider.endpointsFile, ...extra,
  });

  const captured: Captured[] = [];
  const mcpLines: string[] = [];
  const approvalCodes: string[] = [];

  /** Runs `acrm <words...> [--flag value]... --as <agent>` as its own process. `flags` values: string, or true for a bare flag; an array repeats the flag. */
  async function raw(agent: string | null, command: string, flags: Record<string, string | string[] | true | number> = {}, stdin?: string, homeDir = acrmHome, extraEnv: Record<string, string> = {}): Promise<Captured> {
    const argv = [...command.split(' ')];
    for (const [name, value] of Object.entries(flags)) {
      if (value === true) argv.push(`--${name}`);
      else for (const v of Array.isArray(value) ? value : [String(value)]) argv.push(`--${name}`, v);
    }
    if (agent !== null) argv.push('--as', agent);
    const child = spawn(LAUNCHER, argv, { env: envFor(extraEnv, homeDir), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdin.end(stdin ?? '');
    const status = await new Promise<number | null>((done) => child.on('close', done));
    const result = { label: `${agent ?? '-'}: ${argv.join(' ').replace(CLIENT_SECRET, '***')}`, stdout, stderr, status };
    captured.push(result);
    return result;
  }
  const parse = (c: Captured): Envelope => JSON.parse(c.stdout) as Envelope;
  async function run(agent: string | null, command: string, flags: Record<string, string | string[] | true | number> = {}, stdin?: string): Promise<Envelope> {
    return parse(await raw(agent, command, flags, stdin));
  }
  async function ok(agent: string | null, command: string, flags: Record<string, string | string[] | true | number> = {}, stdin?: string): Promise<any> {
    const env = await run(agent, command, flags, stdin);
    assert.ok(env.ok, `${command} failed: ${JSON.stringify(env)}`);
    return env.data;
  }
  async function refused(agent: string | null, command: string, code: string, flags: Record<string, string | string[] | true | number> = {}, stdin?: string): Promise<NonNullable<Envelope['error']>> {
    const env = await run(agent, command, flags, stdin);
    assert.equal(env.ok, false, `${command} was expected to fail with ${code}`);
    assert.equal(env.error!.code, code, `${command}: ${JSON.stringify(env.error)}`);
    return env.error!;
  }
  const ATTEST = { 'attest-human': WORDS };

  /** The first call of a send in ask mode, which must answer approval_required; returns the code. */
  async function approvalFor(agent: string, emailId: string, why: string): Promise<string> {
    const env = await run(agent, `email send ${emailId}`, { reason: why });
    assert.equal(env.ok, false);
    assert.equal(env.error!.code, 'approval_required', JSON.stringify(env));
    const code = env.error!.details.approval_code as string;
    assert.match(code, /^[0-9A-F]{8}$/);
    approvalCodes.push(code);
    return code;
  }
  const sendWith = (agent: string, emailId: string, code: string, why: string): Promise<Envelope> => run(agent, `email send ${emailId}`, { 'approval-code': code, reason: why, ...ATTEST });

  const ids: Record<string, string> = {};
  let anchor: { seq: number; hash: string } | undefined;

  // ---------------------------------------------------------------- 1
  await t.test('1  install: setup as alpha (admin), setup as beta (writer), a gamma for MCP, doctor ok', async () => {
    const a = await ok(null, 'setup', { 'agent-name': 'alpha', harness: 'claude-code' });
    assert.equal(a.agent.role, 'admin');
    assert.equal(realpathSync(a.home), realpathSync(acrmHome));
    const b = await ok(null, 'setup', { 'agent-name': 'beta', harness: 'claude-code' });
    assert.equal(b.agent.role, 'writer');
    await ok('alpha', 'agent register', { name: 'gamma', kind: 'mcp-client' });
    const doctor = await ok(null, 'doctor');
    assert.deepEqual(doctor.checks.filter((c: any) => !c.ok && c.level === 'error'), []);
    assert.equal(doctor.ok, true);
    const agents = (await ok('alpha', 'agent list')).items.map((x: any) => `${x.name}:${x.role}`).sort();
    assert.ok(['alpha:admin', 'beta:writer', 'gamma:writer'].every((x) => agents.includes(x)), agents.join(','));
  });

  // ---------------------------------------------------------------- 2
  await t.test('2  alpha connects Gmail through the manual redirect flow against the fake provider', async () => {
    const connect = await ok('alpha', 'account connect gmail', { 'no-open': true, json: '-', ...ATTEST }, JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET }));
    assert.equal(connect.status, 'pending');
    const url = new URL(connect.authorize_url);
    assert.equal(url.origin, provider.base, 'the consent page is the one the endpoints file names');
    const redirectUri = url.searchParams.get('redirect_uri')!;
    const state = url.searchParams.get('state')!;
    assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+$/);
    // What the person's browser would end on: the loopback page with the code. Nothing listens for it from the browser here; the agent is given the address.
    const done = await ok('alpha', 'account finish gmail', { 'redirect-url': `${redirectUri}/?state=${encodeURIComponent(state)}&code=${encodeURIComponent(GMAIL_CODE)}&scope=email`, ...ATTEST });
    assert.equal(done.status, 'connected');
    assert.equal(done.account.address, 'alpha.mailbox@example.com');
    ids.gmailAccount = done.account.id;
    const list = (await ok('beta', 'account list')).items;
    assert.equal(list.length, 1);
    assert.equal(list[0].is_default, true);
    const token = provider.requests.find((r) => r.path === '/google/token')!;
    assert.equal(token.form!.code, GMAIL_CODE);
    assert.equal(token.form!.client_secret, CLIENT_SECRET);
  });

  // ---------------------------------------------------------------- 3
  await t.test('3  beta imports 10 companies and 50 people from JSONL on stdin in one batch', async () => {
    const lines: string[] = [];
    for (let c = 1; c <= 10; c++) lines.push(JSON.stringify({ command: 'company add', args: { name: `Company ${c}`, domain: `company${c}.example`, tags: ['imported'] } }));
    for (let p = 1; p <= 50; p++) lines.push(JSON.stringify({ command: 'person upsert', args: { name: `Person ${p}`, email: `person${p}@company${((p - 1) % 10) + 1}.example`, tags: ['imported'] } }));
    const res = await ok('beta', 'batch', { reason: 'import from the spreadsheet' }, `${lines.join('\n')}\n`);
    assert.equal(res.results.length, 60);
    assert.ok(res.results.every((r: any) => typeof r.id === 'string'), 'every entry of the batch made a record');
    const people = await ok('beta', 'person list', { limit: 100 });
    assert.equal(people.items.length, 50);
    const companies = await ok('beta', 'company list', { limit: 100 });
    assert.equal(companies.items.length, 10);
    ids.company1 = companies.items.find((c: any) => c.name === 'Company 1').id;
    ids.company2 = companies.items.find((c: any) => c.name === 'Company 2').id;
    ids.person1 = people.items.find((p: any) => p.name === 'Person 1').id;
    ids.person2 = people.items.find((p: any) => p.name === 'Person 2').id;
    // Link a person to the company the way an agent tidies an import; it is the change the audit history shows later.
    await ok('beta', `person update ${ids.person1}`, { 'company-id': ids.company1, reason: 'works at Company 1' });
    await ok('beta', `person update ${ids.person2}`, { 'company-id': ids.company2, reason: 'works at Company 2' });
  });

  // ---------------------------------------------------------------- 4
  await t.test('4  beta adds deals, activities and tasks; search finds them; context and brief agree', async () => {
    const deal = await ok('beta', 'deal add', { title: 'Pilot for twenty seats', amount: 12000, 'company-id': ids.company1, 'person-id': ids.person1, reason: 'first deal' });
    ids.deal = deal.id;
    await ok('beta', `deal move ${ids.deal}`, { stage: 'proposal', reason: 'quote sent' });
    const won = await ok('beta', 'deal add', { title: 'Renewal won', amount: 5000, 'company-id': ids.company2, 'person-id': ids.person2, stage: 'won' });
    const activity = await ok('beta', 'activity add', { kind: 'call', body: 'Intro call about the pilot', 'person-id': ids.person1, 'deal-id': ids.deal });
    ids.activity = activity.id;
    const task = await ok('beta', 'task add', { title: 'Send the quote for the pilot', 'due-at': '2020-01-01T09:00:00Z', 'person-id': ids.person1, 'deal-id': ids.deal });
    ids.task = task.id;

    const found = (await ok('beta', 'search pilot')).items.map((i: any) => `${i.type}:${i.id}`);
    for (const expected of [`deal:${ids.deal}`, `activity:${ids.activity}`, `task:${ids.task}`]) assert.ok(found.includes(expected), `search pilot finds ${expected}: ${found.join(',')}`);

    const context = await ok('beta', `context ${ids.person1}`);
    assert.equal(context.record.id, ids.person1);
    assert.equal(context.company.id, ids.company1);
    assert.deepEqual(context.deals.items.map((d: any) => d.id), [ids.deal]);
    assert.deepEqual(context.activities.items.map((a: any) => a.id), [ids.activity]);
    assert.deepEqual(context.tasks.items.map((x: any) => x.id), [ids.task]);

    const brief = await ok('beta', 'brief');
    assert.ok(brief.tasks.overdue.items.some((x: any) => x.id === ids.task), 'the brief lists the overdue task the context shows');
    const deals = (await ok('beta', 'deal list')).items as { stage: string; currency: string; amount: number }[];
    // The values the scenario created, stated outright; then the brief is compared with the deal list, stage by stage, over the same set of stages.
    assert.deepEqual(brief.deals.by_stage, [{ pipeline: 'default', stage: 'proposal', currency: 'USD', count: 1, total: 12000 }, { pipeline: 'default', stage: 'won', currency: 'USD', count: 1, total: 5000 }]);
    const byStage = brief.deals.by_stage as { stage: string; currency: string; count: number; total: number }[];
    assert.deepEqual(byStage.map((g) => `${g.stage} ${g.currency}`).sort(), [...new Set(deals.map((d) => `${d.stage} ${d.currency}`))].sort(), 'the brief covers every stage and currency the deal list has');
    for (const group of byStage) {
      const same = deals.filter((d) => d.stage === group.stage && d.currency === group.currency);
      assert.equal(group.count, same.length, `brief count for ${group.stage}`);
      assert.equal(group.total, same.reduce((sum, d) => sum + d.amount, 0), `brief total for ${group.stage}`);
    }
    assert.deepEqual([brief.tasks.overdue.items.length, brief.tasks.overdue.total, brief.tasks.overdue.truncated], [1, 1, false]);
    assert.equal(deals.length, 2);
    assert.equal(won.stage, 'won');
    assert.ok(brief.agents_last_24h.some((a: any) => a.agent === 'beta' && a.writes >= 6));
  });

  // ---------------------------------------------------------------- 5
  await t.test('5  beta drafts and sends: approval_required, then sent once with the right recipients', async () => {
    const draft = await ok('beta', 'email draft', { to: 'person1@company1.example', cc: 'cc.one@example.com', bcc: 'bcc.one@example.com', subject: 'The pilot quote', 'body-text': 'Hello, the quote for twenty seats is attached.', 'person-id': ids.person1, 'deal-id': ids.deal });
    ids.email1 = draft.id;
    assert.equal(draft.status, 'draft');
    assert.equal(draft.account_id, ids.gmailAccount);
    const code = await approvalFor('beta', ids.email1, 'quote for the pilot');
    assert.equal(provider.sent.length, 0, 'nothing is sent before the person approves');
    approvalCodes.push(WRONG_CODE);
    const wrong = await run('beta', `email send ${ids.email1}`, { 'approval-code': WRONG_CODE, reason: 'x', ...ATTEST });
    assert.equal(wrong.error!.code, 'approval_required', 'a wrong code approves nothing');
    const sent = await sendWith('beta', ids.email1, code, 'quote for the pilot');
    assert.ok(sent.ok, JSON.stringify(sent));
    assert.equal(sent.data.status, 'sent');
    assert.equal(provider.sent.length, 1, 'the provider received exactly one message');
    const message = provider.sent[0]!;
    assert.deepEqual([message.provider, message.from, message.to, message.cc, message.bcc, message.subject], ['gmail', 'alpha.mailbox@example.com', ['person1@company1.example'], ['cc.one@example.com'], ['bcc.one@example.com'], 'The pilot quote']);
    assert.match(message.authorization, /^Bearer ya29\.fake-access-/);
    await refused('beta', `email send ${ids.email1}`, 'conflict', { 'approval-code': code, reason: 'again', ...ATTEST });
    assert.equal(provider.sent.length, 1, 'a sent email is never sent twice');
    const activities = (await ok('beta', 'activity list', { 'person-id': ids.person1 })).items;
    assert.ok(activities.some((a: any) => a.email_id === ids.email1), 'the send left an activity on the person');
    const head = await ok('beta', 'audit head');
    anchor = { seq: head.seq, hash: head.hash };
  });

  // ---------------------------------------------------------------- 6
  await t.test('6  a dropped connection leaves the email unknown; it is not sent again; alpha resolves it as failed; beta sends it', async () => {
    const draft = await ok('beta', 'email draft', { to: 'person3@company3.example', subject: 'Second quote', 'body-text': 'Second body.' });
    ids.email2 = draft.id;
    const code = await approvalFor('beta', ids.email2, 'second quote');
    provider.failNext('drop');
    const dropped = await sendWith('beta', ids.email2, code, 'second quote');
    assert.equal(dropped.ok, false);
    assert.equal(dropped.error!.code, 'provider_error');
    assert.match(dropped.error!.hint, /email resolve/);
    assert.equal((await ok('beta', `email get ${ids.email2}`)).status, 'unknown');
    assert.equal(provider.sent.length, 1);
    const again = await refused('beta', `email send ${ids.email2}`, 'conflict', { 'approval-code': code, reason: 'retry', ...ATTEST });
    assert.match(again.hint, /Sent folder/);
    assert.equal(provider.sent.length, 1, 'an unknown email is not sent again');
    const resolved = await ok('alpha', `email resolve ${ids.email2}`, { outcome: 'failed', reason: 'the person checked Sent: it is not there', ...ATTEST });
    assert.equal(resolved.status, 'failed');
    const code2 = await approvalFor('beta', ids.email2, 'second quote, retry');
    const sent = await sendWith('beta', ids.email2, code2, 'second quote, retry');
    assert.ok(sent.ok, JSON.stringify(sent));
    assert.equal(sent.data.status, 'sent');
    assert.equal(provider.sent.length, 2);
    assert.deepEqual(provider.sent[1]!.to, ['person3@company3.example']);
  });

  // ---------------------------------------------------------------- 7
  await t.test('7  a daily cap of 2 blocks the third send, with or without the approval code', async () => {
    const draft = await ok('beta', 'email draft', { to: 'person4@company4.example', subject: 'Third', 'body-text': 'Third body.' });
    ids.email3 = draft.id;
    const code = await approvalFor('beta', ids.email3, 'third'); // the person approves it while the cap still allows it
    await ok('alpha', 'policy set email.daily_cap 2', { reason: 'cap for the scenario', ...ATTEST });
    const bare = await refused('beta', `email send ${ids.email3}`, 'policy_blocked', { reason: 'third' });
    assert.deepEqual([bare.details.reason, bare.details.cap], ['daily_cap', 2]);
    const approved = await refused('beta', `email send ${ids.email3}`, 'policy_blocked', { 'approval-code': code, reason: 'third, approved', ...ATTEST });
    assert.deepEqual([approved.details.reason, approved.details.cap, approved.details.sent_in_last_24h], ['daily_cap', 2, 2]);
    assert.equal(provider.sent.length, 2, 'the approved third send did not reach the provider');
    assert.equal((await ok('beta', `email get ${ids.email3}`)).status, 'draft');
    await ok('alpha', 'policy set email.daily_cap 25', { reason: 'cap back to the default', ...ATTEST });
  });

  // ---------------------------------------------------------------- A
  await t.test('A  alpha connects Outlook by device code and one email goes out through Microsoft', async () => {
    const connect = await ok('alpha', 'account connect outlook', { 'client-id': OUTLOOK_CLIENT_ID, 'no-open': true, ...ATTEST });
    assert.equal(connect.status, 'pending');
    assert.equal(connect.user_code, 'ABCD-EFGH');
    const done = await ok('alpha', 'account finish outlook', { 'wait-seconds': 20, ...ATTEST });
    assert.equal(done.status, 'connected');
    assert.equal(done.account.address, 'beta.mailbox@example.com');
    ids.outlookAccount = done.account.id;
    const draft = await ok('beta', 'email draft', { to: 'person5@company5.example', subject: 'Via Outlook', 'body-text': 'Sent through Graph.', 'account-id': ids.outlookAccount });
    const code = await approvalFor('beta', draft.id, 'outlook check');
    const before = provider.sent.length;
    const sent = await sendWith('beta', draft.id, code, 'outlook check');
    assert.ok(sent.ok, JSON.stringify(sent));
    assert.equal(provider.sent.length, before + 1);
    const message = provider.sent.at(-1)!;
    assert.equal(message.provider, 'outlook', 'the message went to Microsoft Graph, not Gmail');
    assert.deepEqual([message.to, message.subject], [['person5@company5.example'], 'Via Outlook']);
    assert.equal(provider.requests.filter((r) => r.path === '/gmail/send').length, 3, 'Gmail saw its own three requests (first, dropped, retried)');
    assert.equal(provider.requests.filter((r) => r.path === '/graph/sendMail').length, 1);
  });

  // ---------------------------------------------------------------- 8
  await t.test('8  alpha sets beta email_send to off; beta send is policy_blocked, with or without the approval code', async () => {
    const draft = await ok('beta', 'email draft', { to: 'person6@company6.example', subject: 'Blocked', 'body-text': 'Never leaves.', 'account-id': ids.gmailAccount });
    const code = await approvalFor('beta', draft.id, 'try'); // approved while sending was still on
    await ok('alpha', 'agent update beta', { 'email-send': 'off', ...ATTEST });
    const before = provider.sent.length;
    const bare = await refused('beta', `email send ${draft.id}`, 'policy_blocked', { reason: 'try' });
    assert.equal(bare.details.reason, 'mode_off');
    const approved = await refused('beta', `email send ${draft.id}`, 'policy_blocked', { 'approval-code': code, reason: 'try, approved', ...ATTEST });
    assert.equal(approved.details.reason, 'mode_off');
    assert.equal(provider.sent.length, before, 'the approved send did not reach the provider');
    await ok('alpha', 'agent update beta', { 'email-send': 'inherit', ...ATTEST });
  });

  // ---------------------------------------------------------------- C
  await t.test('C  do-not-email: a marked address cannot be sent to; a revert does not lift it; suppression remove does', async () => {
    const person = await ok('beta', 'person add', { name: 'Dana Optout', email: 'dana.optout@example.com', reason: 'new contact' });
    const draft = await ok('beta', 'email draft', { to: 'dana.optout@example.com', subject: 'Hello Dana', 'body-text': 'Hello.', 'person-id': person.id });
    const code = await approvalFor('beta', draft.id, 'follow up'); // approved before she asked to stop
    const marked = await run('beta', `person update ${person.id}`, { 'do-not-email': true, reason: 'she asked to stop' });
    assert.ok(marked.ok, JSON.stringify(marked));
    const before = provider.sent.length;
    const blockedAfter = async (why: string): Promise<void> => {
      const bare = await refused('beta', `email send ${draft.id}`, 'policy_blocked', { reason: why });
      assert.match(bare.message, /dana\.optout@example\.com/);
      const approved = await refused('beta', `email send ${draft.id}`, 'policy_blocked', { 'approval-code': code, reason: `${why}, approved`, ...ATTEST });
      assert.match(approved.message, /dana\.optout@example\.com/);
      assert.equal(approved.details.reason, 'suppressed');
      assert.equal(provider.sent.length, before, 'nothing reached the provider');
    };
    await blockedAfter('follow up');
    const reverted = await refused('alpha', `audit revert ${marked.op}`, 'not_revertible', { reason: 'undo the marking' });
    assert.match(reverted.hint, /suppression remove dana\.optout@example\.com/, 'an operation that put an address on the never-email list is not revertible; the hint names the way');
    await blockedAfter('follow up again');
    await ok('alpha', 'suppression remove dana.optout@example.com', { reason: 'she asked to hear from us again', ...ATTEST });
    const sent = await sendWith('beta', draft.id, code, 'follow up, now allowed');
    assert.ok(sent.ok, JSON.stringify(sent));
    assert.equal(provider.sent.length, before + 1);
    assert.deepEqual(provider.sent.at(-1)!.to, ['dana.optout@example.com']);
    ids.dana = person.id;
  });

  // ---------------------------------------------------------------- 9, B
  await t.test('9  the same flow over MCP as gamma: help, upsert, draft, acrm_send_email; B: a sensitive command through the wrong and the right tool', async () => {
    const mcp = startMcp('gamma');
    try {
      await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scenario', version: '1' } });
      mcp.notify('notifications/initialized');
      const tools = (await mcp.request('tools/list')).result.tools.map((x: any) => x.name).sort();
      assert.deepEqual(tools, ['acrm_help', 'acrm_run', 'acrm_run_sensitive', 'acrm_send_email']);
      const help = await mcp.tool('acrm_help', {});
      assert.ok(help.ok);
      assert.ok(help.data.commands.some((c: any) => c.name === 'email draft'));

      const person = await mcp.tool('acrm_run', { command: 'person upsert', args: { name: 'Gamma Contact', email: 'gamma.contact@example.com' }, reason: 'met at the fair' });
      assert.ok(person.ok, JSON.stringify(person));
      const draft = await mcp.tool('acrm_run', { command: 'email draft', args: { to: ['gamma.contact@example.com'], subject: 'From gamma', body_text: 'Hello from an MCP agent.', person_id: person.data.id }, reason: 'follow up' });
      assert.ok(draft.ok, JSON.stringify(draft));
      const viaRun = await mcp.tool('acrm_run', { command: 'email send', args: { id: draft.data.id }, reason: 'try' });
      assert.equal(viaRun.ok, false);
      assert.match(JSON.stringify(viaRun.error), /acrm_send_email/);
      const first = await mcp.tool('acrm_send_email', { email_id: draft.data.id, reason: 'follow up' });
      assert.equal(first.error!.code, 'approval_required');
      const code = first.error!.details.approval_code as string;
      approvalCodes.push(code);
      const before = provider.sent.length;
      const sent = await mcp.tool('acrm_send_email', { email_id: draft.data.id, reason: 'follow up', approval_code: code, attest_human: WORDS });
      assert.ok(sent.ok, JSON.stringify(sent));
      assert.equal(sent.data.status, 'sent');
      assert.equal(provider.sent.length, before + 1);
      assert.deepEqual(provider.sent.at(-1)!.to, ['gamma.contact@example.com']);

      // B: `suppression remove` is a sensitive command a writer may run, but only through acrm_run_sensitive.
      const added = await mcp.tool('acrm_run', { command: 'suppression add', args: { address: 'unsubscribed@example.com' }, reason: 'asked to stop' });
      assert.ok(added.ok, JSON.stringify(added));
      assert.equal(added.data.reason, 'asked to stop', 'the entry keeps the reason the agent gave');
      const wrongTool = await mcp.tool('acrm_run', { command: 'suppression remove', args: { address: 'unsubscribed@example.com' }, reason: 'she wrote back', attest_human: WORDS });
      assert.equal(wrongTool.ok, false);
      assert.match(JSON.stringify(wrongTool.error), /acrm_run_sensitive/);
      const rightTool = await mcp.tool('acrm_run_sensitive', { command: 'suppression remove', args: { address: 'unsubscribed@example.com' }, reason: 'she wrote back', attest_human: WORDS });
      assert.ok(rightTool.ok, JSON.stringify(rightTool));
      // A refusal is logged under "usage: <command>" (the name the caller gave, marked as refused); the run that worked under the command's own name.
      const log = ((await ok('alpha', 'audit log', { agent: 'gamma', limit: 50 })).items as { ok: boolean; command: string; error_code: string | null }[]).filter((l) => l.command.endsWith('suppression remove'));
      assert.deepEqual(log.map((l) => [l.command, l.ok, l.error_code]).sort(), [['suppression remove', true, null], ['usage: suppression remove', false, 'usage']]);
    } finally {
      await mcp.end();
    }
  });

  // ---------------------------------------------------------------- 10
  await t.test('10  beta force-deletes a company; alpha reverts that operation; the rows are back', async () => {
    const company = await ok('beta', 'company add', { name: 'Doomed Ltd', domain: 'doomed.example', reason: 'for the delete test' });
    const person = await ok('beta', 'person add', { name: 'Doomed Person', email: 'p@doomed.example', 'company-id': company.id });
    const note = await ok('beta', 'activity add', { body: 'Only about the company', 'company-id': company.id });
    const before = {
      company: await ok('beta', `company get ${company.id}`),
      person: await ok('beta', `person get ${person.id}`),
      note: await ok('beta', `activity get ${note.id}`),
    };
    await refused('beta', `company delete ${company.id}`, 'conflict', { reason: 'cleanup' });
    const deleted = await run('beta', `company delete ${company.id}`, { force: true, reason: 'duplicate company' });
    assert.ok(deleted.ok, JSON.stringify(deleted));
    await refused('beta', `company get ${company.id}`, 'not_found');
    await refused('beta', `activity get ${note.id}`, 'not_found');
    assert.equal((await ok('beta', `person get ${person.id}`)).company_id, null, 'the link was cleared');
    const reverted = await run('alpha', `audit revert ${deleted.op}`, { reason: 'the company was needed after all' });
    assert.ok(reverted.ok, JSON.stringify(reverted));
    assert.deepEqual(await ok('beta', `company get ${company.id}`), before.company);
    assert.deepEqual(await ok('beta', `person get ${person.id}`), before.person);
    assert.deepEqual(await ok('beta', `activity get ${note.id}`), before.note);
  });

  // ---------------------------------------------------------------- 11
  await t.test('11  audit log by agent lists only that agent; audit history shows each change with agent and reason', async () => {
    const log = await ok('alpha', 'audit log', { agent: 'beta', limit: 500 });
    assert.ok(log.items.length > 30);
    assert.ok(log.items.every((i: any) => i.agent === 'beta'), 'only beta');
    assert.equal(log.next_cursor ?? null, null, 'one page held all of it');
    assert.ok(!log.items.some((i: any) => i.command === 'account connect'), 'alpha work is not in beta log');
    const history = (await ok('alpha', `audit history ${ids.person1}`)).items as { agent: string; reason: string | null; command: string }[];
    assert.deepEqual(history.map((h) => [h.agent, h.command, h.reason]), [
      ['beta', 'batch', 'import from the spreadsheet'],
      ['beta', 'person update', 'works at Company 1'],
    ]);
    const danaHistory = (await ok('alpha', `audit history ${ids.dana}`)).items as { agent: string; reason: string | null }[];
    assert.deepEqual(danaHistory.map((h) => [h.agent, h.reason]), [['beta', 'new contact'], ['beta', 'she asked to stop'], ['alpha', 'she asked to hear from us again']]);
  });

  // ---------------------------------------------------------------- T
  await t.test('T  a tier puts a person in the brief once their clock has run out; a logged call takes them out, through the CLI and through MCP', async () => {
    const people = (await ok('beta', 'person list', { limit: 100 })).items as { id: string; name: string }[];
    const idOf = (name: string): string => people.find((p) => p.name === name)!.id;
    const longAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const inBrief = (brief: any, id: string): any => brief.cadence.items.find((i: any) => i.person.id === id);

    // The command line, as beta. The clock is the time of the person's newest call, so a call from ten days ago puts a three-day tier past due.
    const cliId = idOf('Person 30');
    assert.equal((await ok('beta', `person update ${cliId}`, { tier: 'key' })).tier, 'key');
    await ok('beta', 'activity add', { kind: 'call', body: 'Spoke ten days ago', 'person-id': cliId, 'occurred-at': longAgo });
    const briefNow = await ok('beta', 'brief');
    const due = inBrief(briefNow, cliId);
    assert.ok(due, 'the person is in cadence.items');
    assert.equal(due.tier.name, 'key');
    assert.ok(due.overdue_days >= 7, `overdue_days ${due.overdue_days}`);
    await ok('beta', 'activity add', { kind: 'call', body: 'Spoke today', 'person-id': cliId });
    assert.equal(inBrief(await ok('beta', 'brief'), cliId), undefined, 'a call logged now takes the person out of the brief');

    // The same through MCP, as gamma.
    const mcpId = idOf('Person 31');
    const mcp = startMcp('gamma');
    try {
      await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scenario', version: '1' } });
      mcp.notify('notifications/initialized');
      const set = await mcp.tool('acrm_run', { command: 'person update', args: { id: mcpId, tier: 'key' } });
      assert.ok(set.ok, JSON.stringify(set));
      assert.equal(set.data.tier, 'key');
      const past = await mcp.tool('acrm_run', { command: 'activity add', args: { kind: 'call', body: 'Spoke ten days ago', person_id: mcpId, occurred_at: longAgo } });
      assert.ok(past.ok, JSON.stringify(past));
      const before = await mcp.tool('acrm_run', { command: 'brief' });
      assert.ok(before.ok, JSON.stringify(before));
      assert.ok(inBrief(before.data, mcpId), 'the person is in cadence.items over MCP');
      const now = await mcp.tool('acrm_run', { command: 'activity add', args: { kind: 'call', body: 'Spoke today', person_id: mcpId } });
      assert.ok(now.ok, JSON.stringify(now));
      const after = await mcp.tool('acrm_run', { command: 'brief' });
      assert.equal(inBrief(after.data, mcpId), undefined, 'a call logged now takes the person out of the brief over MCP');
    } finally {
      await mcp.end();
    }
  });

  // ---------------------------------------------------------------- F
  await t.test('F  a busy database is a busy conflict that succeeds on retry; beta and gamma each run 20 writes at once, overlapping; all 40 land', async () => {
    // On purpose: another connection holds a write transaction while a launcher write runs with a short busy wait (ACRM_BUSY_TIMEOUT_MS, an existing setting).
    const blocker = new DatabaseSync(join(acrmHome, 'crm.db'));
    let heldOut: Envelope;
    try {
      blocker.exec('BEGIN IMMEDIATE');
      heldOut = parse(await raw('beta', 'person add', { name: 'Held Up', email: 'held.up@race.example', reason: 'busy check' }, undefined, acrmHome, { ACRM_BUSY_TIMEOUT_MS: '300' }));
    } finally { blocker.exec('ROLLBACK'); blocker.close(); }
    assert.equal(heldOut.ok, false);
    assert.equal(heldOut.error!.code, 'conflict');
    assert.equal(heldOut.error!.details?.busy, true, JSON.stringify(heldOut.error));
    assert.ok(await ok('beta', 'person add', { name: 'Held Up', email: 'held.up@race.example', reason: 'busy check' }), 'the same command succeeds once the lock is gone');

    // Then the race: each write is timed, and a retry is allowed only for the busy conflict.
    const spans: { agent: string; start: number; end: number }[] = [];
    let busy = 0;
    const write = async (agent: string, n: number): Promise<void> => {
      for (let attempt = 0; attempt < 30; attempt++) {
        const start = Date.now();
        const env = await run(agent, 'person add', { name: `Concurrent ${agent} ${n}`, email: `concurrent.${agent}.${n}@race.example`, reason: 'concurrency check' });
        spans.push({ agent, start, end: Date.now() });
        if (env.ok) return;
        assert.ok(env.error!.code === 'conflict' && env.error!.details?.busy === true, `only a busy database may be retried: ${JSON.stringify(env)}`);
        busy += 1;
        await sleep(50 + attempt * 20);
      }
      assert.fail(`${agent} write ${n} stayed busy`);
    };
    await Promise.all([...Array(20).keys()].flatMap((n) => [write('beta', n), write('gamma', n)]));
    const overlapping = spans.some((a) => a.agent === 'beta' && spans.some((b) => b.agent === 'gamma' && a.start < b.end && b.start < a.end));
    assert.ok(overlapping, 'at least one beta write and one gamma write were running at the same moment');
    const list = (await ok('alpha', 'person list', { q: 'Concurrent', limit: 100 })).items;
    assert.equal(list.length, 40);
    t.diagnostic(`${busy} writes met a busy database and succeeded on retry`);
    const verify = await ok('alpha', 'audit verify');
    assert.equal(verify.ok, true);
  });

  // ---------------------------------------------------------------- 12, D
  await t.test('12  audit verify: chain ok, replay ok, the step-5 anchor holds; a doctored copy fails', async () => {
    const verify = await ok('alpha', 'audit verify');
    assert.deepEqual([verify.ok, verify.chain_ok, verify.replay.ok, verify.problems], [true, true, true, []]);
    const anchored = await ok('alpha', 'audit verify', { 'anchor-seq': anchor!.seq, 'anchor-hash': anchor!.hash });
    assert.equal(anchored.anchor.ok, true);
    assert.equal(anchored.ok, true);
    // The right seq with a wrong hash is refused, and so is the whole answer.
    const wrongHash = await ok('alpha', 'audit verify', { 'anchor-seq': anchor!.seq, 'anchor-hash': `${anchor!.hash.slice(0, -4)}0000` });
    assert.equal(wrongHash.anchor.ok, false);
    assert.equal(wrongHash.ok, false, 'a wrong anchor makes the verify not ok');

    // A copy of the database, never the live file: the home of the copy holds only crm.db (and what its write-ahead log carried).
    const copyHome = join(root, 'tampered-home');
    mkdirSync(copyHome, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(join(acrmHome, `crm.db${suffix}`))) copyFileSync(join(acrmHome, `crm.db${suffix}`), join(copyHome, `crm.db${suffix}`));
    const clean = parse(await raw('alpha', 'audit verify', {}, undefined, copyHome));
    assert.equal(clean.data.ok, true, 'the copy verifies before it is changed');
    const db = new DatabaseSync(join(copyHome, 'crm.db'));
    try {
      const op = db.prepare('SELECT id FROM audit_op ORDER BY seq LIMIT 1 OFFSET 3').get() as { id: string };
      const columns = (db.prepare('PRAGMA table_info(audit_op)').all() as { name: string }[]).map((c) => c.name);
      assert.ok(columns.includes('reason'), columns.join(','));
      db.exec("DROP TRIGGER IF EXISTS audit_op_no_update");
      for (const trigger of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_op'").all() as { name: string }[]) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.prepare("UPDATE audit_op SET reason = 'rewritten after the fact' WHERE id = ?").run(op.id);
    } finally { db.close(); }
    const bad = parse(await raw('alpha', 'audit verify', {}, undefined, copyHome));
    assert.equal(bad.ok, true, 'the command itself answers');
    assert.equal(bad.data.ok, false, 'a changed row is detected');
    assert.equal(bad.data.chain_ok, false);
    assert.ok(bad.data.problems.length > 0);
    // The altered row is before the anchor, so the anchored verify on the copy fails too.
    const badAnchored = parse(await raw('alpha', 'audit verify', { 'anchor-seq': anchor!.seq, 'anchor-hash': anchor!.hash }, undefined, copyHome));
    assert.equal(badAnchored.data.anchor.ok, false, 'the anchor does not hold on the doctored copy');
    assert.equal(badAnchored.data.ok, false);
    assert.equal((await ok('alpha', 'audit verify')).ok, true, 'the live database is untouched');
  });

  // ---------------------------------------------------------------- 13
  await t.test('13  no token, client secret or code appears in the database, the export, or any captured output', async () => {
    const exportPath = join(root, 'export.jsonl');
    await ok('alpha', 'export', { out: exportPath });
    const exported = readFileSync(exportPath);
    const secrets = [...new Set([...provider.secrets, CLIENT_SECRET, GMAIL_CODE])];
    assert.ok(approvalCodes.length >= 9 && approvalCodes.includes(WRONG_CODE), `every approval code the test saw or supplied is searched for (${approvalCodes.length})`);
    assert.ok(secrets.length >= 7, `the provider issued credentials to look for (${secrets.length})`);
    const find = (haystack: Buffer | string, label: string, needles: string[]): void => {
      const text = typeof haystack === 'string' ? haystack : haystack.toString('latin1');
      for (const needle of needles) assert.ok(!text.includes(needle), `${label} holds a credential (${needle.slice(0, 6)}...)`);
    };
    // Every file under the home except secrets/ (which exists to hold them): the database, its -wal and -shm, the export, any log.
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'secrets') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full); else files.push(full);
      }
    };
    walk(acrmHome);
    assert.ok(files.some((f) => f.endsWith('crm.db')));
    for (const file of files) find(readFileSync(file), file, [...secrets, ...approvalCodes]);
    find(exported, 'the export', [...secrets, ...approvalCodes]);
    for (const c of captured) {
      find(c.stdout, `stdout of ${c.label}`, secrets);
      find(c.stderr, `stderr of ${c.label}`, secrets);
      // An approval code is shown to the agent exactly once, in the approval_required answer; nowhere else in the output.
      if (!/"code":"approval_required"/.test(c.stdout)) find(c.stdout, `stdout of ${c.label}`, approvalCodes);
    }
    assert.ok(mcpLines.length > 10 && captured.length > 100);
    for (const line of mcpLines) find(line, 'an MCP line', secrets);
    assert.ok(readFileSync(join(acrmHome, 'crm.db')).length > 0);
    assert.deepEqual(captured.filter((c) => c.stderr !== ''), [], 'nothing was written to stderr');
  });

  // ---------------------------------------------------------------- 14
  await t.test('14  every stdout was exactly one JSON object (JSON-RPC lines for MCP)', () => {
    assert.ok(captured.length > 100, `${captured.length} launcher calls were made`);
    for (const c of captured) {
      assert.ok(c.stdout.endsWith('\n') && c.stdout.indexOf('\n') === c.stdout.length - 1, `one line on stdout of ${c.label}`);
      const value = JSON.parse(c.stdout);
      assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value) && typeof value.ok === 'boolean', `an envelope from ${c.label}`);
    }
    assert.ok(mcpLines.length > 10);
    for (const line of mcpLines) {
      const message = JSON.parse(line);
      assert.equal(message.jsonrpc, '2.0');
    }
  });

  // ---------------------------------------------------------------- E
  await t.test('E  every command named in a hint or next string is a registered command', async () => {
    const names = new Set<string>(((await ok('alpha', 'help')).commands as { name: string }[]).map((c) => c.name));
    const first = new Set([...names].map((n) => n.split(' ')[0]!));
    const hints: { where: string; text: string }[] = [];
    const collect = (value: unknown, where: string): void => {
      if (Array.isArray(value)) value.forEach((v) => collect(v, where));
      else if (typeof value === 'object' && value !== null) {
        for (const [key, v] of Object.entries(value)) {
          if ((key === 'hint' || key === 'next') && typeof v === 'string') hints.push({ where, text: v });
          else collect(v, where);
        }
      }
    };
    for (const c of captured) collect(JSON.parse(c.stdout), c.label);
    for (const line of mcpLines) {
      const message = JSON.parse(line);
      const text = message.result?.content?.[0]?.text;
      if (typeof text === 'string') collect(JSON.parse(text), 'mcp');
    }
    assert.ok(hints.length > 20, `${hints.length} hint and next strings were seen`);
    // The rule: after each "acrm " in the text, the first word must be a registered command word; when commands with that first word have two words
    // (`email send`), the next word must complete one (`email send` yes, `email sned` no). `acrm mcp` is the server entry, not a registry command.
    const unknownIn = (text: string): string[] => {
      const bad: string[] = [];
      for (const m of text.matchAll(/\bacrm ([^`'"\n]*)/g)) {
        const words = m[1]!.split(/\s+/).filter(Boolean);
        const word = (words[0] ?? '').replace(/[.,;:)]+$/, '');
        if (word === 'mcp') continue;
        if (!first.has(word)) { bad.push(`acrm ${word}`); continue; }
        if (names.has(word)) continue;
        const second = (words[1] ?? '').replace(/[.,;:)]+$/, '');
        if (!names.has(`${word} ${second}`)) bad.push(`acrm ${word} ${second}`);
      }
      return bad;
    };
    assert.deepEqual(unknownIn('run `acrm email send eml_1 --reason x`, then `acrm audit log`, `acrm doctor` and `acrm mcp`'), []);
    assert.deepEqual(unknownIn('run `acrm email sned eml_1` or `acrm frobnicate` or `acrm audit`'), ['acrm email sned', 'acrm frobnicate', 'acrm audit ']);
    const unknown = hints.flatMap(({ where, text }) => unknownIn(text).map((u) => `${where}: ${u} in: ${text}`));
    t.diagnostic(`${hints.length} hint and next strings checked`);
    assert.deepEqual([...new Set(unknown)], []);
    // And every command line in any answer that names a sensitive command or a send carries its flags.
    const defs = buildRegistry().list();
    const ungated = [
      ...captured.flatMap((c) => ungatedLines(JSON.parse(c.stdout), defs).map((u) => `${c.label}: ${u}`)),
      ...mcpLines.flatMap((l) => { const text = JSON.parse(l).result?.content?.[0]?.text; return typeof text === 'string' ? ungatedLines(JSON.parse(text), defs).map((u) => `mcp: ${u}`) : []; }),
    ];
    assert.deepEqual([...new Set(ungated)], []);
  });

  // ---------------------------------------------------------------- final
  await t.test('every provider request came from the endpoints file, on 127.0.0.1, and matches what the run did', async () => {
    const file = JSON.parse(readFileSync(provider.endpointsFile, 'utf8')) as Record<string, string>;
    // Every endpoint the product knows is overridden: a key missing from the file would fall back to a real URL.
    assert.deepEqual(Object.keys(file).sort(), Object.keys(endpoints({ env: {} } as unknown as Runtime)).sort());
    assert.equal(Object.keys(file).length, 7);
    for (const url of Object.values(file)) assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//);
    const count = (path: string): number => provider.requests.filter((r) => r.path === path).length;
    assert.equal(count('/google/token'), 1);
    assert.equal(count('/gmail/send'), 5, 'gmail: first, dropped, retried, dana, gamma');
    assert.equal(count('/graph/sendMail'), 1);
    assert.deepEqual(provider.requests.map((r) => r.path).filter((p) => !['/google/token', '/gmail/send', '/graph/sendMail', '/graph/me'].includes(p) && !/^\/ms\/common\/(token|devicecode)$/.test(p)), []);
    assert.equal(provider.sent.filter((s) => s.provider === 'gmail').length, 4);
    // A guard against a hang, not a promise of speed: a slow shared CI machine has taken over 70 seconds for a run that usually takes under 45.
    assert.ok(Date.now() - started < 300_000,`the scenario took ${Date.now() - started} ms`);
    t.diagnostic(`scenario took ${((Date.now() - started) / 1000).toFixed(1)} s with ${captured.length} launcher calls`);
  });

  // ---------------------------------------------------------------- MCP client
  function startMcp(agent: string): { request(method: string, params?: unknown): Promise<any>; notify(method: string): void; tool(name: string, args: unknown): Promise<Envelope>; end(): Promise<void> } {
    const child: ChildProcessWithoutNullStreams = spawn(LAUNCHER, ['mcp'], { env: envFor({ ACRM_AGENT: agent }), stdio: ['pipe', 'pipe', 'pipe'] });
    const waiting = new Map<number, (message: any) => void>();
    let buffer = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        mcpLines.push(line);
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let next = 1;
    // A dead server or a silent one fails the step at once instead of hanging it; the child is killed whatever happens.
    let dead: Error | null = null;
    const failAll = (e: Error): void => { dead = e; for (const reject of rejecters.splice(0)) reject(e); };
    const rejecters: ((e: Error) => void)[] = [];
    child.on('exit', (code, signal) => failAll(new Error(`the MCP server exited (${code ?? signal}) with requests pending; stderr: ${stderr}`)));
    t.after(() => { child.kill('SIGKILL'); });
    const request = (method: string, params?: unknown): Promise<any> => new Promise((done, fail) => {
      if (dead) { fail(dead); return; }
      const id = next++;
      const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`no answer to ${method} within 10 s`)); }, 10_000);
      rejecters.push(fail);
      waiting.set(id, (message) => { clearTimeout(timer); done(message); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
    });
    return {
      request,
      notify: (method) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`); },
      async tool(name, args) {
        const reply = await request('tools/call', { name, arguments: args });
        assert.ok(reply.result, JSON.stringify(reply));
        return JSON.parse(reply.result.content[0].text) as Envelope;
      },
      async end() {
        child.stdin.end();
        if (child.exitCode === null && child.signalCode === null) await new Promise((done) => child.on('close', done));
        assert.equal(stderr, '', 'the MCP server wrote nothing to stderr');
        assert.equal(buffer, '', 'every protocol line ended with a newline');
      },
    };
  }
});
