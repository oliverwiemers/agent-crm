// OAuth plumbing shared by Gmail and Outlook: endpoints, token storage and refresh, and how a provider request is classified.
// Checked against the official documentation on 2026-12-09:
//   https://developers.google.com/identity/protocols/oauth2/native-app  (token endpoint, refresh: client_id, optional client_secret, refresh_token; invalid_grant)
//   https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow  (refresh: client_id, grant_type, optional scope, refresh_token)
//   https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens  (refresh tokens replace themselves on every use: store the new one)
//   https://developers.google.com/workspace/gmail/api/guides/handle-errors , https://learn.microsoft.com/en-us/graph/throttling-limits  (status codes)
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AcrmError } from '../core/errors.ts';
import type { AccountRow, Runtime, SendResult } from '../core/types.ts';
import { cutText } from '../core/validate.ts';
import { readSecret, writeSecret } from './secrets.ts';

export interface Endpoints { googleAuth: string; googleToken: string; gmailSend: string; msDeviceCode(tenant: string): string; msToken(tenant: string): string; graphMe: string; graphSendMail: string }

const REAL = {
  googleAuth: 'https://accounts.google.com/o/oauth2/v2/auth',
  googleToken: 'https://oauth2.googleapis.com/token',
  gmailSend: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  msDeviceCode: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/devicecode',
  msToken: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token',
  graphMe: 'https://graph.microsoft.com/v1.0/me',
  graphSendMail: 'https://graph.microsoft.com/v1.0/me/sendMail',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DEV_HINT = 'unset ACRM_DEV_ENDPOINTS: it exists only for tests, and its file must be a JSON object whose values are http:// URLs on 127.0.0.1, localhost or [::1]';
const devRefusal = (why: string): AcrmError => new AcrmError('internal', `ACRM_DEV_ENDPOINTS ${why}, so no request was sent to any provider`, DEV_HINT);

/** Why a test endpoint is refused, or null: it must be plain http on the loopback interface, with no credentials, so a token can never be sent anywhere else. */
function loopbackProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'is not a string';
  let url: URL;
  try { url = new URL(value.replaceAll('{tenant}', 'common')); } catch { return 'is not a URL'; }
  if (url.protocol !== 'http:') return 'is not an http:// URL';
  if (url.username !== '' || url.password !== '') return 'carries a user name or password';
  if (!LOOPBACK_HOSTS.has(url.hostname)) return 'is not on 127.0.0.1, localhost or [::1]';
  return null;
}

/**
 * The provider URLs. For tests only, ACRM_DEV_ENDPOINTS may name a JSON file whose values replace some of them (`{tenant}` is filled in).
 * Every value must be an http:// URL on the loopback interface; a file that cannot be read, is not that shape, or names any other URL is
 * refused as a whole, with no fallback to the real endpoints: whoever set the variable is told.
 */
export function endpoints(rt: Runtime): Endpoints {
  const urls = { ...REAL };
  const file = rt.env.ACRM_DEV_ENDPOINTS;
  if (file) {
    let over: unknown;
    try { over = JSON.parse(readFileSync(file, 'utf8')); } catch { throw devRefusal('does not name a readable JSON file'); }
    if (typeof over !== 'object' || over === null || Array.isArray(over)) throw devRefusal('names a file that is not a JSON object');
    for (const [key, value] of Object.entries(over)) {
      if (!Object.hasOwn(REAL, key)) throw devRefusal(`names an unknown endpoint "${cutText(key, 40)}"`);
      const problem = loopbackProblem(value);
      if (problem) throw devRefusal(`sets ${key} to a value that ${problem}`);
      urls[key as keyof typeof REAL] = value as string;
    }
  }
  const withTenant = (template: string) => (tenant: string): string => template.replaceAll('{tenant}', encodeURIComponent(tenant));
  return { ...urls, msDeviceCode: withTenant(urls.msDeviceCode), msToken: withTenant(urls.msToken) };
}

export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const GMAIL_SCOPES = `${GMAIL_SEND_SCOPE} openid email`;
export const OUTLOOK_SCOPES = 'offline_access Mail.Send User.Read';

/** What `account-<id>` holds. */
export interface TokenSecret { provider: 'gmail' | 'outlook'; client_id: string; client_secret?: string; tenant?: string; access_token: string; refresh_token: string; expires_at: string }
export interface Tokens { access_token: string; refresh_token: string; expires_at: string }

export const accountSecretName = (accountId: string): string => `account-${accountId}`;

// ---- requests ----

export const REQUEST_TIMEOUT_MS = 30_000;
const MAX_DETAIL_CHARS = 200;

export interface ProviderAnswer { status: number; body: any }

/** Reads a response body as JSON; anything else (or nothing) is null. */
async function bodyOf(res: Response): Promise<any> {
  try { return JSON.parse(await res.text()); } catch { return null; }
}

/**
 * One request to a provider with the 30 s limit, and also cut off when `stop` aborts (the outbox's signal). Once `stop` is aborted
 * no request starts: this throws `stop.reason` instead. Throws what fetch throws. Never follows a redirect: a 3xx comes back as the answer.
 */
export async function providerRequest(rt: Runtime, url: string, init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }, stop?: AbortSignal): Promise<ProviderAnswer> {
  stop?.throwIfAborted();
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  // A redirect is never followed: it could carry the sign-in token or the message to a machine the endpoint check never saw.
  const res = await rt.deps.fetch(url, { ...init, redirect: 'manual', signal: stop ? AbortSignal.any([stop, timeout]) : timeout });
  return { status: res.status, body: await bodyOf(res) };
}

export const postForm = (rt: Runtime, url: string, form: Record<string, string>, stop?: AbortSignal): Promise<ProviderAnswer> =>
  providerRequest(rt, url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() }, stop);

const UNREACHABLE = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN']);

/** The system error code behind a fetch rejection (its cause, or one of an AggregateError's errors), if any. */
function systemCode(e: unknown): string | null {
  const seen = new Set<unknown>();
  const queue: unknown[] = [e];
  while (queue.length > 0) {
    const item = queue.shift();
    if (typeof item !== 'object' || item === null || seen.has(item)) continue;
    seen.add(item);
    const { code, cause, errors } = item as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === 'string' && /^E[A-Z_]+$/.test(code)) return code;
    queue.push(cause);
    if (Array.isArray(errors)) queue.push(...errors);
  }
  return null;
}

const isTimeout = (e: unknown): boolean => (e as { name?: unknown } | null)?.name === 'TimeoutError';
const isAbort = (e: unknown): boolean => (e as { name?: unknown } | null)?.name === 'AbortError';

/** A short description of a rejected request, without anything from the request itself. */
export function describeFailure(e: unknown): string {
  if (isTimeout(e)) return `no answer within ${REQUEST_TIMEOUT_MS / 1000} s`;
  if (isAbort(e)) return 'stopped at the send time limit';
  const code = systemCode(e);
  if (code) return code;
  return cutText(e instanceof Error ? e.message : String(e), MAX_DETAIL_CHARS) || 'the request failed';
}

/** True when the request certainly never reached the provider (the name did not resolve, or the connection was refused). */
export const neverLeft = (e: unknown): boolean => UNREACHABLE.has(systemCode(e) ?? '');

/**
 * The provider's own words about an error, from Google's and Graph's `{error: {message}}` or OAuth's `{error, error_description}`.
 * The provider's error codes come first when it gives them (Google: `error.status` and the first `errors[].reason`, such as
 * PERMISSION_DENIED accessNotConfigured; Graph: `error.code`, such as MailboxNotEnabledForRESTAPI), so the guides' words can be found.
 */
export function providerDetail(body: any): string {
  const error = body?.error;
  if (typeof error === 'object' && error !== null) {
    const reason = Array.isArray(error.errors) ? error.errors[0]?.reason : undefined;
    const codes = [error.status, reason, error.code].filter((c): c is string => typeof c === 'string' && c !== '');
    const code = cutText([...new Set(codes)].join(' '), MAX_DETAIL_CHARS);
    const message = typeof error.message === 'string' ? cutText(error.message, MAX_DETAIL_CHARS) : '';
    return code && message ? `${code}: ${message}` : code || message;
  }
  const text = typeof body?.error_description === 'string' ? `${error}: ${body.error_description}` : error;
  return typeof text === 'string' ? cutText(text, MAX_DETAIL_CHARS) : '';
}

/** A send's result, plus whether the provider rejected the access token (401): the gateway then refreshes once and retries. */
export type ProviderSendResult = SendResult & { tokenRejected?: true };

/**
 * A send's outcome. 2xx is handled by the caller. 401 is a definite refusal of the token; other 4xx (429 and Gmail's 403 rate limits included)
 * are definite refusals; a 3xx is a redirect, never followed, so nothing reached the provider: a definite failure; 5xx may have been
 * accepted, so it is unknown.
 */
export function classifyStatus(provider: string, answer: ProviderAnswer): ProviderSendResult {
  const detail = providerDetail(answer.body);
  const said = `${provider} answered ${answer.status}${detail ? `: ${detail}` : ''}`;
  if (answer.status === 401) return { kind: 'failed', message: `${said}; the sign-in is no longer accepted`, reauth: true, tokenRejected: true };
  if (answer.status >= 300 && answer.status < 400) return { kind: 'failed', message: `${said}; that is a redirect, which acrm never follows, so nothing was sent`, reauth: false };
  if (answer.status >= 400 && answer.status < 500) return { kind: 'failed', message: said, reauth: false };
  return { kind: 'unknown', message: `${said}; it may or may not have been sent` };
}

/** A rejected send: certainly not sent only when the provider was never reached; any other failure (a reset, a timeout) is unknown. */
export function classifyThrown(provider: string, e: unknown): SendResult {
  const what = describeFailure(e);
  if (neverLeft(e)) return { kind: 'failed', message: `could not reach ${provider} (${what}); nothing was sent`, reauth: false };
  return { kind: 'unknown', message: `the request to ${provider} failed after it may have left (${what}); it may or may not have been sent` };
}

// ---- tokens ----

const b64url = (bytes: Buffer): string => bytes.toString('base64url');
/** A random URL-safe string from `bytes` random bytes (32 bytes make a 43-character PKCE verifier). */
export const randomToken = (bytes: number): string => b64url(randomBytes(bytes));
export const pkceChallenge = (verifier: string): string => b64url(createHash('sha256').update(verifier).digest());

/** The token fields of a successful token response, or null when it is not one. The refresh token falls back to `keepRefresh`. */
export function tokensFrom(body: any, now: string, keepRefresh?: string): Tokens | null {
  const access = body?.access_token;
  const refresh = typeof body?.refresh_token === 'string' && body.refresh_token !== '' ? body.refresh_token : keepRefresh;
  if (typeof access !== 'string' || access === '' || typeof refresh !== 'string') return null;
  const seconds = typeof body.expires_in === 'number' ? body.expires_in : Number(body.expires_in);
  const life = Number.isFinite(seconds) && seconds > 0 ? seconds : 3600;
  return { access_token: access, refresh_token: refresh, expires_at: new Date(Date.parse(now) + life * 1000).toISOString() };
}

/** The claims of a JWT, unverified: it came straight from the token endpoint over TLS. */
export function jwtClaims(token: unknown): Record<string, unknown> {
  if (typeof token !== 'string') return {};
  try { return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>; } catch { return {}; }
}

const REFRESH_MARGIN_MS = 60_000;
const REAUTH_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

/**
 * A usable access token for the account: the stored one, or a refreshed one when it expires within 60 s (or always, with `forceRefresh`,
 * after the provider rejected the stored one). A rotated refresh token is stored, but only while the file still holds the refresh token
 * this refresh used: a disconnect or reconnect in another process during the request wins, and the new token is used for this call only.
 * invalid_grant (expired or revoked), invalid_client and unauthorized_client (the OAuth client changed) need a reconnect: `reauth: true`.
 */
export async function accessToken(rt: Runtime, account: AccountRow, opts: { forceRefresh?: boolean; signal?: AbortSignal } = {}): Promise<{ ok: true; token: string } | { ok: false; reauth: boolean; message: string }> {
  const name = accountSecretName(account.id);
  const secret = readSecret<TokenSecret>(rt, name);
  if (!secret || typeof secret.access_token !== 'string' || typeof secret.refresh_token !== 'string') {
    return { ok: false, reauth: true, message: `no stored sign-in for ${account.address}; reconnect the account` };
  }
  const now = rt.deps.clock.now();
  if (!opts.forceRefresh && Date.parse(secret.expires_at) - Date.parse(now) > REFRESH_MARGIN_MS) return { ok: true, token: secret.access_token };

  const provider = account.provider === 'gmail' ? 'Google' : 'Microsoft';
  const form: Record<string, string> = { grant_type: 'refresh_token', client_id: secret.client_id, refresh_token: secret.refresh_token };
  let url: string;
  if (account.provider === 'gmail') {
    url = endpoints(rt).googleToken;
    if (secret.client_secret) form.client_secret = secret.client_secret;
  } else {
    url = endpoints(rt).msToken(secret.tenant ?? account.tenant ?? 'common');
    form.scope = OUTLOOK_SCOPES;
  }
  let answer: ProviderAnswer;
  try {
    answer = await postForm(rt, url, form, opts.signal);
  } catch (e) {
    return { ok: false, reauth: false, message: `could not reach ${provider} to renew the sign-in (${describeFailure(e)}); nothing was sent` };
  }
  const tokens = answer.status >= 200 && answer.status < 300 ? tokensFrom(answer.body, now, secret.refresh_token) : null;
  if (tokens) {
    const latest = readSecret<TokenSecret>(rt, name);
    if (latest !== null && latest.refresh_token === secret.refresh_token) writeSecret(rt, name, { ...latest, ...tokens });
    return { ok: true, token: tokens.access_token };
  }
  const error = typeof answer.body?.error === 'string' ? answer.body.error : '';
  const detail = providerDetail(answer.body);
  if (REAUTH_ERRORS.has(error)) {
    return { ok: false, reauth: true, message: `${provider} refused to renew the sign-in (${detail || error}); the account must be reconnected; nothing was sent` };
  }
  return { ok: false, reauth: false, message: `${provider} did not renew the sign-in (${answer.status}${detail ? `: ${detail}` : ''}); nothing was sent` };
}
