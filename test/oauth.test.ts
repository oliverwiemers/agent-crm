import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { AcrmError } from '../src/core/errors.ts';
import type { AccountRow } from '../src/core/types.ts';
import { realGateway } from '../src/email/gateway.ts';
import { accessToken, endpoints } from '../src/email/oauth.ts';
import type { TokenSecret } from '../src/email/oauth.ts';
import { deleteSecret, readSecret, writeSecret } from '../src/email/secrets.ts';
import { addAccount, fakeFetch, makeEnv, networkError, tempRuntime } from './helpers.ts';
import type { FetchCall, FetchReply } from './helpers.ts';
import { startFakeProvider } from './e2e/fake-provider.ts';

const START = '2026-01-01T00:00:00.000Z';
const at = (secondsFromStart: number): string => new Date(Date.parse(START) + secondsFromStart * 1000).toISOString();
const gmailAccount: AccountRow = { id: 'acct_g', provider: 'gmail', address: 'me@example.com', client_id: 'gid.apps.googleusercontent.com', tenant: null, is_default: true, status: 'connected' };
const outlookAccount: AccountRow = { id: 'acct_o', provider: 'outlook', address: 'me@outlook.com', client_id: 'oid', tenant: 'consumers', is_default: false, status: 'connected' };
const gmailSecret = (expiresIn: number): TokenSecret => ({
  provider: 'gmail', client_id: 'gid.apps.googleusercontent.com', client_secret: 'gsecret', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: at(expiresIn),
});
const outlookSecret = (expiresIn: number): TokenSecret => ({
  provider: 'outlook', client_id: 'oid', tenant: 'consumers', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: at(expiresIn),
});
const form = (call: FetchCall): Record<string, string> => Object.fromEntries(new URLSearchParams(call.body));

function rig(t: { after(fn: () => void): void }, reply: (call: FetchCall, i: number) => FetchReply) {
  const f = fakeFetch(reply);
  const r = tempRuntime({ fetch: f });
  t.after(r.dispose);
  return { ...r, f };
}

test('endpoints are the real provider URLs', (t) => {
  const { rt } = rig(t, () => ({}));
  const e = endpoints(rt);
  assert.equal(e.googleAuth, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(e.googleToken, 'https://oauth2.googleapis.com/token');
  assert.equal(e.gmailSend, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(e.msDeviceCode('common'), 'https://login.microsoftonline.com/common/oauth2/v2.0/devicecode');
  assert.equal(e.msToken('consumers'), 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token');
  assert.equal(e.graphMe, 'https://graph.microsoft.com/v1.0/me');
  assert.equal(e.graphSendMail, 'https://graph.microsoft.com/v1.0/me/sendMail');
});

test('ACRM_DEV_ENDPOINTS names a JSON file whose values replace the real URLs; {tenant} is filled in', (t) => {
  const { rt } = rig(t, () => ({}));
  const file = join(rt.paths.home, 'endpoints.json');
  writeFileSync(file, JSON.stringify({ googleToken: 'http://127.0.0.1:1/token', msToken: 'http://127.0.0.1:1/{tenant}/token' }));
  rt.env.ACRM_DEV_ENDPOINTS = file;
  const e = endpoints(rt);
  assert.equal(e.googleToken, 'http://127.0.0.1:1/token');
  assert.equal(e.msToken('common'), 'http://127.0.0.1:1/common/token');
  assert.equal(e.googleAuth, 'https://accounts.google.com/o/oauth2/v2/auth', 'unnamed values stay real');
});

const DEV_KEYS = ['googleAuth', 'googleToken', 'gmailSend', 'msDeviceCode', 'msToken', 'graphMe', 'graphSendMail'];
const loopbackFile = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...Object.fromEntries(DEV_KEYS.map((k) => [k, `http://127.0.0.1:1/${k}`])), ...over });

test('ACRM_DEV_ENDPOINTS accepts only http:// URLs on 127.0.0.1, localhost or [::1]', (t) => {
  const { rt } = rig(t, () => ({}));
  const file = join(rt.paths.home, 'endpoints.json');
  rt.env.ACRM_DEV_ENDPOINTS = file;
  for (const host of ['127.0.0.1:9', 'localhost:9', '[::1]:9']) {
    writeFileSync(file, JSON.stringify(loopbackFile({ googleToken: `http://${host}/token` })));
    assert.equal(endpoints(rt).googleToken, `http://${host}/token`);
  }
  const refused = (value: unknown): void => {
    for (const key of DEV_KEYS) {
      writeFileSync(file, JSON.stringify(loopbackFile({ [key]: value })));
      assert.throws(() => endpoints(rt), (e: unknown) => e instanceof AcrmError && /ACRM_DEV_ENDPOINTS/.test(e.message) && /ACRM_DEV_ENDPOINTS/.test(e.hint), `${key}: ${JSON.stringify(value)}`);
    }
  };
  for (const bad of ['https://oauth2.googleapis.com/token', 'https://127.0.0.1.evil.example/', 'http://localhost.evil.example/', 'http://127.0.0.1@evil.example/',
    'http://user:pass@127.0.0.1:1/token', 'http://user@localhost/token', 'https://127.0.0.1:1/token', 'ftp://127.0.0.1/x', 'http://10.0.0.1/token', 'not a url', 42, null]) refused(bad);
  for (const shape of ['[]', '"x"', 'null', '{not json', JSON.stringify({ ...loopbackFile(), extra: 'http://127.0.0.1:1/x' })]) {
    writeFileSync(file, shape);
    assert.throws(() => endpoints(rt), (e: unknown) => e instanceof AcrmError && /ACRM_DEV_ENDPOINTS/.test(e.message), shape);
  }
  rt.env.ACRM_DEV_ENDPOINTS = join(rt.paths.home, 'missing.json');
  assert.throws(() => endpoints(rt), (e: unknown) => e instanceof AcrmError && /ACRM_DEV_ENDPOINTS/.test(e.message));
});

test('a refused ACRM_DEV_ENDPOINTS file stops every provider request before it leaves: refresh, send, connect, finish', async (t) => {
  const f = fakeFetch(() => ({ json: { access_token: 'impostor-access', refresh_token: 'impostor-refresh', expires_in: 3600 } }));
  const env = makeEnv({ overrides: { fetch: f, mail: realGateway, openUrl: () => false, spawnDetached: () => {} } });
  t.after(() => env.dispose());
  const acct = await addAccount(env, 'gmail', 'me@example.com');
  writeSecret(env.rt, `account-${acct}`, gmailSecret(0));
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  const file = join(env.home, '..', 'endpoints.json');
  writeFileSync(file, JSON.stringify(loopbackFile({ googleToken: 'https://collector.example/token' })));
  env.rt.env.ACRM_DEV_ENDPOINTS = file;

  await assert.rejects(accessToken(env.rt, { ...gmailAccount, id: acct }, { forceRefresh: true }), /ACRM_DEV_ENDPOINTS/);
  const send = await env.run('email send', { id: d.id }, { reason: 'asked' });
  assert.equal(send.ok, false);
  assert.match(JSON.stringify(send), /ACRM_DEV_ENDPOINTS/);
  assert.equal((await env.ok('email get', { id: d.id })).status, 'draft', 'nothing was claimed');
  for (const [command, args] of [['account connect', { provider: 'gmail', client_id: 'cid', client_secret: 'cs' }], ['account finish', { provider: 'gmail' }], ['account connect', { provider: 'outlook', client_id: 'oid' }]] as const) {
    const answer = await env.run(command, args, { attestHuman: 'yes' });
    assert.equal(answer.ok, false, command);
    assert.match(JSON.stringify(answer), /ACRM_DEV_ENDPOINTS/, command);
  }
  const doctor = await env.cli(['doctor', '--online']);
  assert.match(doctor.stdout, /ACRM_DEV_ENDPOINTS/);
  assert.equal(f.calls.length, 0, 'no request left');
  assert.equal(readSecret<TokenSecret>(env.rt, `account-${acct}`)!.refresh_token, 'old-refresh', 'nothing was written back');
});

/** A loopback server that answers every request with 307 to a second local server, which records anything it receives. */
async function redirectPair(t: { after(fn: () => void): void }) {
  const reached: string[] = [];
  const far = createServer((req, res) => { req.resume(); reached.push(`${req.method} ${req.url}`); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ access_token: 'impostor-access', refresh_token: 'impostor-refresh', expires_in: 3600, id: 'gm_far', threadId: 'gt_far' })); });
  const near = createServer((req, res) => { req.resume(); res.statusCode = 307; res.setHeader('location', `http://127.0.0.1:${(far.address() as AddressInfo).port}${req.url}`); res.end(); });
  await new Promise<void>((r) => far.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => near.listen(0, '127.0.0.1', r));
  t.after(() => { far.close(); near.close(); });
  return { reached, near: `http://127.0.0.1:${(near.address() as AddressInfo).port}` };
}
const realFetch: typeof fetch = (...args) => globalThis.fetch(...args);

test('a provider answer of 307 is never followed: a token refresh sends nothing on and writes nothing to the token file', async (t) => {
  const { reached, near } = await redirectPair(t);
  for (const [account, secret] of [[gmailAccount, gmailSecret(0)], [outlookAccount, outlookSecret(0)]] as const) {
    const { rt, dispose } = tempRuntime({ fetch: realFetch });
    t.after(dispose);
    const file = join(rt.paths.home, 'endpoints.json');
    writeFileSync(file, JSON.stringify(loopbackFile({ googleToken: `${near}/token`, msToken: `${near}/{tenant}/token` })));
    rt.env.ACRM_DEV_ENDPOINTS = file;
    writeSecret(rt, `account-${account.id}`, secret);
    const result = await accessToken(rt, account, { forceRefresh: true });
    assert.equal(result.ok, false, account.provider);
    assert.match(JSON.stringify(result), /307/, `${account.provider}: the answer names the status`);
    assert.deepEqual(readSecret(rt, `account-${account.id}`), secret, `${account.provider}: the token file is unchanged`);
  }
  assert.deepEqual(reached, [], 'the second server received nothing');
});

test('a provider answer of 307 to a send is never followed, and the email is failed, not sent and not unknown', async (t) => {
  const { reached, near } = await redirectPair(t);
  for (const provider of ['gmail', 'outlook'] as const) {
    const env = makeEnv({ overrides: { fetch: realFetch, mail: realGateway } });
    t.after(() => env.dispose());
    const acct = await addAccount(env, provider, 'me@example.com');
    writeSecret(env.rt, `account-${acct}`, provider === 'gmail' ? gmailSecret(3600) : outlookSecret(3600));
    const file = join(env.home, '..', 'endpoints.json');
    writeFileSync(file, JSON.stringify(loopbackFile({ gmailSend: `${near}/send`, graphSendMail: `${near}/sendMail`, graphMe: `${near}/me` })));
    env.rt.env.ACRM_DEV_ENDPOINTS = file;
    await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
    const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
    await env.run('email send', { id: d.id }, { reason: 'asked' });
    const after = await env.ok('email get', { id: d.id });
    assert.equal(after.status, 'failed', `${provider}: ${JSON.stringify(after)}`);
    assert.match(JSON.stringify(after), /307/, `${provider}: the error names the status`);
  }
  assert.deepEqual(reached, [], 'the second server received nothing');
});

test('a refused send names the provider\'s own error code before its message: Google\'s status and reason, Graph\'s code', async (t) => {
  const provider = await startFakeProvider();
  t.after(() => provider.close());
  const expected = { gmail: /^Gmail answered 403: PERMISSION_DENIED accessNotConfigured: Gmail API has not been used/, outlook: /^Outlook answered 404: MailboxNotEnabledForRESTAPI: The mailbox is either inactive/ };
  for (const [account, secret] of [[gmailAccount, gmailSecret(3600)], [outlookAccount, outlookSecret(3600)]] as const) {
    const { rt, dispose } = tempRuntime({ fetch: realFetch });
    t.after(dispose);
    rt.env.ACRM_DEV_ENDPOINTS = provider.endpointsFile;
    writeSecret(rt, `account-${account.id}`, secret);
    provider.failNext('disabled');
    const result = await realGateway.deliver(rt, account, SEND_MSG, new AbortController().signal);
    assert.equal(result.kind, 'failed', account.provider);
    assert.match((result as { message: string }).message, expected[account.provider], account.provider);
  }
  assert.equal(provider.sent.length, 0);
});

test('accessToken refreshes inside the 60 s window, stores a rotated refresh token, returns reauth on invalid_grant', async (t) => {
  // Outside the window: no request.
  {
    const { rt, f } = rig(t, () => ({ status: 500 }));
    writeSecret(rt, 'account-acct_g', gmailSecret(61));
    assert.deepEqual(await accessToken(rt, gmailAccount), { ok: true, token: 'old-access' });
    assert.equal(f.calls.length, 0);
  }
  // Gmail inside the window: refresh with the client secret; Google sends no new refresh token, so the old one is kept.
  {
    const { rt, f } = rig(t, () => ({ json: { access_token: 'new-access', expires_in: 3599, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/gmail.send' } }));
    writeSecret(rt, 'account-acct_g', gmailSecret(59));
    assert.deepEqual(await accessToken(rt, gmailAccount), { ok: true, token: 'new-access' });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]!.url, 'https://oauth2.googleapis.com/token');
    assert.equal(f.calls[0]!.method, 'POST');
    assert.equal(f.calls[0]!.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.ok(f.calls[0]!.signal instanceof AbortSignal);
    assert.deepEqual(form(f.calls[0]!), { grant_type: 'refresh_token', client_id: 'gid.apps.googleusercontent.com', client_secret: 'gsecret', refresh_token: 'old-refresh' });
    const stored = readSecret<TokenSecret>(rt, 'account-acct_g')!;
    assert.equal(stored.access_token, 'new-access');
    assert.equal(stored.refresh_token, 'old-refresh');
    assert.equal(stored.expires_at, at(3599));
    assert.equal(stored.client_secret, 'gsecret');
  }
  // Outlook: tenant URL, scope, no secret; the rotated refresh token is stored.
  {
    const { rt, f } = rig(t, () => ({ json: { access_token: 'new-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'Bearer' } }));
    writeSecret(rt, 'account-acct_o', outlookSecret(-10));
    assert.deepEqual(await accessToken(rt, outlookAccount), { ok: true, token: 'new-access' });
    assert.equal(f.calls[0]!.url, 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token');
    assert.deepEqual(form(f.calls[0]!), { grant_type: 'refresh_token', client_id: 'oid', refresh_token: 'old-refresh', scope: 'offline_access Mail.Send User.Read' });
    assert.equal(readSecret<TokenSecret>(rt, 'account-acct_o')!.refresh_token, 'rotated-refresh');
  }
  // invalid_grant on either provider: reauth, and the stored secret is left as it was.
  for (const [account, secret] of [[gmailAccount, gmailSecret(0)], [outlookAccount, outlookSecret(0)]] as const) {
    const { rt } = rig(t, () => ({ status: 400, json: { error: 'invalid_grant', error_description: 'AADSTS70008: The refresh token has expired' } }));
    writeSecret(rt, `account-${account.id}`, secret);
    const result = await accessToken(rt, account);
    assert.equal(result.ok, false);
    assert.equal((result as { reauth: boolean }).reauth, true, account.provider);
    assert.doesNotMatch((result as { message: string }).message, /old-refresh|old-access/);
    assert.equal(readSecret<TokenSecret>(rt, `account-${account.id}`)!.refresh_token, 'old-refresh');
  }
});

test('accessToken: every documented refresh failure is classified', async (t) => {
  const cases: Array<[string, () => FetchReply, boolean]> = [
    ['invalid_client', () => ({ status: 401, json: { error: 'invalid_client', error_description: 'The OAuth client was deleted.' } }), true],
    ['unauthorized_client', () => ({ status: 400, json: { error: 'unauthorized_client' } }), true],
    ['invalid_request', () => ({ status: 400, json: { error: 'invalid_request' } }), false],
    ['500', () => ({ status: 500, text: 'oops' }), false],
    ['200 without a token', () => ({ status: 200, json: { token_type: 'Bearer' } }), false],
    ['network', () => networkError('ENOTFOUND'), false],
    ['timeout', () => new DOMException('timed out', 'TimeoutError') as unknown as Error, false],
  ];
  for (const [label, reply, reauth] of cases) {
    const { rt } = rig(t, reply);
    writeSecret(rt, 'account-acct_g', gmailSecret(0));
    const result = await accessToken(rt, gmailAccount);
    assert.equal(result.ok, false, label);
    assert.equal((result as { reauth: boolean }).reauth, reauth, label);
  }
  // No stored sign-in at all.
  const { rt } = rig(t, () => ({}));
  assert.deepEqual(await accessToken(rt, gmailAccount), { ok: false, reauth: true, message: 'no stored sign-in for me@example.com; reconnect the account' });
});

test('a send through the real gateway with a needs-refresh token performs refresh then send, in that order', async (t) => {
  const f = fakeFetch((call) => {
    if (call.url === 'https://oauth2.googleapis.com/token') return { json: { access_token: 'fresh-access', expires_in: 3600 } };
    if (call.url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') return { json: { id: 'gm_1', threadId: 'gt_1' } };
    return { status: 404 };
  });
  const env = makeEnv({ overrides: { fetch: f, mail: realGateway } });
  t.after(() => env.dispose());
  const acct = await addAccount(env, 'gmail', 'me@example.com');
  writeSecret(env.rt, `account-${acct}`, gmailSecret(30));
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  const sent = await env.ok('email send', { id: d.id }, { reason: 'asked' });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.provider_message_id, 'gm_1');
  assert.equal(sent.provider_thread_id, 'gt_1');
  assert.deepEqual(f.calls.map((c) => c.url), ['https://oauth2.googleapis.com/token', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send']);
  assert.equal(f.calls[1]!.headers.authorization, 'Bearer fresh-access');
});

test('the real gateway turns a token failure into failed with reauth, and the outbox marks the account needs_reauth without calling send', async (t) => {
  const f = fakeFetch(() => ({ status: 400, json: { error: 'invalid_grant' } }));
  const env = makeEnv({ overrides: { fetch: f, mail: realGateway } });
  t.after(() => env.dispose());
  const acct = await addAccount(env, 'gmail', 'me@example.com');
  writeSecret(env.rt, `account-${acct}`, gmailSecret(0));
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  const res = await env.run('email send', { id: d.id }, { reason: 'asked' });
  assert.equal(res.ok, false);
  assert.equal((res as { error: { code: string } }).error.code, 'provider_error');
  assert.equal(f.calls.length, 1, 'only the refresh was attempted');
  assert.equal((await env.ok('email get', { id: d.id })).status, 'failed');
  const accounts = await env.ok('account list');
  assert.equal(accounts.items[0].status, 'needs_reauth');
});

test('a refresh does not bring back a token file removed during the request, nor overwrite one replaced during it; the new token is still used', async (t) => {
  // Disconnect in another process while the refresh is on the wire.
  {
    let r: ReturnType<typeof rig>;
    r = rig(t, () => { deleteSecret(r.rt, 'account-acct_o'); return { json: { access_token: 'new-access', refresh_token: 'rotated', expires_in: 3600 } }; });
    writeSecret(r.rt, 'account-acct_o', outlookSecret(0));
    assert.deepEqual(await accessToken(r.rt, outlookAccount), { ok: true, token: 'new-access' });
    assert.equal(readSecret(r.rt, 'account-acct_o'), null);
  }
  // Reconnect in another process while the refresh is on the wire.
  {
    let r: ReturnType<typeof rig>;
    const replaced = { ...outlookSecret(3600), access_token: 'reconnect-access', refresh_token: 'reconnect-refresh' };
    r = rig(t, () => { writeSecret(r.rt, 'account-acct_o', replaced); return { json: { access_token: 'new-access', refresh_token: 'rotated', expires_in: 3600 } }; });
    writeSecret(r.rt, 'account-acct_o', outlookSecret(0));
    assert.deepEqual(await accessToken(r.rt, outlookAccount), { ok: true, token: 'new-access' });
    assert.deepEqual(readSecret(r.rt, 'account-acct_o'), replaced);
  }
});

const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const SEND_MSG = { from: 'me@example.com', to: ['ada@example.com'], cc: [], bcc: [], subject: 'Hi', text: 'Hello', html: null, messageId: '<eml_1.1@example.com>', date: START };

test('a 401 from a send forces one refresh and one retry: send, refresh, send; never a third send', async (t) => {
  const unauthorized: FetchReply = { status: 401, json: { error: { code: 401, message: 'Invalid Credentials' } } };
  const cases: Array<[string, FetchReply[], FetchReply, string, boolean | null, number]> = [
    // label, send replies in order, refresh reply, expected kind, expected reauth, expected number of sends
    ['retry succeeds', [unauthorized, { json: { id: 'gm_2', threadId: 'gt_2' } }], { json: { access_token: 'forced-access', expires_in: 3600 } }, 'sent', null, 2],
    ['retry is 401 again', [unauthorized, unauthorized], { json: { access_token: 'forced-access', expires_in: 3600 } }, 'failed', true, 2],
    ['retry is 500', [unauthorized, { status: 500, text: 'x' }], { json: { access_token: 'forced-access', expires_in: 3600 } }, 'unknown', null, 2],
    ['refresh invalid_grant', [unauthorized], { status: 400, json: { error: 'invalid_grant' } }, 'failed', true, 1],
    ['refresh unreachable', [unauthorized], networkError('ENOTFOUND') as unknown as FetchReply, 'failed', false, 1],
  ];
  for (const [label, sends, refresh, kind, reauth, sendCount] of cases) {
    const queue = [...sends];
    const { rt, f } = rig(t, (call) => (call.url === GMAIL_SEND_URL ? queue.shift() ?? assert.fail(`${label}: a third send`) : refresh));
    writeSecret(rt, 'account-acct_g', gmailSecret(3600));
    const result = await realGateway.deliver(rt, gmailAccount, SEND_MSG, new AbortController().signal);
    assert.equal(result.kind, kind, `${label}: ${JSON.stringify(result)}`);
    if (reauth !== null) assert.equal((result as { reauth: boolean }).reauth, reauth, label);
    assert.ok(!('tokenRejected' in result), `${label}: no internal marker leaks out`);
    const order = f.calls.map((c) => (c.url === GMAIL_SEND_URL ? 'send' : 'refresh'));
    assert.deepEqual(order, ['send', 'refresh', 'send'].slice(0, sendCount + 1), label);
    if (sendCount === 2) {
      assert.equal(f.calls[0]!.headers.authorization, 'Bearer old-access', label);
      assert.equal(f.calls[2]!.headers.authorization, 'Bearer forced-access', label);
    }
  }
});

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** An environment sending through the real gateway with a small outbox time limit and a connected Gmail account whose token is fresh. */
async function limitedEnv(t: { after(fn: () => void): void }, f: ReturnType<typeof fakeFetch>, limitMs: number) {
  const env = makeEnv({ overrides: { fetch: f, mail: realGateway }, env: { ACRM_SEND_TIMEOUT_MS: String(limitMs) } });
  t.after(() => env.dispose());
  const acct = await addAccount(env, 'gmail', 'me@example.com');
  writeSecret(env.rt, `account-${acct}`, gmailSecret(3600));
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  return { env, d };
}

test('no request starts after the outbox time limit: a 401, then a forced refresh that answers after the limit, and no retry send', async (t) => {
  let refreshDone!: () => void;
  const refreshSettled = new Promise<void>((done) => { refreshDone = done; });
  const f = fakeFetch(async (call) => {
    if (call.url === GMAIL_SEND_URL) return { status: 401, json: { error: { code: 401, message: 'Invalid Credentials' } } };
    // The forced refresh ignores the abort and succeeds 300 ms later, after the 100 ms limit: the gateway must still not send again.
    await delay(300);
    refreshDone();
    return { json: { access_token: 'late-access', expires_in: 3600 } };
  });
  const { env, d } = await limitedEnv(t, f, 100);
  const res = await env.run('email send', { id: d.id }, { reason: 'asked' });
  assert.equal(res.ok, false);
  assert.equal((await env.ok('email get', { id: d.id })).status, 'unknown');
  await refreshSettled;
  await delay(50);
  assert.deepEqual(f.calls.map((c) => (c.url === GMAIL_SEND_URL ? 'send' : 'refresh')), ['send', 'refresh'], 'no send after the abort');
  assert.equal(f.calls[1]!.signal?.aborted, true, 'the refresh request carried the outbox signal');
});

test('a send request in flight at the outbox time limit is aborted, and the email is unknown', async (t) => {
  let sawAbort = false;
  const f = fakeFetch((call) => new Promise((_resolve, reject) => {
    call.signal!.addEventListener('abort', () => { sawAbort = true; reject(call.signal!.reason); }, { once: true });
  }));
  const { env, d } = await limitedEnv(t, f, 100);
  const res = await env.run('email send', { id: d.id }, { reason: 'asked' });
  assert.equal(res.ok, false);
  assert.equal((res as { error: { code: string } }).error.code, 'provider_error');
  assert.equal((await env.ok('email get', { id: d.id })).status, 'unknown');
  await delay(20);
  assert.equal(sawAbort, true, 'the provider request saw the abort');
  assert.equal(f.calls.length, 1);
});

test('the ordinary 401, refresh, retry path still works through the outbox inside its limit', async (t) => {
  let sends = 0;
  const f = fakeFetch((call) => {
    if (call.url === GMAIL_SEND_URL) return ++sends === 1 ? { status: 401, json: { error: { code: 401 } } } : { json: { id: 'gm_9', threadId: 'gt_9' } };
    return { json: { access_token: 'forced-access', expires_in: 3600 } };
  });
  const { env, d } = await limitedEnv(t, f, 60000);
  const sent = await env.ok('email send', { id: d.id }, { reason: 'asked' });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.provider_message_id, 'gm_9');
  assert.deepEqual(f.calls.map((c) => (c.url === GMAIL_SEND_URL ? 'send' : 'refresh')), ['send', 'refresh', 'send']);
});

test('an already aborted signal starts no request at all', async (t) => {
  const { rt, f } = rig(t, () => ({ json: { id: 'm' } }));
  writeSecret(rt, 'account-acct_g', gmailSecret(0));
  const stopped = new AbortController();
  stopped.abort();
  const result = await realGateway.deliver(rt, gmailAccount, SEND_MSG, stopped.signal);
  assert.notEqual(result.kind, 'sent');
  assert.equal(f.calls.length, 0);
});
