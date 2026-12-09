// Gmail: sign-in for an installed app (loopback redirect, PKCE) and sending.
// Checked against the official documentation on 2026-12-09:
//   https://developers.google.com/identity/protocols/oauth2/native-app
//     authorization endpoint and its parameters (client_id, redirect_uri http://127.0.0.1:<port>, response_type=code, scope, code_challenge, code_challenge_method=S256, state);
//     the redirect carries `code` or `error` (error=access_denied when the person declines); the code exchange (code, client_id, optional client_secret,
//     code_verifier, grant_type=authorization_code, redirect_uri); "refresh tokens are always returned for installed applications".
//   https://developers.google.com/identity/protocols/oauth2/web-server  (access_type=offline, prompt=consent)
//   https://developers.google.com/identity/openid-connect/openid-connect  (the id_token and its `email` claim, returned for the openid/email scopes)
//   https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send  (POST .../users/me/messages/send, body {raw: base64url}, answers a Message with id and threadId)
//   https://developers.google.com/workspace/gmail/api/guides/handle-errors  (400, 401, 403 incl. rate limits, 429, 5xx)
import type { OutboundMessage, Runtime, SendResult } from '../core/types.ts';
import { buildMime } from './mime.ts';
import { classifyStatus, classifyThrown, describeFailure, endpoints, GMAIL_SCOPES, jwtClaims, pkceChallenge, postForm, providerDetail, providerRequest, tokensFrom } from './oauth.ts';
import type { Tokens } from './oauth.ts';

/** What `pending-gmail` holds between `account connect` and `account finish`. The helper moves it to authorized, denied or failed. */
export interface PendingGmail {
  provider: 'gmail';
  status: 'pending' | 'authorized' | 'denied' | 'failed';
  client_id: string;
  client_secret?: string;
  redirect_uri: string;
  port: number;
  state: string;
  verifier: string;
  token_url: string;
  expires_at: string;
  tokens?: Tokens;
  address?: string;
  error?: string;
  error_code?: string;
}

export function consentUrl(authUrl: string, p: Pick<PendingGmail, 'client_id' | 'redirect_uri' | 'state' | 'verifier'>): string {
  const params = new URLSearchParams({
    client_id: p.client_id, redirect_uri: p.redirect_uri, response_type: 'code', scope: GMAIL_SCOPES,
    code_challenge: pkceChallenge(p.verifier), code_challenge_method: 'S256', state: p.state, access_type: 'offline', prompt: 'consent',
  });
  return `${authUrl}?${params.toString()}`;
}

export type CodeExchange =
  | { ok: true; tokens: Tokens; address: string }
  | { ok: false; error: string; message: string; reached: boolean };

/** Trades the authorization code for tokens and reads the address from the id_token's `email` claim. */
export async function exchangeGmailCode(rt: Runtime, p: PendingGmail, code: string): Promise<CodeExchange> {
  const form: Record<string, string> = { code, client_id: p.client_id, code_verifier: p.verifier, grant_type: 'authorization_code', redirect_uri: p.redirect_uri };
  if (p.client_secret) form.client_secret = p.client_secret;
  let answer;
  try {
    answer = await postForm(rt, p.token_url, form);
  } catch (e) {
    return { ok: false, error: 'unreachable', message: `could not reach Google (${describeFailure(e)})`, reached: false };
  }
  if (answer.status < 200 || answer.status >= 300) {
    const error = typeof answer.body?.error === 'string' ? answer.body.error : `http_${answer.status}`;
    return { ok: false, error, message: `Google refused the sign-in code (${providerDetail(answer.body) || answer.status})`, reached: true };
  }
  const tokens = tokensFrom(answer.body, rt.deps.clock.now());
  if (!tokens) return { ok: false, error: 'no_refresh_token', message: 'Google answered without an access token and a refresh token', reached: true };
  const email = jwtClaims(answer.body.id_token).email;
  if (typeof email !== 'string' || !email.includes('@')) return { ok: false, error: 'no_email', message: 'Google did not say which address signed in (no email in the id_token)', reached: true };
  return { ok: true, tokens, address: email.toLowerCase() };
}

export async function sendGmail(rt: Runtime, token: string, msg: OutboundMessage): Promise<SendResult> {
  let raw: string;
  try {
    raw = Buffer.from(buildMime(msg), 'utf8').toString('base64url');
  } catch (e) {
    return { kind: 'failed', message: `the message could not be built: ${e instanceof Error ? e.message : String(e)}`, reauth: false };
  }
  let answer;
  try {
    answer = await providerRequest(rt, endpoints(rt).gmailSend, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ raw }) });
  } catch (e) {
    return classifyThrown('Gmail', e);
  }
  if (answer.status >= 200 && answer.status < 300) {
    const id = answer.body?.id;
    const thread = answer.body?.threadId;
    return { kind: 'sent', providerMessageId: typeof id === 'string' ? id : null, threadId: typeof thread === 'string' ? thread : null };
  }
  return classifyStatus('Gmail', answer);
}
