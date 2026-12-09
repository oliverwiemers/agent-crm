import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OutboundMessage, SendResult } from '../src/core/types.ts';
import { sendGmail } from '../src/email/gmail.ts';
import { buildMime } from '../src/email/mime.ts';
import { sendOutlook } from '../src/email/outlook.ts';
import { fakeFetch, networkError, tempRuntime } from './helpers.ts';
import type { FetchReply } from './helpers.ts';

const MSG: OutboundMessage = {
  from: 'me@example.com', to: ['ada@example.com'], cc: ['bob@example.com'], bcc: ['carol@example.com'], subject: 'Hello', text: 'Hi Ada',
  html: null, messageId: '<eml_1.1@example.com>', date: '2026-01-01T00:00:00.000Z',
};

test('gmail send: POST to the send URL with a Bearer token and raw = base64url of the MIME; returns ids from the response', async (t) => {
  const f = fakeFetch(() => ({ json: { id: 'msg_1', threadId: 'thr_1', labelIds: ['SENT'] } }));
  const { rt, dispose } = tempRuntime({ fetch: f });
  t.after(dispose);
  const result = await sendGmail(rt, 'access-1', MSG);
  assert.deepEqual(result, { kind: 'sent', providerMessageId: 'msg_1', threadId: 'thr_1' });
  assert.equal(f.calls.length, 1);
  const call = f.calls[0]!;
  assert.equal(call.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.authorization, 'Bearer access-1');
  assert.equal(call.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(call.body), { raw: Buffer.from(buildMime(MSG), 'utf8').toString('base64url') });
  assert.ok(!JSON.parse(call.body).raw.includes('='), 'base64url without padding');
  assert.ok(call.signal instanceof AbortSignal, 'every provider request carries a time limit');
});

test('gmail send: a 2xx without a usable body is still sent, with null ids', async (t) => {
  const f = fakeFetch(() => ({ status: 200, text: 'not json' }));
  const { rt, dispose } = tempRuntime({ fetch: f });
  t.after(dispose);
  assert.deepEqual(await sendGmail(rt, 'a', MSG), { kind: 'sent', providerMessageId: null, threadId: null });
});

const timeout = (): Error => new DOMException('The operation was aborted due to timeout', 'TimeoutError') as unknown as Error;

test('classification table: 200, 202, 400, 401, 403, 429, 500, 503, ENOTFOUND, ECONNRESET, timeout', async (t) => {
  const cases: Array<[string, () => FetchReply, SendResult['kind'], boolean?]> = [
    ['200', () => ({ status: 200, json: { id: 'm', threadId: 't' } }), 'sent'],
    ['202', () => ({ status: 202 }), 'sent'],
    ['400', () => ({ status: 400, json: { error: { code: 400, message: 'Invalid To header' } } }), 'failed', false],
    ['401', () => ({ status: 401, json: { error: { code: 401, message: 'Invalid Credentials' } } }), 'failed', true],
    ['403', () => ({ status: 403, json: { error: { code: 403, message: 'User-rate limit exceeded', errors: [{ reason: 'userRateLimitExceeded' }] } } }), 'failed', false],
    ['429', () => ({ status: 429, json: { error: { code: 'ApplicationThrottled', message: 'Too many requests' } } }), 'failed', false],
    ['500', () => ({ status: 500, text: 'oops' }), 'unknown'],
    ['503', () => ({ status: 503, text: 'unavailable' }), 'unknown'],
    ['ENOTFOUND', () => networkError('ENOTFOUND'), 'failed', false],
    ['ECONNREFUSED', () => networkError('ECONNREFUSED'), 'failed', false],
    ['EAI_AGAIN', () => networkError('EAI_AGAIN'), 'failed', false],
    ['ECONNRESET', () => networkError('ECONNRESET'), 'unknown'],
    ['timeout', timeout, 'unknown'],
    ['other rejection', () => new Error('socket hang up'), 'unknown'],
  ];
  for (const [provider, send] of [['gmail', sendGmail], ['outlook', sendOutlook]] as const) {
    for (const [label, reply, kind, reauth] of cases) {
      const f = fakeFetch(reply);
      const { rt, dispose } = tempRuntime({ fetch: f });
      t.after(dispose);
      const result = await send(rt, 'tok', MSG);
      assert.equal(result.kind, kind, `${provider} ${label}: ${JSON.stringify(result)}`);
      if (result.kind === 'failed') assert.equal(result.reauth, reauth, `${provider} ${label} reauth`);
      if (result.kind !== 'sent') assert.ok(result.message.length > 0, `${provider} ${label} message`);
      if (label === '403') assert.match((result as { message: string }).message, /rate limit/i, 'the provider message is kept');
    }
  }
});

test('gmail send: a 403 for insufficient scopes is failed with reauth, in either documented error shape; other 403s are not', async (t) => {
  const legacy = { error: { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ message: 'Insufficient Permission', domain: 'global', reason: 'insufficientPermissions' }], status: 'PERMISSION_DENIED' } };
  const errorInfo = { error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', domain: 'googleapis.com', metadata: { service: 'gmail.googleapis.com' } }] } };
  const rate = { error: { code: 403, message: 'User Rate Limit Exceeded', errors: [{ domain: 'usageLimits', reason: 'userRateLimitExceeded', message: 'User Rate Limit Exceeded' }] } };
  for (const [label, body, reauth] of [['insufficientPermissions', legacy, true], ['ACCESS_TOKEN_SCOPE_INSUFFICIENT', errorInfo, true], ['userRateLimitExceeded', rate, false]] as const) {
    const f = fakeFetch(() => ({ status: 403, json: body }));
    const { rt, dispose } = tempRuntime({ fetch: f });
    t.after(dispose);
    const result = await sendGmail(rt, 'tok', MSG);
    assert.equal(result.kind, 'failed', label);
    assert.equal((result as { reauth: boolean }).reauth, reauth, label);
    if (reauth) assert.match((result as { message: string }).message, /permission to send|reconnect/i, label);
  }
});
