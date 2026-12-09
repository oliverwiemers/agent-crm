import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OutboundMessage } from '../src/core/types.ts';
import { sendOutlook } from '../src/email/outlook.ts';
import { fakeFetch, tempRuntime } from './helpers.ts';

const MSG: OutboundMessage = {
  from: 'me@example.com', to: ['ada@example.com', 'eve@example.com'], cc: ['bob@example.com'], bcc: ['carol@example.com'], subject: 'Hello', text: 'Hi Ada',
  html: null, messageId: '<eml_1.1@example.com>', date: '2026-01-01T00:00:00.000Z',
};
const recipients = (list: string[]) => list.map((address) => ({ emailAddress: { address } }));

test('outlook send: pinned JSON body; HTML when body_html is set, Text otherwise; 202 -> sent with null ids', async (t) => {
  const f = fakeFetch(() => ({ status: 202 }));
  const { rt, dispose } = tempRuntime({ fetch: f });
  t.after(dispose);
  assert.deepEqual(await sendOutlook(rt, 'access-1', MSG), { kind: 'sent', providerMessageId: null, threadId: null });
  const call = f.calls[0]!;
  assert.equal(call.url, 'https://graph.microsoft.com/v1.0/me/sendMail');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.authorization, 'Bearer access-1');
  assert.equal(call.headers['content-type'], 'application/json');
  assert.ok(call.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(call.body), {
    message: {
      subject: 'Hello', body: { contentType: 'Text', content: 'Hi Ada' },
      toRecipients: recipients(['ada@example.com', 'eve@example.com']), ccRecipients: recipients(['bob@example.com']), bccRecipients: recipients(['carol@example.com']),
    },
    saveToSentItems: true,
  });

  await sendOutlook(rt, 'access-1', { ...MSG, cc: [], bcc: [], html: '<p>Hi Ada</p>' });
  assert.deepEqual(JSON.parse(f.calls[1]!.body), {
    message: { subject: 'Hello', body: { contentType: 'HTML', content: '<p>Hi Ada</p>' }, toRecipients: recipients(['ada@example.com', 'eve@example.com']), ccRecipients: [], bccRecipients: [] },
    saveToSentItems: true,
  });
});
