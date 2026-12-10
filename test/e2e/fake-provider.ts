import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idToken } from '../helpers.ts';

export type FailKind = 'http500' | 'http400' | 'drop' | 'disabled';

/** One message the fake accepted for delivery. `provider` says which send endpoint took it. */
export interface SentMessage { provider: 'gmail' | 'outlook'; from: string | null; to: string[]; cc: string[]; bcc: string[]; subject: string; authorization: string }

/** One request the fake received, whatever it answered. */
export interface ProviderRequest { method: string; path: string; form: Record<string, string> | null; authorization: string | null }

export interface FakeProviderOptions {
  /** The scope Google's token answer reports as granted. */
  googleScope?: string;
  /** Runs when a request reaches Google's token endpoint, before it is answered. */
  onGoogleToken?: () => void;
  /** The mailbox addresses the sign-ins end up with. */
  gmailAddress?: string;
  outlookAddress?: string;
  /** How many device-code polls answer authorization_pending before Microsoft hands out tokens. */
  outlookPendingPolls?: number;
}

export interface FakeProvider {
  /** The JSON file to give as ACRM_DEV_ENDPOINTS; every provider URL in it points at this server. */
  endpointsFile: string;
  base: string;
  /** Messages the send endpoints accepted, in order. */
  sent: SentMessage[];
  /** Every request received, in order. */
  requests: ProviderRequest[];
  /** Every credential this server issued or was given: tokens, authorization codes, device codes, client secrets. */
  secrets: string[];
  /** The next send request fails this way: a 500, a 400, the connection is cut without an answer, or the mailbox API is not available (each provider's own answer). */
  failNext(kind: FailKind): void;
  close(): Promise<void>;
}

const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const DEFAULT_GOOGLE_SCOPE = `${SEND_SCOPE} openid https://www.googleapis.com/auth/userinfo.email`;

const readBody = (req: IncomingMessage): Promise<string> => new Promise((done) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => done(s)); });

function headerBlock(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  const head = raw.split(/\r?\n\r?\n/, 1)[0] ?? '';
  let last = '';
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && last) { headers.set(last, `${headers.get(last)} ${line.trim()}`); continue; }
    const at = line.indexOf(':');
    if (at <= 0) continue;
    last = line.slice(0, at).toLowerCase();
    headers.set(last, line.slice(at + 1).trim());
  }
  return headers;
}

const addressesIn = (header: string | undefined): string[] => (header ?? '').split(',').map((a) => a.trim()).filter(Boolean).map((a) => (/<([^>]+)>/.exec(a)?.[1] ?? a).toLowerCase());

/** The subject as a mail client shows it (RFC 2047 B words decoded). */
const decodeSubject = (s: string): string => s.replace(/=\?UTF-8\?B\?([^?]*)\?=\s*/gi, (_m, b64: string) => Buffer.from(b64, 'base64').toString('utf8'));

/**
 * Plays Google (token endpoint, Gmail send) and Microsoft (device code, token, Graph /me, sendMail) on 127.0.0.1 with a free port.
 * Any authorization code is accepted; the code and every token handed out are kept in `secrets` so a test can look for them elsewhere.
 */
export async function startFakeProvider(options: FakeProviderOptions = {}): Promise<FakeProvider> {
  const sent: SentMessage[] = [];
  const requests: ProviderRequest[] = [];
  const secrets: string[] = [];
  const failures: FailKind[] = [];
  let issued = 0;
  let outlookPolls = 0;
  const remember = (...values: (string | undefined)[]): void => { for (const v of values) if (v) secrets.push(v); };
  const json = (res: import('node:http').ServerResponse, status: number, body: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const tokens = (scope: string, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    issued += 1;
    const t = { access_token: `ya29.fake-access-${issued}`, refresh_token: `1//fake-refresh-${issued}`, expires_in: 3599, token_type: 'Bearer', scope, ...extra };
    remember(t.access_token, t.refresh_token);
    return t;
  };
  const pendingFailure = (res: import('node:http').ServerResponse, provider: 'gmail' | 'outlook'): boolean => {
    const kind = failures.shift();
    if (kind === undefined) return false;
    if (kind === 'drop') res.socket?.destroy();
    else if (kind === 'disabled' && provider === 'gmail') {
      // Google's answer when the Gmail API is not enabled for the OAuth client's project.
      json(res, 403, { error: { code: 403, message: 'Gmail API has not been used in project 123 before or it is disabled.', errors: [{ message: 'Gmail API has not been used in project 123 before or it is disabled.', domain: 'usageLimits', reason: 'accessNotConfigured' }], status: 'PERMISSION_DENIED' } });
    } else if (kind === 'disabled') json(res, 404, { error: { code: 'MailboxNotEnabledForRESTAPI', message: 'The mailbox is either inactive, soft-deleted, or is hosted on-premise.' } });
    else if (kind === 'http500') json(res, 500, { error: { code: 500, message: 'backend error' } });
    else json(res, 400, { error: { code: 400, message: 'invalid request' } });
    return true;
  };

  const server: Server = createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    const body = await readBody(req);
    const isForm = (req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded');
    const form = isForm ? Object.fromEntries(new URLSearchParams(body)) : null;
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
    requests.push({ method: req.method ?? '', path, form, authorization });
    if (form) remember(form.code, form.client_secret, form.device_code, form.refresh_token);

    if (path === '/google/token') {
      options.onGoogleToken?.();
      json(res, 200, tokens(options.googleScope ?? DEFAULT_GOOGLE_SCOPE, { id_token: idToken({ sub: '7', email: options.gmailAddress ?? 'alpha.mailbox@example.com', email_verified: true }) }));
    } else if (path === '/gmail/send') {
      if (pendingFailure(res, 'gmail')) return;
      const raw = Buffer.from(String((JSON.parse(body) as { raw?: string }).raw ?? ''), 'base64url').toString('utf8');
      const h = headerBlock(raw);
      sent.push({ provider: 'gmail', from: addressesIn(h.get('from'))[0] ?? null, to: addressesIn(h.get('to')), cc: addressesIn(h.get('cc')), bcc: addressesIn(h.get('bcc')), subject: decodeSubject(h.get('subject') ?? ''), authorization: authorization ?? '' });
      json(res, 200, { id: `gmsg-${sent.length}`, threadId: `gthr-${sent.length}`, labelIds: ['SENT'] });
    } else if (path.endsWith('/devicecode')) {
      remember('fake-device-code-1');
      json(res, 200, { device_code: 'fake-device-code-1', user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.example/devicelogin', expires_in: 900, interval: 1, message: 'enter the code' });
    } else if (path.endsWith('/token') && path.startsWith('/ms/')) {
      if (form?.grant_type === 'refresh_token') { json(res, 200, tokens('Mail.Send User.Read offline_access')); return; }
      outlookPolls += 1;
      if (outlookPolls <= (options.outlookPendingPolls ?? 1)) { json(res, 400, { error: 'authorization_pending', error_description: 'the person has not finished' }); return; }
      json(res, 200, tokens('Mail.Send User.Read offline_access'));
    } else if (path === '/graph/me') {
      json(res, 200, { mail: options.outlookAddress ?? 'beta.mailbox@example.com', userPrincipalName: 'upn@example.com' });
    } else if (path === '/graph/sendMail') {
      if (pendingFailure(res, 'outlook')) return;
      const m = (JSON.parse(body) as { message: { subject: string; toRecipients: { emailAddress: { address: string } }[]; ccRecipients: { emailAddress: { address: string } }[]; bccRecipients: { emailAddress: { address: string } }[] } }).message;
      const list = (r: { emailAddress: { address: string } }[]): string[] => r.map((x) => x.emailAddress.address.toLowerCase());
      sent.push({ provider: 'outlook', from: null, to: list(m.toRecipients), cc: list(m.ccRecipients), bcc: list(m.bccRecipients), subject: m.subject, authorization: authorization ?? '' });
      res.writeHead(202); res.end();
    } else {
      json(res, 404, { error: 'not_found' });
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = mkdtempSync(join(tmpdir(), 'acrm-fake-provider-'));
  const endpointsFile = join(dir, 'endpoints.json');
  writeFileSync(endpointsFile, JSON.stringify({
    googleAuth: `${base}/google/auth`, googleToken: `${base}/google/token`, gmailSend: `${base}/gmail/send`,
    msDeviceCode: `${base}/ms/{tenant}/devicecode`, msToken: `${base}/ms/{tenant}/token`, graphMe: `${base}/graph/me`, graphSendMail: `${base}/graph/sendMail`,
  }));
  return {
    endpointsFile, base, sent, requests, secrets,
    failNext: (kind) => { failures.push(kind); },
    close: () => new Promise<void>((done) => { rmSync(dir, { recursive: true, force: true }); server.closeAllConnections(); server.close(() => done()); }),
  };
}
