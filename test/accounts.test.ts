import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Envelope, Globals } from '../src/core/types.ts';
import { realGateway } from '../src/email/gateway.ts';
import { readSecret, writeSecret } from '../src/email/secrets.ts';
import { fakeFetch, idToken, makeEnv, networkError, rawConnection } from './helpers.ts';
import type { FetchCall, FetchReply, TestEnv } from './helpers.ts';

const GMAIL_CLIENT = '123-abc.apps.googleusercontent.com';
const GMAIL_SECRET = 'GOCSPX-client-secret-value';
const OUTLOOK_CLIENT = '00001111-aaaa-2222-bbbb-3333cccc4444';
const ATTEST: Globals = { attestHuman: 'Yes, connect my mailbox' };
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const MS_TOKEN = (tenant: string) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
const MS_DEVICE = (tenant: string) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/devicecode`;

const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};
const form = (call: FetchCall): Record<string, string> => Object.fromEntries(new URLSearchParams(call.body));

interface Rig { env: TestEnv; f: ReturnType<typeof fakeFetch>; spawned: string[][]; opened: string[]; sleeps: number[]; reply(fn: (call: FetchCall) => FetchReply): void }

/** An environment whose fetch, browser opener, helper spawner and sleep are fakes; sleeping advances the fake clock. */
function rig(t: { after(fn: () => void): void }, opts: { canOpen?: boolean } = {}): Rig {
  let handler: (call: FetchCall) => FetchReply = () => ({ status: 404 });
  const f = fakeFetch((call) => handler(call));
  const spawned: string[][] = [];
  const opened: string[] = [];
  const sleeps: number[] = [];
  let env: TestEnv;
  env = makeEnv({
    overrides: {
      fetch: f, mail: realGateway,
      spawnDetached: (args) => { spawned.push(args); },
      openUrl: (url) => { opened.push(url); return opts.canOpen ?? true; },
      sleep: async (ms) => { sleeps.push(ms); env.clock.advance(ms); },
    },
  });
  t.after(() => env.dispose());
  return { env, f, spawned, opened, sleeps, reply: (fn) => { handler = fn; } };
}

const gmailTokens = (email = 'Me@Example.com', extra: Record<string, unknown> = {}): FetchReply => ({
  json: { access_token: 'ya29.first-access', refresh_token: '1//first-refresh', expires_in: 3599, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/gmail.send openid https://www.googleapis.com/auth/userinfo.email', id_token: idToken({ iss: 'https://accounts.google.com', sub: '42', email, email_verified: true }), ...extra },
});

const connectGmail = (r: Rig, args: Record<string, unknown> = {}): Promise<any> =>
  r.env.ok('account connect', { provider: 'gmail', client_id: GMAIL_CLIENT, client_secret: GMAIL_SECRET, ...args }, ATTEST);
const pendingGmail = (r: Rig): any => readSecret<any>(r.env.rt, 'pending-gmail');
function redirectUrl(pending: { redirect_uri: string; state: string }, params: Record<string, string> = { code: '4/auth-code-value' }): string {
  const u = new URL(pending.redirect_uri);
  u.searchParams.set('state', pending.state);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

/** Connects a Gmail account through the pasted-URL path and returns the finish data. */
async function connectGmailAccount(r: Rig, email = 'Me@Example.com'): Promise<any> {
  await connectGmail(r, { no_open: true });
  r.reply((call) => (call.url === GOOGLE_TOKEN ? gmailTokens(email) : { status: 404 }));
  return r.env.ok('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST);
}

test('gmail connect returns a consent URL with the pinned scopes, PKCE challenge, state, loopback redirect; writes the pending secret; spawns the helper once', async (t) => {
  const r = rig(t);
  const out = await connectGmail(r);
  assert.equal(out.status, 'pending');
  assert.equal(out.provider, 'gmail');
  assert.equal(out.browser_opened, true);
  assert.equal(out.expires_at, '2026-01-01T00:10:00.000Z');
  assert.equal(out.user_code, undefined);
  assert.match(out.next, /^acrm account finish gmail /);
  assert.match(out.next, /--as tester/);
  assert.match(out.next, /--attest-human/);

  const p = pendingGmail(r);
  assert.equal(p.status, 'pending');
  assert.equal(p.client_id, GMAIL_CLIENT);
  assert.equal(p.redirect_uri, `http://127.0.0.1:${p.port}`);
  assert.ok(Number.isInteger(p.port) && p.port > 0);
  assert.match(p.verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.match(p.state, /^[A-Za-z0-9_-]{16,}$/);

  const url = new URL(out.authorize_url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  const q = Object.fromEntries(url.searchParams);
  assert.deepEqual(q, {
    client_id: GMAIL_CLIENT, redirect_uri: `http://127.0.0.1:${p.port}`, response_type: 'code', scope: 'https://www.googleapis.com/auth/gmail.send openid email',
    code_challenge: createHash('sha256').update(p.verifier).digest('base64url'), code_challenge_method: 'S256', state: p.state, access_type: 'offline', prompt: 'consent',
  });
  assert.ok(!out.authorize_url.includes(p.verifier), 'the verifier never leaves the secret');
  assert.ok(!out.authorize_url.includes(GMAIL_SECRET));

  assert.equal(r.spawned.length, 1);
  assert.deepEqual(r.spawned[0], ['--disable-warning=ExperimentalWarning', join(r.env.rt.paths.appDir, 'src', 'email', 'connect-helper.ts'), r.env.rt.paths.home]);
  assert.deepEqual(r.opened, [out.authorize_url]);
  assert.equal(r.f.calls.length, 0, 'gmail connect makes no network call');

  // no_open: the browser is left alone; a fresh state replaces the old sign-in.
  const again = await connectGmail(r, { no_open: true });
  assert.equal(again.browser_opened, false);
  assert.equal(r.opened.length, 1);
  assert.notEqual(pendingGmail(r).state, p.state);
  assert.equal(r.spawned.length, 2);
});

test('account connect: where the client comes from, and what is refused', async (t) => {
  const r = rig(t);
  let e = failure(await r.env.run('account connect', { provider: 'gmail' }, ATTEST));
  assert.equal(e.code, 'validation');
  assert.match(e.hint, /docs\/email-gmail\.md/);
  e = failure(await r.env.run('account connect', { provider: 'outlook' }, ATTEST));
  assert.equal(e.code, 'validation');
  assert.match(e.hint, /docs\/email-outlook\.md/);
  assert.equal(failure(await r.env.run('account connect', { provider: 'gmail', client_id: GMAIL_CLIENT })).code, 'attestation_required');
  assert.equal(failure(await r.env.run('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, client_secret: 'x' }, ATTEST)).code, 'validation');
  assert.equal(failure(await r.env.run('account connect', { provider: 'gmail', client_id: GMAIL_CLIENT, tenant: 'common' }, ATTEST)).code, 'validation');
  assert.equal(failure(await r.env.run('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, tenant: 'evil/../x' }, ATTEST)).code, 'validation');

  // Google's downloaded client JSON, as an `installed` or a `web` object.
  const file = join(r.env.home, 'client_secret.json');
  for (const kind of ['installed', 'web']) {
    writeFileSync(file, JSON.stringify({ [kind]: { client_id: GMAIL_CLIENT, project_id: 'p', auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: GOOGLE_TOKEN, client_secret: GMAIL_SECRET, redirect_uris: ['http://localhost'] } }));
    await r.env.ok('account connect', { provider: 'gmail', credentials_file: file, no_open: true }, ATTEST);
    const p = pendingGmail(r);
    assert.equal(p.client_id, GMAIL_CLIENT, kind);
    assert.equal(p.client_secret, GMAIL_SECRET, kind);
  }
  assert.equal(failure(await r.env.run('account connect', { provider: 'gmail', credentials_file: file, client_id: GMAIL_CLIENT }, ATTEST)).code, 'validation');
  writeFileSync(file, '{"other": {}}');
  assert.equal(failure(await r.env.run('account connect', { provider: 'gmail', credentials_file: file }, ATTEST)).code, 'validation');
  assert.equal(failure(await r.env.run('account connect', { provider: 'gmail', credentials_file: join(r.env.home, 'missing.json') }, ATTEST)).code, 'validation');
});

test('gmail finish with a pasted redirect URL exchanges the code and records the account; wrong state is refused', async (t) => {
  const r = rig(t);
  await connectGmail(r, { no_open: true });
  const p = pendingGmail(r);
  r.reply((call) => (call.url === GOOGLE_TOKEN ? gmailTokens() : { status: 404 }));

  // Wrong state: refused before any request, and the sign-in stays pending.
  const wrong = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl({ ...p, state: 'not-the-state' }) }, ATTEST));
  assert.equal(wrong.code, 'validation');
  assert.match(wrong.message, /state/);
  assert.equal(r.f.calls.length, 0);
  assert.equal(pendingGmail(r).status, 'pending');

  const done = await r.env.ok('account finish', { provider: 'gmail', redirect_url: redirectUrl(p) }, ATTEST);
  assert.equal(done.status, 'connected');
  assert.equal(done.account.provider, 'gmail');
  assert.equal(done.account.address, 'me@example.com');
  assert.equal(done.account.status, 'connected');
  assert.equal(done.account.is_default, true);
  assert.equal(done.account.client_id, GMAIL_CLIENT);

  assert.equal(r.f.calls.length, 1);
  assert.equal(r.f.calls[0]!.method, 'POST');
  assert.ok(r.f.calls[0]!.signal instanceof AbortSignal);
  assert.deepEqual(form(r.f.calls[0]!), {
    code: '4/auth-code-value', client_id: GMAIL_CLIENT, client_secret: GMAIL_SECRET, code_verifier: p.verifier, grant_type: 'authorization_code', redirect_uri: p.redirect_uri,
  });
  const secret = readSecret<any>(r.env.rt, `account-${done.account.id}`);
  assert.equal(secret.provider, 'gmail');
  assert.equal(secret.access_token, 'ya29.first-access');
  assert.equal(secret.refresh_token, '1//first-refresh');
  assert.equal(secret.client_secret, GMAIL_SECRET);
  assert.equal(secret.expires_at, '2026-01-01T00:59:59.000Z');
  assert.equal(pendingGmail(r), null, 'the pending sign-in is gone');

  // Finishing twice: nothing is in progress any more.
  const twice = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(p) }, ATTEST));
  assert.equal(twice.code, 'not_found');
  assert.match(twice.hint, /account connect gmail/);
  assert.equal(r.f.calls.length, 1);
});

test('gmail finish: a denied sign-in, a used code and a missing client secret are provider errors that say what to do', async (t) => {
  const r = rig(t);
  await connectGmail(r, { no_open: true });
  let e = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r), { error: 'access_denied' }) }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /account connect gmail/);
  assert.equal(pendingGmail(r), null);

  await connectGmail(r, { no_open: true });
  r.reply(() => ({ status: 400, json: { error: 'invalid_grant', error_description: 'Bad Request' } }));
  e = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /account connect gmail/);

  await r.env.ok('account connect', { provider: 'gmail', client_id: GMAIL_CLIENT, no_open: true }, ATTEST);
  r.reply(() => ({ status: 401, json: { error: 'invalid_client', error_description: 'Unauthorized' } }));
  e = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /client_secret on stdin \(--json -/, 'the secret goes in on stdin, not on the command line');
  assert.match(e.hint, /--credentials-file/);

  // A network failure keeps the sign-in so the same URL can be tried again.
  await connectGmail(r, { no_open: true });
  r.reply(() => networkError('ENOTFOUND'));
  e = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /account finish gmail/);
  assert.equal(pendingGmail(r).status, 'pending');
  assert.equal((await r.env.ok('account list')).items.length, 0);
});

test('finish before the person approved returns pending with the next command', async (t) => {
  const r = rig(t);
  const started = await connectGmail(r, { no_open: true });
  // connect's own instructions give the same stdin path for the address
  assert.match(started.instructions, /\{"redirect_url": "<the address>"\}/);
  assert.match(started.instructions, /account finish gmail --json - .*< <private-folder>\/finish\.json/);
  assert.doesNotMatch(started.instructions, /--redirect-url/);
  const out = await r.env.ok('account finish', { provider: 'gmail', wait_seconds: 3 }, ATTEST);
  assert.equal(out.status, 'pending');
  assert.equal(out.provider, 'gmail');
  assert.match(out.next, /^acrm account finish gmail /);
  assert.match(out.instructions, /\{"redirect_url": "<the address>"\}/, 'the headless path is named, with the JSON shape');
  assert.match(out.instructions, /account finish gmail --json - .*< <private-folder>\/finish\.json/, 'the address goes in on stdin');
  assert.doesNotMatch(out.instructions, /--redirect-url/, 'never on the command line');
  assert.equal(r.sleeps.reduce((a, b) => a + b, 0), 3000, 'waited the asked time on the fake clock');
  assert.equal(r.f.calls.length, 0);

  // The helper marks the sign-in authorized; the next finish picks it up without a request of its own.
  writeSecret(r.env.rt, 'pending-gmail', { ...pendingGmail(r), status: 'authorized', address: 'me@example.com', tokens: { access_token: 'ya29.h', refresh_token: '1//h', expires_at: '2026-01-01T01:00:00.000Z' } });
  const done = await r.env.ok('account finish', { provider: 'gmail' }, ATTEST);
  assert.equal(done.status, 'connected');
  assert.equal(done.account.address, 'me@example.com');
  assert.equal(r.f.calls.length, 0);

  // Past the sign-in's ten minutes, waiting is pointless: provider_error, connect again.
  await connectGmail(r, { no_open: true });
  r.env.clock.advance(11 * 60_000);
  const expired = failure(await r.env.run('account finish', { provider: 'gmail' }, ATTEST));
  assert.equal(expired.code, 'provider_error');
  assert.match(expired.hint, /account connect gmail/);
  assert.equal(pendingGmail(r), null);

  const tooLong = failure(await r.env.run('account finish', { provider: 'gmail', wait_seconds: 241 }, ATTEST));
  assert.equal(tooLong.code, 'validation');
});

const deviceCode = { device_code: 'DAQABAAEAAAD-device-code-value', user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5, message: 'To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD-EFGH to authenticate.' };
const outlookTokens: FetchReply = { json: { token_type: 'Bearer', scope: 'Mail.Send User.Read', expires_in: 3600, access_token: 'EwB-outlook-access', refresh_token: 'M.C5-outlook-refresh' } };
const pendingError = (error: string): FetchReply => ({ status: 400, json: { error, error_description: `AADSTS: ${error}` } });

test('outlook connect returns user_code and verification URL; finish polls through authorization_pending then connects; slow_down lengthens the interval; expired_token is provider_error', async (t) => {
  const r = rig(t);
  const polls = [pendingError('authorization_pending'), pendingError('slow_down'), pendingError('authorization_pending'), outlookTokens];
  r.reply((call) => {
    if (call.url === MS_DEVICE('common')) return { json: deviceCode };
    if (call.url === MS_TOKEN('common')) return polls.shift()!;
    if (call.url === 'https://graph.microsoft.com/v1.0/me') return { json: { id: 'u1', displayName: 'Me', mail: null, userPrincipalName: 'Me@Outlook.com' } };
    return { status: 404 };
  });
  const out = await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT }, ATTEST);
  assert.equal(out.status, 'pending');
  assert.equal(out.provider, 'outlook');
  assert.equal(out.user_code, 'ABCD-EFGH');
  assert.equal(out.authorize_url, 'https://microsoft.com/devicelogin');
  assert.equal(out.expires_at, '2026-01-01T00:15:00.000Z');
  assert.match(out.next, /^acrm account finish outlook /);
  assert.ok(!JSON.stringify(out).includes(deviceCode.device_code));
  assert.equal(r.spawned.length, 0, 'outlook needs no helper');
  assert.deepEqual(form(r.f.calls[0]!), { client_id: OUTLOOK_CLIENT, scope: 'offline_access Mail.Send User.Read' });
  assert.ok(r.f.calls[0]!.signal instanceof AbortSignal);

  const done = await r.env.ok('account finish', { provider: 'outlook' }, ATTEST);
  assert.equal(done.status, 'connected');
  assert.equal(done.account.address, 'me@outlook.com');
  assert.equal(done.account.tenant, 'common');
  assert.deepEqual(r.sleeps, [5000, 10000, 10000], 'interval, then interval + 5 s after slow_down');
  const tokenCalls = r.f.calls.filter((c) => c.url === MS_TOKEN('common'));
  assert.equal(tokenCalls.length, 4);
  assert.deepEqual(form(tokenCalls[0]!), { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: OUTLOOK_CLIENT, device_code: deviceCode.device_code });
  const me = r.f.calls.at(-1)!;
  assert.equal(me.url, 'https://graph.microsoft.com/v1.0/me');
  assert.equal(me.headers.authorization, 'Bearer EwB-outlook-access');
  const secret = readSecret<any>(r.env.rt, `account-${done.account.id}`);
  assert.deepEqual({ ...secret, expires_at: undefined }, { provider: 'outlook', client_id: OUTLOOK_CLIENT, tenant: 'common', access_token: 'EwB-outlook-access', refresh_token: 'M.C5-outlook-refresh', expires_at: undefined });
  assert.equal(readSecret(r.env.rt, 'pending-outlook'), null);

  // expired_token and authorization_declined end the sign-in.
  for (const error of ['expired_token', 'authorization_declined', 'bad_verification_code']) {
    r.reply((call) => (call.url === MS_DEVICE('consumers') ? { json: deviceCode } : call.url === MS_TOKEN('consumers') ? pendingError(error) : { status: 404 }));
    await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, tenant: 'consumers', no_open: true }, ATTEST);
    const e = failure(await r.env.run('account finish', { provider: 'outlook' }, ATTEST));
    assert.equal(e.code, 'provider_error', error);
    assert.match(e.hint, /account connect outlook/, error);
    assert.equal(readSecret(r.env.rt, 'pending-outlook'), null, error);
  }
});

test('outlook: a refused device-code request is provider_error naming public client flows; finish with a redirect URL is refused', async (t) => {
  const r = rig(t);
  r.reply(() => ({ status: 400, json: { error: 'invalid_client', error_description: "AADSTS7000218: The request body must contain the following parameter: 'client_assertion' or 'client_secret'." } }));
  const e = failure(await r.env.run('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /public client flows/);
  assert.equal(readSecret(r.env.rt, 'pending-outlook'), null);
  r.reply(() => networkError('ENOTFOUND'));
  assert.equal(failure(await r.env.run('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT }, ATTEST)).code, 'provider_error');
  assert.equal(failure(await r.env.run('account finish', { provider: 'outlook', redirect_url: 'http://127.0.0.1:1/?code=x' }, ATTEST)).code, 'validation');
});

test('outlook finish: pending while the person has not approved; a failed /me keeps the tokens for the next finish', async (t) => {
  const r = rig(t);
  let me: FetchReply = { status: 503, text: 'busy' };
  let token: FetchReply = pendingError('authorization_pending');
  r.reply((call) => (call.url === MS_DEVICE('common') ? { json: deviceCode } : call.url === MS_TOKEN('common') ? token : call.url.endsWith('/me') ? me : { status: 404 }));
  await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, ATTEST);
  const pending = await r.env.ok('account finish', { provider: 'outlook', wait_seconds: 0 }, ATTEST);
  assert.equal(pending.status, 'pending');
  assert.match(pending.next, /^acrm account finish outlook /);
  assert.deepEqual(r.sleeps, []);

  token = outlookTokens;
  const e = failure(await r.env.run('account finish', { provider: 'outlook' }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /account finish outlook/);
  assert.equal(readSecret<any>(r.env.rt, 'pending-outlook').status, 'authorized');

  me = { json: { mail: 'Me@Contoso.com', userPrincipalName: 'me_contoso#EXT#@x.onmicrosoft.com' } };
  const tokenCalls = r.f.calls.filter((c) => c.url === MS_TOKEN('common')).length;
  const done = await r.env.ok('account finish', { provider: 'outlook' }, ATTEST);
  assert.equal(done.account.address, 'me@contoso.com', 'mail wins over userPrincipalName');
  assert.equal(r.f.calls.filter((c) => c.url === MS_TOKEN('common')).length, tokenCalls, 'the device code is not polled again');
});

test('first account becomes default; disconnect removes the secret file and marks the row', async (t) => {
  const r = rig(t);
  const first = (await connectGmailAccount(r, 'one@example.com')).account;
  // The list is ordered by creation time, then id: a second later keeps the order from depending on which random id sorts first.
  r.env.clock.advance(1000);
  const second = (await connectGmailAccount(r, 'two@example.com')).account;
  assert.equal(first.is_default, true);
  assert.equal(second.is_default, false);
  const listed = await r.env.ok('account list');
  assert.deepEqual(listed.items.map((a: any) => [a.address, a.is_default, a.status]), [['one@example.com', true, 'connected'], ['two@example.com', false, 'connected']]);
  assert.ok(!JSON.stringify(listed).includes('first-access'));

  const draft = await r.env.ok('email draft', { to: ['ada@example.com'], subject: 'Hi', body_text: 'Hello' });
  assert.equal(draft.account_id, first.id);
  const secretFile = join(r.env.rt.paths.secretsDir, `account-${first.id}.json`);
  assert.equal(existsSync(secretFile), true);
  assert.equal(failure(await r.env.run('account disconnect', { id: first.id })).code, 'attestation_required');
  const gone = await r.env.ok('account disconnect', { id: first.id }, ATTEST);
  assert.equal(gone.status, 'disconnected');
  assert.equal(gone.is_default, false);
  assert.equal(existsSync(secretFile), false);
  assert.equal(existsSync(join(r.env.rt.paths.secretsDir, `account-${second.id}.json`)), true, 'the other account is untouched');

  // The draft stays, and sending it is not_connected.
  assert.equal((await r.env.ok('email get', { id: draft.id })).account_id, first.id);
  await r.env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  assert.equal(failure(await r.env.run('email send', { id: draft.id }, { reason: 'test' })).code, 'not_connected');
  assert.equal(failure(await r.env.run('account disconnect', { id: 'acct_missing' }, ATTEST)).code, 'not_found');
});

test('reconnecting the same mailbox reuses its row: status connected again, a new token secret, the address unchanged', async (t) => {
  const r = rig(t);
  const first = (await connectGmailAccount(r, 'Me@Example.com')).account;
  await r.env.ok('account disconnect', { id: first.id }, ATTEST);
  await connectGmail(r, { no_open: true });
  r.reply(() => gmailTokens('ME@example.com', { access_token: 'ya29.second-access', refresh_token: '1//second-refresh' }));
  const again = (await r.env.ok('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST)).account;
  assert.equal(again.id, first.id);
  assert.equal(again.address, 'me@example.com');
  assert.equal(again.status, 'connected');
  assert.equal(again.is_default, true, 'with no other default it becomes the default again');
  assert.equal(readSecret<any>(r.env.rt, `account-${first.id}`).access_token, 'ya29.second-access');
  assert.equal((await r.env.ok('account list')).items.length, 1);
});

test('secret files are 0600 and the directory 0700', async (t) => {
  const r = rig(t);
  await connectGmail(r, { no_open: true });
  const dir = r.env.rt.paths.secretsDir;
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'pending-gmail.json')).mode & 0o777, 0o600);
  r.reply(() => gmailTokens());
  const done = await r.env.ok('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST);
  for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, name);
  assert.deepEqual(readdirSync(dir), [`account-${done.account.id}.json`]);
});

test('help account connect explains the two calls: what to show the person and the next command', async (t) => {
  const r = rig(t);
  const help = await r.env.ok('help', { command: 'account', verb: 'connect' });
  assert.match(help.summary, /account finish/);
  assert.match(help.summary, /next/);
  assert.match(help.summary, /user_code/);
  assert.match(help.summary, /opened in their browser when browser_opened is true/);
  assert.doesNotMatch(help.summary, /for Gmail it is opened/);
  assert.match(help.args.properties.client_secret.description, /--credentials-file/);
  assert.match(help.args.properties.client_secret.description, /--json -/);
  assert.ok(!help.examples.some((e: string) => e.includes('--client-secret')), 'no example puts the secret on the command line');
  assert.equal(help.sensitive, true);
  for (const [name, schema] of Object.entries(help.args.properties)) assert.ok((schema as any).description, name);
  assert.ok(help.examples.length >= 2);
  const finish = await r.env.ok('help', { command: 'account', verb: 'finish' });
  assert.match(finish.summary, /redirect/);
});

test('I14: after connect, send, export of all tables and a full audit log dump, no access token, refresh token, client secret, device code or PKCE verifier appears in the database file bytes, any stdout, or any audit row', async (t) => {
  const r = rig(t);
  const AUTH_CODE = '4/0AVG7fiQ-authorization-code';
  const ID_TOKEN = (gmailTokens() as { json: { id_token: string } }).json.id_token;
  // Never anywhere: not in the database, not on stdout or stderr, not in an audit row.
  const secrets = new Set<string>([GMAIL_SECRET, AUTH_CODE, ID_TOKEN, deviceCode.device_code, 'ya29.first-access', '1//first-refresh', 'ya29.refreshed-access', 'EwB-outlook-access', 'M.C5-outlook-refresh', 'M.C5-rotated-refresh', 'EwB-refreshed-access', 'ya29.helper-access', '1//helper-refresh']);
  // Shown to the person on stdout by design (the authorize URL carries the state), but never stored.
  const notStored = new Set<string>([deviceCode.user_code]);
  let msTokenReply: FetchReply = outlookTokens;
  r.reply((call) => {
    if (call.url === GOOGLE_TOKEN) {
      return form(call).grant_type === 'refresh_token' ? { json: { access_token: 'ya29.refreshed-access', expires_in: 3599 } } : gmailTokens();
    }
    if (call.url === MS_DEVICE('common')) return { json: deviceCode };
    if (call.url === MS_TOKEN('common')) return msTokenReply;
    if (call.url.endsWith('/me')) return { json: { mail: 'me@outlook.com' } };
    if (call.url.endsWith('/messages/send')) return { json: { id: 'gm_1', threadId: 'gt_1' } };
    if (call.url.endsWith('/sendMail')) return { status: 202 };
    return { status: 404 };
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cli = async (argv: string[]): Promise<any> => {
    const res = await r.env.cli([...argv, '--as', 'tester']);
    stdout.push(res.stdout);
    stderr.push(res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.ok, `${argv.join(' ')}: ${res.stdout}`);
    return parsed.data;
  };
  const attest = ['--attest-human', 'yes, connect it'];

  const started = await cli(['account', 'connect', 'gmail', '--client-id', GMAIL_CLIENT, '--client-secret', GMAIL_SECRET, '--no-open', ...attest]);
  const p = pendingGmail(r);
  secrets.add(p.verifier);
  notStored.add(p.state).add(started.authorize_url);
  const gmail = (await cli(['account', 'finish', 'gmail', '--redirect-url', redirectUrl(p, { code: AUTH_CODE }), ...attest])).account;

  // The helper path: the tokens arrive through pending-gmail, and finish picks them up.
  const startedAgain = await cli(['account', 'connect', 'gmail', '--client-id', GMAIL_CLIENT, '--client-secret', GMAIL_SECRET, '--no-open', ...attest]);
  const p2 = pendingGmail(r);
  secrets.add(p2.verifier);
  notStored.add(p2.state).add(startedAgain.authorize_url);
  writeSecret(r.env.rt, 'pending-gmail', { ...p2, status: 'authorized', address: 'helper@example.com', tokens: { access_token: 'ya29.helper-access', refresh_token: '1//helper-refresh', expires_at: '2026-01-01T01:00:00.000Z' } });
  const viaHelper = (await cli(['account', 'finish', 'gmail', ...attest])).account;
  assert.equal(viaHelper.address, 'helper@example.com');
  await cli(['account', 'connect', 'outlook', '--client-id', OUTLOOK_CLIENT, '--no-open', ...attest]);
  const outlook = (await cli(['account', 'finish', 'outlook', ...attest])).account;
  await cli(['account', 'list']);

  // A send from each account, with tokens that need a refresh first.
  await cli(['policy', 'set', 'email.send_mode', 'auto', '--reason', 'test', ...attest]);
  r.env.clock.advance(2 * 3600_000);
  msTokenReply = { json: { access_token: 'EwB-refreshed-access', refresh_token: 'M.C5-rotated-refresh', expires_in: 3600 } };
  for (const account of [gmail, outlook]) {
    const d = await cli(['email', 'draft', '--to', 'ada@example.com', '--subject', 'Hi', '--body-text', 'Hello', '--account-id', account.id]);
    assert.equal((await cli(['email', 'send', d.id, '--reason', 'asked'])).status, 'sent');
  }
  assert.equal(readSecret<any>(r.env.rt, `account-${outlook.id}`).refresh_token, 'M.C5-rotated-refresh');
  await cli(['account', 'disconnect', outlook.id, ...attest]);

  // The full audit log, and every op in full.
  const log = await cli(['audit', 'log', '--limit', '500']);
  for (const item of log.items) await cli(['audit', 'show', item.op ?? item.id]);
  const connectOps = log.items.filter((i: any) => i.command === 'account connect' || i.command === 'account finish');
  assert.ok(connectOps.length >= 4);

  // Every table through a raw connection.
  const raw = rawConnection(r.env.rt);
  let dump = '';
  try {
    for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
      dump += JSON.stringify(raw.prepare(`SELECT * FROM "${name}"`).all());
    }
  } finally { raw.close(); }

  // The stored args redact the secret args; the result summaries hold no URL, state, code or token.
  const db = r.env.openRaw();
  try {
    const ops = db.raw.prepare("SELECT command, args, result_summary FROM audit_op WHERE command LIKE 'account %'").all() as { command: string; args: string; result_summary: string | null }[];
    const connectGmailOp = ops.find((o) => o.command === 'account connect' && JSON.parse(o.args).provider === 'gmail' && o.result_summary !== null && JSON.parse(o.result_summary)?.status === 'pending')!;
    assert.equal(JSON.parse(connectGmailOp.args).client_secret, '[redacted]');
    assert.deepEqual(JSON.parse(connectGmailOp.result_summary!), { status: 'pending', provider: 'gmail' });
    const finishGmailOp = ops.find((o) => o.command === 'account finish' && JSON.parse(o.args).redirect_url !== undefined && o.result_summary !== null && JSON.parse(o.result_summary)?.status === 'connected')!;
    assert.equal(JSON.parse(finishGmailOp.args).redirect_url, '[redacted]');
    assert.deepEqual(JSON.parse(finishGmailOp.result_summary!), { status: 'connected', provider: 'gmail', account_id: gmail.id, address: 'me@example.com' });
    for (const o of ops) assert.ok(!/https?:|state|verifier/.test(o.result_summary ?? ''), o.result_summary ?? '');
    const summaries = (db.raw.prepare('SELECT result_summary FROM audit_op').all() as { result_summary: string | null }[]).map((o) => o.result_summary ?? '').join('\n');
    for (const value of [...secrets, ...notStored]) assert.ok(!summaries.includes(value), `a result summary contains ${value}`);
  } finally { db.close(); }

  const files = [r.env.rt.paths.dbPath, `${r.env.rt.paths.dbPath}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f).toString('latin1'));
  assert.ok(files.length >= 1);
  const out = stdout.join('\n');
  const err = stderr.join('\n');
  for (const secret of secrets) assert.ok(!out.includes(secret), `stdout contains ${secret}`);
  for (const value of [...secrets, ...notStored]) {
    assert.ok(!dump.includes(value), `table dump contains ${value}`);
    for (const bytes of files) assert.ok(!bytes.includes(value), `database file contains ${value}`);
    assert.ok(!err.includes(value), `stderr contains ${value}`);
  }
});

test('gmail: a sign-in that did not grant gmail.send records nothing and says to tick the send permission', async (t) => {
  const r = rig(t);
  await connectGmail(r, { no_open: true });
  r.reply(() => gmailTokens('me@example.com', { scope: 'openid https://www.googleapis.com/auth/userinfo.email' }));
  const e = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.message, /did not allow sending/);
  assert.match(e.hint, /account connect gmail/);
  assert.match(e.hint, /Send email on your behalf/);
  assert.equal((await r.env.ok('account list')).items.length, 0);
  assert.equal(pendingGmail(r), null, 'the code was used, so the sign-in is over');
  assert.deepEqual(readdirSync(r.env.rt.paths.secretsDir), [], 'no token file');

  // An existing account is not changed either.
  const first = (await connectGmailAccount(r, 'me@example.com')).account;
  await r.env.ok('account disconnect', { id: first.id }, ATTEST);
  await connectGmail(r, { no_open: true });
  r.reply(() => gmailTokens('me@example.com', { scope: 'openid email', access_token: 'ya29.partial' }));
  assert.equal(failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST)).code, 'provider_error');
  const after = (await r.env.ok('account list')).items[0];
  assert.equal(after.status, 'disconnected');
  assert.equal(readSecret(r.env.rt, `account-${first.id}`), null);
});

test('gmail: Google\'s "client_secret is missing" (invalid_request) gets the client-secret hint', async (t) => {
  const r = rig(t);
  await r.env.ok('account connect', { provider: 'gmail', client_id: GMAIL_CLIENT, no_open: true }, ATTEST);
  r.reply(() => ({ status: 400, json: { error: 'invalid_request', error_description: 'client_secret is missing.' } }));
  const e = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /--credentials-file/);
  assert.match(e.hint, /client_secret on stdin \(--json -/, 'the secret goes in on stdin, not on the command line');
});

test('account connect and finish refuse --idempotency-key with usage, before anything is stored', async (t) => {
  const r = rig(t);
  for (const [command, args] of [['account connect', { provider: 'gmail', client_id: GMAIL_CLIENT, no_open: true }], ['account finish', { provider: 'gmail' }]] as const) {
    const e = failure(await r.env.run(command, args, { ...ATTEST, idempotencyKey: 'k1' }));
    assert.equal(e.code, 'usage', command);
    assert.match(e.hint, /cannot be replayed/, command);
  }
  assert.equal(pendingGmail(r), null);
  assert.equal(r.spawned.length, 0);
  const db = r.env.openRaw();
  try { assert.equal((db.raw.prepare('SELECT COUNT(*) AS n FROM idempotency').get() as { n: number }).n, 0); } finally { db.close(); }
});

test('a pending finish repeats what the person needs: the authorize URL, and for Outlook the code', async (t) => {
  const r = rig(t);
  const started = await connectGmail(r, { no_open: true });
  const gmail = await r.env.ok('account finish', { provider: 'gmail', wait_seconds: 0 }, ATTEST);
  assert.equal(gmail.status, 'pending');
  assert.equal(gmail.authorize_url, started.authorize_url);

  r.reply((call) => (call.url === MS_DEVICE('common') ? { json: deviceCode } : pendingError('authorization_pending')));
  await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, ATTEST);
  const outlook = await r.env.ok('account finish', { provider: 'outlook', wait_seconds: 0 }, ATTEST);
  assert.equal(outlook.status, 'pending');
  assert.equal(outlook.authorize_url, deviceCode.verification_uri);
  assert.equal(outlook.user_code, deviceCode.user_code);
  assert.equal(readSecret<any>(r.env.rt, 'pending-outlook').user_code, deviceCode.user_code);
});

test('outlook: the poll interval holds across finish calls', async (t) => {
  const r = rig(t);
  r.reply((call) => (call.url === MS_DEVICE('common') ? { json: deviceCode } : pendingError('authorization_pending')));
  await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, ATTEST);
  const polls = (): number => r.f.calls.filter((c) => c.url === MS_TOKEN('common')).length;
  await r.env.ok('account finish', { provider: 'outlook', wait_seconds: 0 }, ATTEST);
  assert.equal(polls(), 1);
  // Called again at once: the 5 s interval has not passed, so no poll.
  assert.equal((await r.env.ok('account finish', { provider: 'outlook', wait_seconds: 0 }, ATTEST)).status, 'pending');
  assert.equal(polls(), 1);
  assert.deepEqual(r.sleeps, []);
  // Two seconds later with time to wait: it waits out the remaining 3 s, then polls.
  r.env.clock.advance(2000);
  assert.equal((await r.env.ok('account finish', { provider: 'outlook', wait_seconds: 4 }, ATTEST)).status, 'pending');
  assert.deepEqual(r.sleeps, [3000]);
  assert.equal(polls(), 2);
});

test('outlook: a last poll stored in the future (the clock moved back) waits at most one interval', async (t) => {
  const r = rig(t);
  r.reply((call) => (call.url === MS_DEVICE('common') ? { json: deviceCode } : pendingError('authorization_pending')));
  await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, ATTEST);
  writeSecret(r.env.rt, 'pending-outlook', { ...readSecret<any>(r.env.rt, 'pending-outlook'), last_poll_at: '2026-01-01T05:00:00.000Z' });
  await r.env.ok('account finish', { provider: 'outlook', wait_seconds: 6 }, ATTEST);
  assert.deepEqual(r.sleeps, [5000]);
  assert.equal(r.f.calls.filter((c) => c.url === MS_TOKEN('common')).length, 1);
});

test('outlook: a new connect during a poll is not overwritten by the old sign-in', async (t) => {
  const r = rig(t);
  const newer = { ...deviceCode, device_code: 'DAQ-newer-device-code', user_code: 'WXYZ-1234' };
  let replaced = false;
  r.reply((call) => {
    if (call.url === MS_DEVICE('common')) return { json: deviceCode };
    if (!replaced && form(call).device_code === deviceCode.device_code) {
      // Another process runs `account connect outlook` while this poll is on the wire.
      replaced = true;
      writeSecret(r.env.rt, 'pending-outlook', { ...readSecret<any>(r.env.rt, 'pending-outlook'), device_code: newer.device_code, user_code: newer.user_code, last_poll_at: undefined });
    }
    return pendingError('authorization_pending');
  });
  await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, ATTEST);
  const out = await r.env.ok('account finish', { provider: 'outlook', wait_seconds: 0 }, ATTEST);
  assert.equal(out.status, 'pending');
  const kept = readSecret<any>(r.env.rt, 'pending-outlook');
  assert.equal(kept.device_code, newer.device_code);
  assert.equal(kept.user_code, newer.user_code);
});

test('gmail: a pasted URL that loses the race to the helper still finishes from the sign-in the helper completed', async (t) => {
  const r = rig(t);
  await connectGmail(r, { no_open: true });
  const url = redirectUrl(pendingGmail(r));
  // While the paste's exchange is on its way, the helper exchanges the same code first and marks the sign-in authorized; Google then refuses the reused code.
  r.reply((call) => {
    if (call.url !== GOOGLE_TOKEN) return { status: 404 };
    writeSecret(r.env.rt, 'pending-gmail', { ...pendingGmail(r), status: 'authorized', address: 'me@example.com', tokens: { access_token: 'ya29.helper', refresh_token: '1//helper', expires_at: '2026-01-01T01:00:00.000Z' } });
    return { status: 400, json: { error: 'invalid_grant', error_description: 'Bad Request' } };
  });
  const done = await r.env.ok('account finish', { provider: 'gmail', redirect_url: url }, ATTEST);
  assert.equal(done.status, 'connected');
  assert.equal(done.account.address, 'me@example.com');
  assert.equal(readSecret<any>(r.env.rt, `account-${done.account.id}`).refresh_token, '1//helper', 'the helper\'s tokens are kept');
  assert.equal(pendingGmail(r), null);

  // Without a helper that won, the refused exchange still ends the sign-in.
  await connectGmail(r, { no_open: true });
  r.reply(() => ({ status: 400, json: { error: 'invalid_grant', error_description: 'Bad Request' } }));
  assert.equal(failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r)) }, ATTEST)).code, 'provider_error');
  assert.equal(pendingGmail(r), null);
});

test('outlook: a token answer whose scope lacks Mail.Send records nothing and says to accept the send permission; Mail.Send in any case or as a URL is enough, and no scope field is accepted', async (t) => {
  const answer = (scope: string | undefined): FetchReply => ({ json: { token_type: 'Bearer', ...(scope === undefined ? {} : { scope }), expires_in: 3600, access_token: 'EwB-a', refresh_token: 'M.C5-r' } });
  const attempt = async (scope: string | undefined): Promise<Envelope> => {
    const r = rig(t);
    r.reply((call) => (call.url === MS_DEVICE('common') ? { json: deviceCode } : call.url === MS_TOKEN('common') ? answer(scope) : call.url.endsWith('/me') ? { json: { mail: 'me@outlook.com' } } : { status: 404 }));
    await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, ATTEST);
    const finished = await r.env.run('account finish', { provider: 'outlook' }, ATTEST);
    if (!finished.ok) {
      assert.equal((await r.env.ok('account list')).items.length, 0);
      assert.equal(readSecret(r.env.rt, 'pending-outlook'), null, 'the sign-in is over');
    }
    return finished;
  };
  for (const scope of ['User.Read offline_access', 'openid profile User.Read Mail.Read', 'https://graph.microsoft.com/Mail.ReadWrite']) {
    const e = failure(await attempt(scope));
    assert.equal(e.code, 'provider_error', scope);
    assert.match(e.message, /did not allow sending/, scope);
    assert.match(e.hint, /account connect outlook/, scope);
    assert.match(e.hint, /send/i, scope);
    assert.deepEqual(e.details, { status: 'send_not_granted' }, scope);
  }
  for (const scope of ['Mail.Send User.Read', 'mail.send', 'https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read', undefined]) {
    const done = await attempt(scope);
    assert.ok(done.ok, `${String(scope)}: ${JSON.stringify(done)}`);
  }
});

test('a refused sign-in carries details.status: expired or denied for Gmail, Microsoft\'s own error for Outlook', async (t) => {
  const r = rig(t);
  await connectGmail(r, { no_open: true });
  const denied = failure(await r.env.run('account finish', { provider: 'gmail', redirect_url: redirectUrl(pendingGmail(r), { error: 'access_denied' }) }, ATTEST));
  assert.deepEqual(denied.details, { status: 'denied' });
  await connectGmail(r, { no_open: true });
  r.env.clock.advance(11 * 60_000);
  assert.deepEqual(failure(await r.env.run('account finish', { provider: 'gmail' }, ATTEST)).details, { status: 'expired' });
  for (const error of ['expired_token', 'authorization_declined', 'bad_verification_code']) {
    r.reply((call) => (call.url === MS_DEVICE('common') ? { json: deviceCode } : call.url === MS_TOKEN('common') ? pendingError(error) : { status: 404 }));
    await r.env.ok('account connect', { provider: 'outlook', client_id: OUTLOOK_CLIENT, no_open: true }, ATTEST);
    assert.deepEqual(failure(await r.env.run('account finish', { provider: 'outlook' }, ATTEST)).details, { status: error }, error);
  }
});
