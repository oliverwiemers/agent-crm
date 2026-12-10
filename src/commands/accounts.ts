import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { AcrmError } from '../core/errors.ts';
import type { ErrorCode } from '../core/errors.ts';
import type { CommandDef, HandlerCtx, StageOutcome } from '../core/registry.ts';
import type { Runtime } from '../core/types.ts';
import { addressForm } from '../core/validate.ts';
import type { Schema } from '../core/validate.ts';
import { consentUrl, exchangeGmailCode } from '../email/gmail.ts';
import type { PendingGmail } from '../email/gmail.ts';
import { addressProblem } from '../email/mime.ts';
import { accountSecretName, BUILTIN_CLIENTS, endpoints, randomToken } from '../email/oauth.ts';
import type { TokenSecret } from '../email/oauth.ts';
import { outlookAddress, pollDeviceCode, requestDeviceCode } from '../email/outlook.ts';
import type { PendingOutlook } from '../email/outlook.ts';
import { deleteSecret, readSecret, writeSecret } from '../email/secrets.ts';
import { insertRow, present, requireRow, updateRow } from './entities.ts';
import { line } from '../core/hint.ts';

type Row = Record<string, unknown>;
type Provider = 'gmail' | 'outlook';

const SIGN_IN_MS = 10 * 60_000;
const POLL_MS = 1000;
const DEFAULT_WAIT_S = 50;
const MAX_WAIT_S = 240;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,300}$/;

const refusal = (message: string, hint: string): AcrmError => new AcrmError('validation', message, hint);
const pendingName = (provider: Provider): string => `pending-${provider}`;
const guide = (rt: Runtime, provider: Provider): string => join(rt.paths.appDir, 'docs', provider === 'gmail' ? 'email-gmail.md' : 'email-outlook.md');
const asFlag = (name: string): string => (/^[A-Za-z0-9._-]+$/.test(name) ? name : JSON.stringify(name));
const finishCommand = (provider: Provider, agent: string): string => line('account finish', `${provider} --as ${asFlag(agent)}`);
const connectHint = (provider: Provider): string => `start again with \`${line('account connect', `${provider} ...`)}\` (the same client arguments as before) and have the person sign in once more`;
/**
 * How an agent hands over the address a Gmail sign-in ended on. It holds a single-use code, so it goes in on stdin, never on the command line
 * (where the process list and the transcript would show it).
 */
const REDIRECT_BY_STDIN = 'ask them to copy that page\'s full address. Write {"redirect_url": "<the address>"} into a file finish.json in a private folder (make it with `mktemp -d`, then `chmod 600` the file), '
  + `run \`${line('account finish', 'gmail --json -')} < finish.json\` with your --as, then delete the file and the folder. Stdin keeps the single-use code out of the process list and the transcript.`;
const accountView = (row: Row): Row => present('email_accounts', row);

// ---- connect ----

interface ConnectPlan { provider: Provider; client_id: string; client_secret?: string; tenant: string | null; no_open: boolean }

/** Google's downloaded client JSON: an `installed` (Desktop app) or `web` object with client_id and client_secret. Nothing from the file is echoed back. */
function readCredentialsFile(path: string): { clientId: string; secret?: string } {
  const where = 'give the path of the JSON file downloaded from the Clients page of the Google Auth platform (a Desktop app client)';
  let json: any;
  try {
    json = JSON.parse(readFileSync(resolve(path), 'utf8'));
  } catch {
    throw refusal(`credentials_file "${path.slice(0, 200)}" cannot be read as JSON`, where);
  }
  const client = json?.installed ?? json?.web;
  if (typeof client?.client_id !== 'string' || !CLIENT_ID.test(client.client_id)) {
    throw refusal('credentials_file holds no "installed" or "web" client with a client_id', where);
  }
  return { clientId: client.client_id, secret: typeof client.client_secret === 'string' && client.client_secret !== '' ? client.client_secret : undefined };
}

function connectBegin(ctx: HandlerCtx, args: { provider: Provider; client_id?: string; client_secret?: string; credentials_file?: string; tenant?: string; no_open?: boolean }): ConnectPlan {
  const { provider } = args;
  endpoints(ctx.rt); // a refused test-endpoint file stops the sign-in before any request
  if (provider === 'outlook') {
    if (args.client_secret !== undefined) throw refusal('Outlook sign-in uses no client secret', `leave out --client-secret; the app registration must allow public client flows (${guide(ctx.rt, 'outlook')})`);
    if (args.credentials_file !== undefined) throw refusal('credentials_file is for Gmail only', 'for Outlook pass --client-id with the Application (client) ID');
  } else if (args.tenant !== undefined) {
    throw refusal('tenant is for Outlook only', 'leave out --tenant for Gmail');
  }
  let clientId = args.client_id;
  let secret = args.client_secret;
  if (args.credentials_file !== undefined) {
    if (clientId !== undefined || secret !== undefined) throw refusal('give either credentials_file or client_id (and client_secret), not both', 'pass only --credentials-file <downloaded json>');
    ({ clientId, secret } = readCredentialsFile(args.credentials_file));
  }
  if (clientId === undefined) {
    if (secret !== undefined) throw refusal('client_secret needs client_id', 'pass --client-id as well, or use --credentials-file');
    const builtin = BUILTIN_CLIENTS[provider];
    if (builtin === null) {
      const how = provider === 'gmail'
        ? 'then pass --credentials-file <the downloaded client JSON>, or --client-id and --client-secret'
        : 'then pass --client-id <Application (client) ID>';
      throw refusal(`no OAuth client was given for ${provider}`, `the person needs their own OAuth app: walk them through ${guide(ctx.rt, provider)}, ${how}`);
    }
    clientId = builtin.client_id;
    secret = 'client_secret' in builtin ? builtin.client_secret : undefined;
  }
  return { provider, client_id: clientId, client_secret: secret, tenant: provider === 'outlook' ? args.tenant ?? 'common' : null, no_open: args.no_open === true };
}

/** A free port on 127.0.0.1 for the loopback redirect. */
function freeLoopbackPort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.unref();
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}

type ConnectEffect =
  | { ok: true; authorize_url: string; user_code?: string; expires_at: string; browser_opened: boolean }
  | { ok: false; message: string; hint: string };

async function connectGmail(rt: Runtime, plan: ConnectPlan): Promise<ConnectEffect> {
  const port = await freeLoopbackPort();
  const e = endpoints(rt);
  const pending: PendingGmail = {
    provider: 'gmail', status: 'pending', client_id: plan.client_id, ...(plan.client_secret ? { client_secret: plan.client_secret } : {}),
    redirect_uri: `http://127.0.0.1:${port}`, port, state: randomToken(24), verifier: randomToken(32), token_url: e.googleToken,
    expires_at: new Date(Date.parse(rt.deps.clock.now()) + SIGN_IN_MS).toISOString(),
  };
  writeSecret(rt, pendingName('gmail'), pending);
  rt.deps.spawnDetached(['--disable-warning=ExperimentalWarning', join(rt.paths.appDir, 'src', 'email', 'connect-helper.ts'), rt.paths.home]);
  const url = consentUrl(e.googleAuth, pending);
  return { ok: true, authorize_url: url, expires_at: pending.expires_at, browser_opened: plan.no_open ? false : rt.deps.openUrl(url) };
}

async function connectOutlook(rt: Runtime, plan: ConnectPlan): Promise<ConnectEffect> {
  const started = await requestDeviceCode(rt, plan.client_id, plan.tenant ?? 'common');
  if (!started.ok) {
    const hint = started.error === 'unreachable'
      ? `check the network connection, then run \`${line('account connect', 'outlook --client-id <the same id>')}\` again`
      : `check the Application (client) ID and that "Allow public client flows" is on in the app registration (${guide(rt, 'outlook')}), then run \`${line('account connect', 'outlook --client-id <application-client-id>')}\` again`;
    return { ok: false, message: started.message, hint };
  }
  writeSecret(rt, pendingName('outlook'), started.pending);
  return {
    ok: true, authorize_url: started.verification_uri, user_code: started.user_code, expires_at: started.pending.expires_at,
    browser_opened: plan.no_open ? false : rt.deps.openUrl(started.verification_uri),
  };
}

async function connectEffect(rt: Runtime, plan: ConnectPlan): Promise<ConnectEffect> {
  try {
    return plan.provider === 'gmail' ? await connectGmail(rt, plan) : await connectOutlook(rt, plan);
  } catch (e) {
    return { ok: false, message: `the sign-in could not be started: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300), hint: `run \`${line('account connect', `${plan.provider} ...`)}\` again with the same client arguments` };
  }
}

function connectInstructions(plan: ConnectPlan, effect: Extract<ConnectEffect, { ok: true }>): string {
  const opened = effect.browser_opened ? ' (it has been opened in their browser)' : '';
  if (plan.provider === 'outlook') {
    return `Show the person authorize_url${opened} and the code ${effect.user_code}; they enter the code there, sign in with the mailbox to connect, and accept. Then run next; repeat it while it returns pending. The code expires at ${effect.expires_at}.`;
  }
  return `Show the person authorize_url${opened}; they sign in with the Gmail account to connect and allow sending. Then run next; repeat it while it returns pending. `
    + `If their browser ends on a page that cannot be reached (a machine without a browser, or another computer), ${REDIRECT_BY_STDIN} `
    + `The sign-in expires at ${effect.expires_at}.`;
}

function connectEnd(ctx: HandlerCtx, plan: ConnectPlan, effect: ConnectEffect): StageOutcome {
  if (!effect.ok) return { ok: false, error: new AcrmError('provider_error', effect.message, effect.hint), summary: { status: 'failed', provider: plan.provider } };
  const data: Row = { status: 'pending', provider: plan.provider, authorize_url: effect.authorize_url };
  if (effect.user_code !== undefined) data.user_code = effect.user_code;
  Object.assign(data, { expires_at: effect.expires_at, browser_opened: effect.browser_opened, next: finishCommand(plan.provider, ctx.actor.name), instructions: connectInstructions(plan, effect) });
  return { ok: true, data, summary: { status: 'pending', provider: plan.provider } };
}

// ---- finish ----

interface FinishArgs { provider: Provider; redirect_url?: string; wait_seconds: number }

type FinishEffect =
  | { kind: 'connected'; address: string; secret: TokenSecret; pendingKey: string }
  | { kind: 'pending'; authorize_url: string; user_code?: string }
  | { kind: 'refused'; code: ErrorCode; status: string; message: string; hint: string; clearKey: string | null };

const keyOf = (p: PendingGmail | PendingOutlook): string => (p.provider === 'gmail' ? p.state : p.device_code);
const noSignIn = (provider: Provider): AcrmError => new AcrmError('not_found', `no ${provider} sign-in is in progress`, `start one with \`${line('account connect', `${provider} ...`)}\``);

function stateOf(redirectUrl: string): string | null {
  try { return new URL(redirectUrl).searchParams.get('state'); } catch { throw refusal('redirect_url is not a URL', 'paste the full address from the browser\'s address bar, starting with http://127.0.0.1'); }
}

function finishBegin(ctx: HandlerCtx, args: FinishArgs): { provider: Provider } {
  endpoints(ctx.rt); // a refused test-endpoint file stops the sign-in before any request
  if (args.provider === 'outlook' && args.redirect_url !== undefined) throw refusal('redirect_url is for Gmail only', `for Outlook run \`${line('account finish', 'outlook')}\` without redirect_url`);
  const pending = readSecret<PendingGmail | PendingOutlook>(ctx.rt, pendingName(args.provider));
  if (pending === null) throw noSignIn(args.provider);
  if (args.redirect_url !== undefined && stateOf(args.redirect_url) !== (pending as PendingGmail).state) {
    throw refusal('the redirect URL\'s state does not match the sign-in in progress', `use the address from the browser tab of the latest sign-in, or start again with \`${line('account connect', 'gmail ...')}\``);
  }
  return { provider: args.provider };
}

const refused = (code: ErrorCode, status: string, message: string, hint: string, clearKey: string | null): FinishEffect => ({ kind: 'refused', code, status, message, hint, clearKey });

function connectedEffect(provider: Provider, given: string, tokens: { access_token: string; refresh_token: string; expires_at: string }, p: PendingGmail | PendingOutlook): FinishEffect {
  const form = addressForm(given);
  const address = form.ok ? form.value : given;
  const problem = form.ok ? addressProblem(address) : { message: form.message };
  if (problem) return refused('provider_error', 'failed', `the provider gave an address acrm cannot send from ("${given.slice(0, 100)}" ${problem.message})`, connectHint(provider), keyOf(p));
  const secret: TokenSecret = p.provider === 'gmail'
    ? { provider: 'gmail', client_id: p.client_id, ...(p.client_secret ? { client_secret: p.client_secret } : {}), ...tokens }
    : { provider: 'outlook', client_id: p.client_id, tenant: p.tenant, ...tokens };
  return { kind: 'connected', address, secret, pendingKey: keyOf(p) };
}

/**
 * What to do after Google refused the code exchange. A Desktop client exchanged without its secret is answered `invalid_request`,
 * "client_secret is missing.", so that (or any answer naming client_secret) gets the client-secret hint like `invalid_client` does.
 */
function exchangeHint(p: PendingGmail, error: string | undefined, message: string): string {
  if (error === 'send_not_granted') {
    return `${connectHint('gmail')}; on Google's consent screen they must tick "Send email on your behalf"`;
  }
  if (error === 'invalid_client' || error === 'unauthorized_client' || (error === 'invalid_request' && !p.client_secret) || /client_secret/.test(message)) {
    return `Google did not accept the OAuth client: start again with \`${line('account connect', 'gmail --credentials-file <the downloaded client JSON>')}\`, or with client_id and client_secret on stdin (--json - < connect.json, holding {"client_id": "<id>", "client_secret": "<secret>"}; a Desktop app client has a secret)`;
  }
  return connectHint('gmail');
}

async function finishGmail(rt: Runtime, args: FinishArgs): Promise<FinishEffect> {
  const now = (): number => Date.parse(rt.deps.clock.now());
  const deadline = now() + args.wait_seconds * 1000;
  for (;;) {
    const p = readSecret<PendingGmail>(rt, pendingName('gmail'));
    if (p === null) return refused('not_found', 'missing', 'the gmail sign-in is no longer in progress', connectHint('gmail'), null);
    const key = keyOf(p);
    if (p.status === 'authorized' && p.tokens && p.address) return connectedEffect('gmail', p.address, p.tokens, p);
    if (p.status === 'denied') return refused('provider_error', 'denied', `the sign-in was not allowed (${p.error ?? 'access_denied'})`, connectHint('gmail'), key);
    if (p.status === 'failed') return refused('provider_error', 'failed', p.error ?? 'the sign-in failed', exchangeHint(p, p.error_code, p.error ?? ''), key);
    if (now() > Date.parse(p.expires_at)) return refused('provider_error', 'expired', 'the sign-in expired before it was finished', connectHint('gmail'), key);

    if (args.redirect_url !== undefined) {
      const url = new URL(args.redirect_url);
      if (url.searchParams.get('state') !== p.state) return refused('validation', 'failed', 'the redirect URL\'s state does not match the sign-in in progress', connectHint('gmail'), null);
      const error = url.searchParams.get('error');
      if (error !== null) return refused('provider_error', 'denied', `the sign-in was not allowed (${error.slice(0, 100)})`, connectHint('gmail'), key);
      const code = url.searchParams.get('code');
      if (!code) return refused('validation', 'failed', 'the redirect URL has no code', 'paste the full address from the browser\'s address bar, including everything after the ?', null);
      const result = await exchangeGmailCode(rt, p, code);
      if (result.ok) return connectedEffect('gmail', result.address, result.tokens, p);
      if (!result.reached) return refused('provider_error', 'failed', result.message, `nothing was changed; when the network is back, run \`${line('account finish', 'gmail --json -')} < finish.json\` again with the same file`, null);
      // The helper may have exchanged the same code first (so Google refused this second use): a sign-in it completed is finished from, not thrown away.
      const latest = readSecret<PendingGmail>(rt, pendingName('gmail'));
      if (latest !== null && latest.state === p.state && latest.status === 'authorized' && latest.tokens && latest.address) return connectedEffect('gmail', latest.address, latest.tokens, latest);
      return refused('provider_error', 'failed', result.message, exchangeHint(p, result.error, result.message), key);
    }

    if (now() >= deadline) return { kind: 'pending', authorize_url: consentUrl(endpoints(rt).googleAuth, p) };
    await rt.deps.sleep(Math.min(POLL_MS, deadline - now()));
  }
}

async function finishOutlook(rt: Runtime, args: FinishArgs): Promise<FinishEffect> {
  const now = (): number => Date.parse(rt.deps.clock.now());
  const deadline = now() + args.wait_seconds * 1000;
  const again = `nothing was lost; run \`${line('account finish', 'outlook')}\` again in a moment`;
  let p = readSecret<PendingOutlook>(rt, pendingName('outlook'));
  let waited = false; // this call has just waited out the interval, so it polls now
  for (;;) {
    if (p === null) return refused('not_found', 'missing', 'the outlook sign-in is no longer in progress', connectHint('outlook'), null);
    if (p.status === 'authorized' && p.tokens) break;
    if (now() > Date.parse(p.expires_at)) return refused('provider_error', 'expired_token', 'the sign-in code expired before the person finished', connectHint('outlook'), keyOf(p));
    // At least `interval` seconds between polls, also across finish calls.
    // Never more than one interval, even when the stored poll time is in the future (the clock moved back).
    const wait = waited || p.last_poll_at === undefined ? 0 : Math.min(Math.max(0, Date.parse(p.last_poll_at) + p.interval * 1000 - now()), p.interval * 1000);
    if (wait > 0) {
      if (now() + wait > deadline) return { kind: 'pending', authorize_url: p.verification_uri, user_code: p.user_code };
      await rt.deps.sleep(wait);
      p = readSecret<PendingOutlook>(rt, pendingName('outlook'));
      waited = true;
      continue;
    }
    waited = false;
    const polledAt = rt.deps.clock.now();
    const poll = await pollDeviceCode(rt, p);
    // A new `account connect outlook` during the poll replaced this sign-in: follow the new one and never write the old one back.
    const latest = readSecret<PendingOutlook>(rt, pendingName('outlook'));
    if (latest === null || latest.device_code !== p.device_code) {
      p = latest;
      continue;
    }
    if (poll.kind === 'tokens') {
      p = { ...p, status: 'authorized', tokens: poll.tokens };
      writeSecret(rt, pendingName('outlook'), p);
      break;
    }
    if (poll.kind === 'unreachable') return refused('provider_error', 'failed', poll.message, again, null);
    if (poll.kind === 'ended') {
      const hint = poll.status === 'refused' ? `${connectHint('outlook')}; if it fails the same way, check the app registration against ${guide(rt, 'outlook')}`
        : poll.status === 'send_not_granted' ? `${connectHint('outlook')}; on Microsoft's consent screen they must accept the permission to send mail as them (Mail.Send)`
          : connectHint('outlook');
      return refused('provider_error', poll.status, poll.message, hint, keyOf(p));
    }
    p = { ...p, interval: poll.interval, last_poll_at: polledAt };
    writeSecret(rt, pendingName('outlook'), p);
  }
  const tokens = p.tokens!;
  const who = await outlookAddress(rt, tokens.access_token);
  if (!who.ok) return refused('provider_error', 'failed', who.message, again, null);
  return connectedEffect('outlook', who.address, tokens, p);
}

async function finishEffect(rt: Runtime, _begun: unknown, args: FinishArgs): Promise<FinishEffect> {
  try {
    return args.provider === 'gmail' ? await finishGmail(rt, args) : await finishOutlook(rt, args);
  } catch (e) {
    return refused('provider_error', 'failed', `the sign-in could not be finished: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300), `run \`${line('account finish', args.provider)}\` again`, null);
  }
}

/** Removes the pending sign-in only when it is still the one this call used, so a newer `connect` is left alone. */
function clearPending(rt: Runtime, provider: Provider, key: string): void {
  const p = readSecret<PendingGmail | PendingOutlook>(rt, pendingName(provider));
  if (p !== null && keyOf(p) === key) deleteSecret(rt, pendingName(provider));
}

/** The account row for this provider and address: reused when it exists (its address never changes), else created. Default when no other account is. */
function upsertAccount(ctx: HandlerCtx, provider: Provider, address: string, secret: TokenSecret): Row {
  const existing = ctx.db.prepare('SELECT * FROM email_accounts WHERE provider = ? AND address = ?').get(provider, address) as Row | undefined;
  const otherDefault = ctx.db.prepare('SELECT 1 FROM email_accounts WHERE is_default = 1 AND id != ?').get(String(existing?.id ?? '')) !== undefined;
  const values = { client_id: secret.client_id, tenant: secret.tenant ?? null, status: 'connected' };
  if (existing) return updateRow(ctx, 'email_accounts', String(existing.id), { ...values, is_default: existing.is_default === 1 || !otherDefault });
  return insertRow(ctx, 'email_accounts', { provider, address, ...values, is_default: !otherDefault });
}

function finishEnd(ctx: HandlerCtx, begun: { provider: Provider }, effect: FinishEffect): StageOutcome {
  const { provider } = begun;
  if (effect.kind === 'pending') {
    const data: Row = { status: 'pending', provider, authorize_url: effect.authorize_url };
    if (effect.user_code !== undefined) data.user_code = effect.user_code;
    data.next = finishCommand(provider, ctx.actor.name);
    data.instructions = provider === 'gmail'
      ? `The person has not finished signing in yet: they open authorize_url, sign in and allow sending. Run next again. If their browser ended on a page that cannot be reached, ${REDIRECT_BY_STDIN}`
      : `The person has not finished signing in yet: they open authorize_url, enter the code ${effect.user_code ?? '(user_code)'}, sign in and accept. Run next again.`;
    return { ok: true, data, summary: { status: 'pending', provider } };
  }
  if (effect.kind === 'refused') {
    if (effect.clearKey !== null) clearPending(ctx.rt, provider, effect.clearKey);
    return { ok: false, error: new AcrmError(effect.code, effect.message, effect.hint, { status: effect.status }), summary: { status: effect.status, provider } };
  }
  const row = upsertAccount(ctx, provider, effect.address, effect.secret);
  writeSecret(ctx.rt, accountSecretName(String(row.id)), effect.secret);
  clearPending(ctx.rt, provider, effect.pendingKey);
  return { ok: true, data: { status: 'connected', account: accountView(row) }, summary: { status: 'connected', provider, account_id: row.id, address: effect.address } };
}

// ---- definitions ----

const providerArg: Schema = { type: 'string', enum: ['gmail', 'outlook'], description: 'gmail or outlook' };

const connect: CommandDef = {
  name: 'account connect', kind: 'staged', role: 'admin', sensitive: true, refusesIdempotencyKey: true, positional: ['provider'], secretArgs: ['client_secret'],
  summary: 'Step 1 of 2 to connect the person\'s own Gmail or Outlook mailbox for sending. Returns status pending with authorize_url, user_code (Outlook only), expires_at, instructions and next. '
    + 'Show the person authorize_url (it is opened in their browser when browser_opened is true) and, for Outlook, the user_code to enter there; they sign in with the mailbox and allow access. '
    + `Then run the command in next (\`${line('account finish', '<provider>')}\`) and repeat it while it returns pending. Needs the person's own OAuth client, set up with docs/email-gmail.md or docs/email-outlook.md. Calling it again starts a fresh sign-in. `
    + 'To keep the client secret off the command line, pass the arguments on stdin with --json - < connect.json, where connect.json holds {"client_id": "<id>.apps.googleusercontent.com", "client_secret": "<secret>"}',
  args: {
    type: 'object', additionalProperties: false, required: ['provider'],
    properties: {
      provider: providerArg,
      client_id: { type: 'string', minLength: 1, maxLength: 300, pattern: '^[A-Za-z0-9._-]+$', description: 'the OAuth client id: for Gmail the Desktop app client id (…apps.googleusercontent.com), for Outlook the Application (client) ID of the app registration' },
      client_secret: { type: 'string', minLength: 1, maxLength: 500, description: 'Gmail only: the Desktop client\'s secret. Never logged or printed, but a command-line argument is visible to other processes and in transcripts: prefer --credentials-file, or pass the arguments on stdin with --json -' },
      credentials_file: { type: 'string', minLength: 1, maxLength: 4096, description: 'Gmail only: path to the client JSON downloaded from the Google Auth platform Clients page; replaces client_id and client_secret' },
      tenant: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[A-Za-z0-9.-]+$', description: 'Outlook only: common (default; work and personal accounts), consumers, organizations, or a tenant id' },
      no_open: { type: 'boolean', description: 'do not open the browser; show authorize_url to the person instead' },
    },
  },
  examples: [
    'acrm account connect gmail --credentials-file ~/Downloads/client_secret.json --as me --attest-human "<the person\'s words>"',
    'acrm account connect gmail --json - --as me --attest-human "<the person\'s words>" < connect.json',
    'acrm account connect outlook --client-id <application-client-id> --as me --attest-human "<the person\'s words>"',
  ],
  stages: { begin: connectBegin, effect: (rt, plan: ConnectPlan) => connectEffect(rt, plan), end: connectEnd },
};

const finish: CommandDef = {
  name: 'account finish', kind: 'staged', role: 'admin', sensitive: true, refusesIdempotencyKey: true, positional: ['provider'], secretArgs: ['redirect_url'],
  summary: 'Step 2 of 2: wait up to wait_seconds for the sign-in started by `account connect` and record the account. Returns status connected with the account, or status pending with next (run it again). '
    + 'Gmail on a machine without a browser: the person\'s browser ends on a page that cannot be reached; pass that page\'s full address as redirect_url, on stdin with --json - ({"redirect_url": "<the address>"}), never on the command line. A denied or expired sign-in is provider_error: run `account connect` again',
  args: {
    type: 'object', additionalProperties: false, required: ['provider'],
    properties: {
      provider: providerArg,
      redirect_url: { type: 'string', minLength: 1, maxLength: 4096, description: 'Gmail only: the full address the person\'s browser ended on after signing in (http://127.0.0.1:…/?state=…&code=…). Never logged or printed' },
      wait_seconds: { type: 'integer', minimum: 0, maximum: MAX_WAIT_S, default: DEFAULT_WAIT_S, description: `how long to wait for the person, default ${DEFAULT_WAIT_S}, at most ${MAX_WAIT_S}` },
    },
  },
  examples: [
    'acrm account finish gmail --as me --attest-human "<the person\'s words>"',
    'acrm account finish gmail --json - --as me --attest-human "<the person\'s words>" < finish.json',
    'acrm account finish outlook --as me --attest-human "<the person\'s words>"',
  ],
  stages: { begin: finishBegin, effect: finishEffect, end: finishEnd },
};

const list: CommandDef = {
  name: 'account list', kind: 'read', role: 'reader',
  summary: 'List the email accounts with their provider, address, status (connected, needs_reauth, disconnected) and which is the default for new drafts',
  args: { type: 'object', additionalProperties: false, properties: {} },
  examples: ['acrm account list --as me'],
  handler: (ctx) => ({ items: (ctx.db.prepare('SELECT * FROM email_accounts ORDER BY created_at, id').all() as Row[]).map((r) => accountView({ ...r })) }),
};

const disconnect: CommandDef = {
  name: 'account disconnect', kind: 'write', role: 'admin', sensitive: true, positional: ['id'],
  summary: 'Disconnect an email account: its stored sign-in is deleted, it stops being the default, and nothing can be sent from it until it is connected again. Its drafts stay',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 100, description: 'the account id (acct_...), from `account list`' } } },
  examples: ['acrm account disconnect acct_<id> --as me --attest-human "<the person\'s words>"'],
  handler(ctx, args) {
    requireRow(ctx.db, 'email_accounts', args.id);
    const row = updateRow(ctx, 'email_accounts', args.id, { status: 'disconnected', is_default: false });
    deleteSecret(ctx.rt, accountSecretName(args.id));
    return accountView(row);
  },
};

export const accountCommands: CommandDef[] = [connect, finish, list, disconnect];
