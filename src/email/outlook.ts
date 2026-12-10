// Outlook: sign-in with the device code flow, the mailbox address, and sending through Microsoft Graph.
// Checked against the official documentation on 2026-12-09:
//   https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code
//     POST /{tenant}/oauth2/v2.0/devicecode (client_id, scope) -> device_code, user_code, verification_uri, expires_in, interval;
//     poll POST /{tenant}/oauth2/v2.0/token (grant_type=urn:ietf:params:oauth:grant-type:device_code, client_id, device_code);
//     errors authorization_pending, authorization_declined, bad_verification_code, expired_token. `slow_down` is not in Microsoft's table;
//     it is handled as RFC 8628 section 3.5 says (add 5 seconds to the interval).
//   https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-registration  ("Allow public client flows")
//   https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0  (GET /me: mail, userPrincipalName)
//   https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0  (POST /me/sendMail {message, saveToSentItems}; 202 Accepted, no body)
//   https://learn.microsoft.com/en-us/graph/throttling-limits  (429 with Retry-After)
import type { OutboundMessage, Runtime } from '../core/types.ts';
import { classifyStatus, classifyThrown, describeFailure, endpoints, OUTLOOK_SCOPES, postForm, providerDetail, providerRequest, tokensFrom } from './oauth.ts';
import type { ProviderSendResult, Tokens } from './oauth.ts';

/**
 * What `pending-outlook` holds between `account connect` and `account finish`. `authorized` keeps tokens whose address is not known yet.
 * `verification_uri` and `user_code` are shown to the person (not secrets); `last_poll_at` keeps the poll interval across `finish` calls.
 */
export interface PendingOutlook {
  provider: 'outlook';
  status: 'pending' | 'authorized';
  client_id: string;
  tenant: string;
  device_code: string;
  verification_uri: string;
  user_code: string;
  interval: number;
  expires_at: string;
  last_poll_at?: string;
  tokens?: Tokens;
}

const DEFAULT_INTERVAL_S = 5;
const DEFAULT_EXPIRES_S = 900;
const SLOW_DOWN_S = 5;
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export type DeviceCodeStart =
  | { ok: true; pending: PendingOutlook; user_code: string; verification_uri: string }
  | { ok: false; error: string; message: string };

export async function requestDeviceCode(rt: Runtime, clientId: string, tenant: string): Promise<DeviceCodeStart> {
  let answer;
  try {
    answer = await postForm(rt, endpoints(rt).msDeviceCode(tenant), { client_id: clientId, scope: OUTLOOK_SCOPES });
  } catch (e) {
    return { ok: false, error: 'unreachable', message: `could not reach Microsoft (${describeFailure(e)})` };
  }
  const b = answer.body;
  if (answer.status < 200 || answer.status >= 300 || typeof b?.device_code !== 'string' || typeof b?.user_code !== 'string' || typeof b?.verification_uri !== 'string') {
    const error = typeof b?.error === 'string' ? b.error : `http_${answer.status}`;
    return { ok: false, error, message: `Microsoft refused the sign-in request (${providerDetail(b) || answer.status})` };
  }
  const seconds = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
  const now = Date.parse(rt.deps.clock.now());
  return {
    ok: true, user_code: b.user_code, verification_uri: b.verification_uri,
    pending: {
      provider: 'outlook', status: 'pending', client_id: clientId, tenant, device_code: b.device_code, verification_uri: b.verification_uri, user_code: b.user_code,
      interval: seconds(b.interval, DEFAULT_INTERVAL_S), expires_at: new Date(now + seconds(b.expires_in, DEFAULT_EXPIRES_S) * 1000).toISOString(),
    },
  };
}

/**
 * `ended.status` is Microsoft's own error for the documented ends (authorization_declined, expired_token, bad_verification_code),
 * send_not_granted when the person did not accept Mail.Send, and refused for anything else.
 */
export type DevicePoll =
  | { kind: 'tokens'; tokens: Tokens }
  | { kind: 'wait'; interval: number }
  | { kind: 'ended'; status: string; message: string }
  | { kind: 'unreachable'; message: string };

/** Whether a token answer's space-separated `scope` grants Mail.Send, as the bare name or as a resource URL ending in /Mail.Send, in any case. */
export function grantsMailSend(scope: unknown): boolean {
  if (typeof scope !== 'string') return false;
  return scope.split(/\s+/).some((s) => s.toLowerCase() === 'mail.send' || s.toLowerCase().endsWith('/mail.send'));
}

/** One poll of the token endpoint. `wait` carries the interval to use next (5 s longer after slow_down). */
export async function pollDeviceCode(rt: Runtime, p: PendingOutlook): Promise<DevicePoll> {
  let answer;
  try {
    answer = await postForm(rt, endpoints(rt).msToken(p.tenant), { grant_type: DEVICE_GRANT, client_id: p.client_id, device_code: p.device_code });
  } catch (e) {
    return { kind: 'unreachable', message: `could not reach Microsoft (${describeFailure(e)})` };
  }
  if (answer.status >= 200 && answer.status < 300) {
    const tokens = tokensFrom(answer.body, rt.deps.clock.now());
    if (!tokens) return { kind: 'ended', status: 'refused', message: 'Microsoft answered without an access token and a refresh token (was offline_access granted?)' };
    // With partial consent the answer's scope lacks Mail.Send. Microsoft is not documented to always send scope, so an answer without it is accepted.
    if (answer.body.scope !== undefined && !grantsMailSend(answer.body.scope)) {
      return { kind: 'ended', status: 'send_not_granted', message: 'the person signed in but did not allow sending (the Mail.Send permission was not accepted)' };
    }
    return { kind: 'tokens', tokens };
  }
  const error = typeof answer.body?.error === 'string' ? answer.body.error : '';
  if (error === 'authorization_pending') return { kind: 'wait', interval: p.interval };
  if (error === 'slow_down') return { kind: 'wait', interval: p.interval + SLOW_DOWN_S };
  if (error === 'authorization_declined') return { kind: 'ended', status: error, message: 'the person declined the sign-in' };
  if (error === 'expired_token') return { kind: 'ended', status: error, message: 'the sign-in code expired before the person finished' };
  if (error === 'bad_verification_code') return { kind: 'ended', status: error, message: 'Microsoft did not recognise the sign-in code' };
  if (answer.status >= 500) return { kind: 'unreachable', message: `Microsoft answered ${answer.status}` };
  return { kind: 'ended', status: 'refused', message: `Microsoft refused the sign-in (${providerDetail(answer.body) || answer.status})` };
}

/** The mailbox address: Graph /me `mail`, else `userPrincipalName`, lower-cased. */
export async function outlookAddress(rt: Runtime, token: string): Promise<{ ok: true; address: string } | { ok: false; message: string }> {
  let answer;
  try {
    answer = await providerRequest(rt, endpoints(rt).graphMe, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  } catch (e) {
    return { ok: false, message: `could not reach Microsoft Graph (${describeFailure(e)})` };
  }
  if (answer.status < 200 || answer.status >= 300) return { ok: false, message: `Microsoft Graph answered ${answer.status} to /me${providerDetail(answer.body) ? `: ${providerDetail(answer.body)}` : ''}` };
  const mail = answer.body?.mail;
  const upn = answer.body?.userPrincipalName;
  const address = typeof mail === 'string' && mail.includes('@') ? mail : typeof upn === 'string' && upn.includes('@') ? upn : null;
  if (address === null) return { ok: false, message: 'Microsoft Graph did not return a mailbox address for this account' };
  return { ok: true, address: address.toLowerCase() };
}

const recipients = (addresses: string[]) => addresses.map((address) => ({ emailAddress: { address } }));

/** `signal`: the outbox's; once aborted the request is not started, and one in flight is cut off (then `unknown`). */
export async function sendOutlook(rt: Runtime, token: string, msg: OutboundMessage, signal?: AbortSignal): Promise<ProviderSendResult> {
  const body = {
    message: {
      subject: msg.subject,
      body: msg.html === null ? { contentType: 'Text', content: msg.text } : { contentType: 'HTML', content: msg.html },
      toRecipients: recipients(msg.to), ccRecipients: recipients(msg.cc), bccRecipients: recipients(msg.bcc),
    },
    saveToSentItems: true,
  };
  let answer;
  try {
    answer = await providerRequest(rt, endpoints(rt).graphSendMail, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }, signal);
  } catch (e) {
    return classifyThrown('Outlook', e);
  }
  // 202 Accepted with no body: Graph returns no message id.
  if (answer.status >= 200 && answer.status < 300) return { kind: 'sent', providerMessageId: null, threadId: null };
  return classifyStatus('Outlook', answer);
}
