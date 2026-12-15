import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalCode, sendTimeoutMs } from '../src/commands/email.ts';
import { createRuntime } from '../src/core/runtime.ts';
import type { Envelope, Globals, MailGateway, OutboundMessage, SendResult } from '../src/core/types.ts';
import { addAccount, fakeMail, makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const HOUR = 3_600_000;
const SEND_GLOBALS: Globals = { reason: 'the person asked for this email' };
const ATTEST: Globals = { ...SEND_GLOBALS, attestHuman: 'Yes, send the Hello email to Ada' };

const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};

interface Rig { env: TestEnv; mail: ReturnType<typeof fakeMail>; acct: string }

/** An environment with a connected account and the given send mode (default auto, so most tests need no approval). */
async function rig(t: { after(fn: () => void): void }, opts: { script?: Array<SendResult | Error | 'hang'>; mode?: 'auto' | 'ask' | 'off'; env?: Record<string, string>; mail?: ReturnType<typeof fakeMail> } = {}): Promise<Rig> {
  const mail = opts.mail ?? fakeMail(opts.script);
  const env = makeEnv({ overrides: { mail }, ...(opts.env ? { env: opts.env } : {}) });
  t.after(() => env.dispose());
  const acct = await addAccount(env);
  const mode = opts.mode ?? 'auto';
  if (mode !== 'ask') await env.ok('policy set', { key: 'email.send_mode', value: mode }, { reason: 'test setup', attestHuman: 'test setup' });
  return { env, mail, acct };
}

const draft = async (r: Rig, over: Record<string, unknown> = {}): Promise<any> =>
  r.env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi Ada', ...over });
const send = (r: Rig, id: string, args: Record<string, unknown> = {}, globals: Globals = {}): Promise<Envelope> =>
  r.env.run('email send', { id, ...args }, { ...SEND_GLOBALS, ...globals });

function rows(env: TestEnv, sql: string, ...params: unknown[]): any[] {
  const db = env.openRaw();
  try { return db.raw.prepare(sql).all(...(params as never[])).map((r) => ({ ...r })); } finally { db.close(); }
}
function mutate(env: TestEnv, sql: string, ...params: unknown[]): void {
  const db = env.openRaw();
  try { withOp(env.rt, db, () => db.raw.prepare(sql).run(...(params as never[]))); } finally { db.close(); }
}

test('header injection: subject "Hi\\r\\nBcc: x@evil.test" and address "a@b.test\\nBcc: x@evil.test" are validation errors on draft and on update', async (t) => {
  const r = await rig(t);
  const evilSubject = 'Hi\r\nBcc: x@evil.test';
  const evilAddress = 'a@b.test\nBcc: x@evil.test';
  assert.equal(failure(await r.env.run('email draft', { to: ['ok@x.test'], subject: evilSubject, body_text: 'b' })).code, 'validation');
  for (const lone of ['Hi\nthere', 'Hi\rthere']) assert.equal(failure(await r.env.run('email draft', { to: ['ok@x.test'], subject: lone, body_text: 'b' })).code, 'validation');
  for (const field of ['to', 'cc', 'bcc']) {
    const e = failure(await r.env.run('email draft', { to: ['ok@x.test'], subject: 's', body_text: 'b', [field]: [evilAddress] }));
    assert.equal(e.code, 'validation', field);
  }
  const d = await draft(r);
  assert.equal(failure(await r.env.run('email update', { id: d.id, subject: evilSubject })).code, 'validation');
  for (const field of ['to', 'cc', 'bcc']) assert.equal(failure(await r.env.run('email update', { id: d.id, [field]: [evilAddress] })).code, 'validation', field);
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM emails')[0].n, 1);
  assert.equal(rows(r.env, 'SELECT subject FROM emails')[0].subject, 'Hello');
});

test('addresses: display names, commas, spaces, brackets and non-ASCII are refused; a non-ASCII address gets a punycode hint', async (t) => {
  const r = await rig(t);
  for (const bad of ['Ada <ada@x.test>', 'a@x.test, b@x.test', 'a b@x.test', '<a@x.test>', 'a@@x.test', 'a@x', '', 'a@' + 'd'.repeat(260) + '.test']) {
    assert.equal(failure(await r.env.run('email draft', { to: [bad], subject: 's', body_text: 'b' })).code, 'validation', JSON.stringify(bad));
  }
  const e = failure(await r.env.run('email draft', { to: ['zoë@bücher.test'], subject: 's', body_text: 'b' }));
  assert.equal(e.code, 'validation');
  assert.match(e.hint, /punycode/);
  const d = await draft(r, { to: ['Ada@Example.COM', 'ada@example.com', 'u@xn--bcher-kva.test'], cc: ['C@X.test'] });
  assert.deepEqual(d.to, ['ada@example.com', 'u@xn--bcher-kva.test']);
  assert.deepEqual(d.cc, ['c@x.test']);
  assert.deepEqual(d.bcc, []);
});

test('size limits and wrong types are validation errors, not crashes', async (t) => {
  const r = await rig(t);
  const base = { to: ['a@x.test'], subject: 's', body_text: 'b' };
  const cases: Record<string, unknown>[] = [
    { subject: 'x'.repeat(999) }, { body_text: 'x'.repeat(200_001) }, { body_html: 'x'.repeat(200_001) },
    { to: 'a@x.test' }, { to: [] }, { to: [['a@x.test']] }, { to: [5] }, { to: [null] }, { to: { 0: 'a@x.test' } }, { to: ['x'.repeat(100_000)] },
    { to: Array.from({ length: 1001 }, (_, i) => `u${i}@x.test`) }, { cc: 'a@x.test' }, { bcc: [{}] },
    { subject: ['a'] }, { subject: 5 }, { subject: '' }, { body_text: 5 }, { body_text: ['x'] }, { body_html: 5 },
    { person_id: ['per_x'] }, { person_id: 'per_nope' }, { account_id: 'acct_nope' }, { deal_id: 'deal_nope' }, { company_id: 'com_nope' }, { surprise: 1 },
    { subject: 'lone \ud800 surrogate' }, { body_text: 'lone \udc00 surrogate' },
  ];
  for (const over of cases) {
    const args = { ...base, ...over };
    const e = failure(await r.env.run('email draft', args));
    assert.equal(e.code, 'validation', JSON.stringify(over).slice(0, 80));
  }
  assert.equal((await draft(r, { subject: 'x'.repeat(998), body_text: 'x'.repeat(200_000), body_html: 'y'.repeat(200_000) })).status, 'draft');
  const d = await draft(r);
  for (const over of [{ subject: 'x'.repeat(999) }, { body_text: 'x'.repeat(200_001) }, { body_html: 'x'.repeat(200_001) }, { to: [] }, { cc: 'a' }]) {
    assert.equal(failure(await r.env.run('email update', { id: d.id, ...over })).code, 'validation', JSON.stringify(over).slice(0, 60));
  }
  assert.equal(failure(await r.env.run('email update', { id: d.id })).code, 'validation');
  const rec = failure(await r.env.run('email record', { to: ['a@x.test'], subject: 'x'.repeat(999), body_text: 'b'}));
  assert.equal(rec.code, 'validation');
});

test('a typo in an email id is not_found with a hint that names the list command, on every command that takes one', async (t) => {
  const r = await rig(t);
  await draft(r);
  for (const [command, args, globals] of [
    ['email get', { id: 'eml_typo' }, {}], ['email update', { id: 'eml_typo', subject: 'x' }, {}], ['email delete', { id: 'eml_typo' }, {}],
    ['email send', { id: 'eml_typo' }, SEND_GLOBALS], ['email resolve', { id: 'eml_typo', outcome: 'sent' }, ATTEST],
  ] as [string, Record<string, unknown>, Globals][]) {
    const e = failure(await r.env.run(command, args, globals));
    assert.equal(e.code, 'not_found', command);
    assert.match(e.hint, /email list/);
  }
  assert.equal(failure(await r.env.run('email get', { id: 'per_something' })).code, 'not_found');
  assert.equal(r.mail.calls.length, 0);
});

test('ask mode: send returns approval_required with preview and code; nothing is delivered', async (t) => {
  const r = await rig(t, { mode: 'ask' });
  const d = await draft(r, { cc: ['cc@x.test'], body_html: '<p>Hi</p>' });
  const e = failure(await send(r, d.id));
  assert.equal(e.code, 'approval_required');
  const details = e.details as { preview: Record<string, unknown>; approval_code: string };
  assert.deepEqual(details.preview, { from: 'me@example.com', to: ['ada@example.com'], cc: ['cc@x.test'], bcc: [], subject: 'Hello', body_text: 'Hi Ada', body_html: '<p>Hi</p>' });
  assert.match(details.approval_code, /^[0-9A-F]{8}$/);
  assert.equal(details.approval_code, approvalCode(d, 'me@example.com'));
  assert.match(e.hint, /--approval-code/);
  assert.match(e.hint, /--attest-human/);
  assert.equal(r.mail.calls.length, 0);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'draft');
  // a wrong code is refused the same way, and carries the right one
  const wrong = failure(await send(r, d.id, { approval_code: 'DEADBEEF' }, { attestHuman: 'yes' }));
  assert.equal(wrong.code, 'approval_required');
  assert.equal((wrong.details as { approval_code: string }).approval_code, details.approval_code);
});

test('ask mode: code plus attestation sends once; the attestation text is on the op', async (t) => {
  const r = await rig(t, { mode: 'ask' });
  const d = await draft(r);
  const code = (failure(await send(r, d.id)).details as { approval_code: string }).approval_code;
  const done = await send(r, d.id, { approval_code: code.toLowerCase() }, ATTEST);
  assert.ok(done.ok, JSON.stringify(done));
  assert.equal(r.mail.calls.length, 1);
  const ops = rows(r.env, "SELECT attest_human FROM audit_op WHERE command = 'email send' AND ok = 1");
  assert.equal(ops.length, 2);
  assert.ok(ops.every((o) => o.attest_human === ATTEST.attestHuman));
  assert.equal(failure(await send(r, d.id, { approval_code: code }, ATTEST)).code, 'conflict');
  assert.equal(r.mail.calls.length, 1);
});

test('ask mode: editing the draft changes the code; the old code is refused', async (t) => {
  const r = await rig(t, { mode: 'ask' });
  const d = await draft(r);
  const code = (failure(await send(r, d.id)).details as { approval_code: string }).approval_code;
  await r.env.ok('email update', { id: d.id, body_text: 'Hi Ada, new text' });
  const e = failure(await send(r, d.id, { approval_code: code }, ATTEST));
  assert.equal(e.code, 'approval_required');
  assert.notEqual((e.details as { approval_code: string }).approval_code, code);
  assert.equal(r.mail.calls.length, 0);
  for (const over of [{ to: ['other@x.test'] }, { cc: ['c@x.test'] }, { bcc: ['b@x.test'] }, { subject: 'Changed' }, { body_html: '<b>x</b>' }]) {
    const before = approvalCode(await r.env.ok('email get', { id: d.id }), 'me@example.com');
    const after = approvalCode(await r.env.ok('email update', { id: d.id, ...over }), 'me@example.com');
    assert.notEqual(before, after, JSON.stringify(over));
  }
});

test('ask mode: correct code without attestation is attestation_required', async (t) => {
  const r = await rig(t, { mode: 'ask' });
  const d = await draft(r);
  const code = (failure(await send(r, d.id)).details as { approval_code: string }).approval_code;
  const e = failure(await send(r, d.id, { approval_code: code }));
  assert.equal(e.code, 'attestation_required');
  assert.match(e.hint, /attest-human/);
  assert.equal(r.mail.calls.length, 0);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'draft');
});

test('auto mode sends without a code; off mode is policy_blocked; per-agent override beats the policy', async (t) => {
  const r = await rig(t, { mode: 'auto' });
  const a = await draft(r);
  assert.ok((await send(r, a.id)).ok);
  assert.equal(r.mail.calls.length, 1);

  await r.env.ok('policy set', { key: 'email.send_mode', value: 'off' }, { reason: 'x', attestHuman: 'x' });
  const b = await draft(r);
  const blocked = failure(await send(r, b.id));
  assert.equal(blocked.code, 'policy_blocked');
  assert.equal((blocked.details as { reason: string }).reason, 'mode_off');
  assert.equal(r.mail.calls.length, 1);

  await r.env.ok('agent register', { name: 'wendy', kind: 'claude-code', role: 'writer' });
  await r.env.ok('agent update', { name: 'wendy', email_send: 'auto' }, { attestHuman: 'ok' });
  assert.ok((await send(r, b.id, {}, { as: 'wendy' })).ok);
  assert.equal(r.mail.calls.length, 2);

  await r.env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'x', attestHuman: 'x' });
  await r.env.ok('agent update', { name: 'wendy', email_send: 'off' }, { attestHuman: 'ok' });
  const c = await draft(r);
  assert.equal(failure(await send(r, c.id, {}, { as: 'wendy' })).code, 'policy_blocked');
  assert.ok((await send(r, c.id)).ok, 'the policy still applies to other agents');
  await r.env.ok('agent update', { name: 'wendy', email_send: 'ask' }, { attestHuman: 'ok' });
  const d = await draft(r);
  assert.equal(failure(await send(r, d.id, {}, { as: 'wendy' })).code, 'approval_required');
});

test('I9: suppressed recipient, do_not_email person, too many recipients, and daily cap each block with a reason', async (t) => {
  const r = await rig(t);
  const blockedWith = async (id: string): Promise<{ reason: string; [k: string]: unknown }> => {
    const before = r.mail.calls.length;
    const e = failure(await send(r, id));
    assert.equal(e.code, 'policy_blocked');
    assert.equal(r.mail.calls.length, before);
    assert.equal((await r.env.ok('email get', { id })).status, 'draft');
    return e.details as { reason: string };
  };

  await r.env.ok('suppression add', { address: 'Bounced@x.test' }, { reason: 'hard bounce' });
  for (const field of ['to', 'cc', 'bcc']) {
    const d = await draft(r, { [field]: ['bounced@x.test'] });
    assert.deepEqual(await blockedWith(d.id), { reason: 'suppressed', addresses: ['bounced@x.test'] });
  }

  const person = await r.env.ok('person add', { name: 'Dee', email: 'dee@x.test' });
  mutate(r.env, 'UPDATE people SET do_not_email = 1 WHERE id = ?', person.id); // a flag set outside the commands, so no suppression exists
  const dne = await draft(r, { to: ['ok@x.test'], bcc: ['DEE@x.test'] });
  assert.deepEqual(await blockedWith(dne.id), { reason: 'do_not_email', addresses: ['dee@x.test'] });
  await r.env.ok('person update', { id: person.id, do_not_email: false });
  assert.ok((await send(r, dne.id)).ok, 'with no suppression behind it, clearing the flag lifts that block');

  await r.env.ok('policy set', { key: 'email.max_recipients', value: 2 }, { reason: 'x', attestHuman: 'x' });
  const many = await draft(r, { to: ['a@x.test', 'b@x.test'], cc: ['c@x.test'] });
  assert.deepEqual(await blockedWith(many.id), { reason: 'too_many_recipients', recipients: 3, max: 2 });
  const same = await draft(r, { to: ['a@x.test'], cc: ['A@x.test'], bcc: ['a@x.test'] });
  assert.ok((await send(r, same.id)).ok, 'one address listed three times is one recipient');

  await r.env.ok('policy set', { key: 'email.daily_cap', value: 3 }, { reason: 'x', attestHuman: 'x' });
  const third = await draft(r, { to: ['t@x.test'] });
  assert.ok((await send(r, third.id)).ok);
  const fourth = await draft(r, { to: ['f@x.test'] });
  assert.deepEqual(await blockedWith(fourth.id), { reason: 'daily_cap', sent_in_last_24h: 3, cap: 3 });
  r.env.clock.advance(24 * HOUR + 1);
  assert.ok((await send(r, fourth.id)).ok, 'after 24 hours the window has moved on');
});

test('not_connected without an account and with a needs_reauth account', async (t) => {
  const mail = fakeMail();
  const env = makeEnv({ overrides: { mail } });
  t.after(() => env.dispose());
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'x', attestHuman: 'x' });
  const r: Rig = { env, mail, acct: '' };
  const none = await draft(r);
  assert.equal(none.account_id, null);
  const e = failure(await send(r, none.id));
  assert.equal(e.code, 'not_connected');
  assert.match(e.hint, /account/);

  r.acct = await addAccount(env);
  const d = await draft(r);
  assert.equal(d.account_id, r.acct, 'the default account is used');
  mutate(env, "UPDATE email_accounts SET status = 'needs_reauth' WHERE id = ?", r.acct);
  assert.equal(failure(await send(r, d.id)).code, 'not_connected');
  mutate(env, "UPDATE email_accounts SET status = 'disconnected' WHERE id = ?", r.acct);
  assert.equal(failure(await send(r, d.id)).code, 'not_connected');
  assert.equal(mail.calls.length, 0);
  assert.equal((await env.ok('email get', { id: d.id })).status, 'draft');
});

test('sent: status, sent_at, sent_via, provider ids, one linked activity, two ops linked by parent_op', async (t) => {
  const r = await rig(t, { script: [{ kind: 'sent', providerMessageId: 'gm_1', threadId: 'gt_1' }] });
  const person = await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const deal = await r.env.ok('deal add', { title: 'Big deal', person_id: person.id });
  const d = await draft(r, { deal_id: deal.id });
  assert.equal(d.person_id, person.id);
  r.env.clock.advance(5000);
  const done = await send(r, d.id);
  assert.ok(done.ok, JSON.stringify(done));
  const mail = (done as { data: any }).data;
  assert.equal(mail.status, 'sent');
  assert.equal(mail.sent_at, r.env.clock.now());
  assert.equal(mail.sent_via, 'gmail');
  assert.equal(mail.provider_message_id, 'gm_1');
  assert.equal(mail.provider_thread_id, 'gt_1');
  assert.equal(mail.attempt_count, 1);
  assert.deepEqual(mail.to, ['ada@example.com']);
  assert.equal(mail.message_id_header, `<${d.id}.1@example.com>`);
  const msg = r.mail.calls[0]!;
  assert.deepEqual({ from: msg.from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html, messageId: msg.messageId }, { from: 'me@example.com', to: ['ada@example.com'], subject: 'Hello', text: 'Hi Ada', html: null, messageId: mail.message_id_header });
  const acts = rows(r.env, 'SELECT * FROM activities');
  assert.equal(acts.length, 1);
  assert.deepEqual({ kind: acts[0].kind, body: acts[0].body, person_id: acts[0].person_id, deal_id: acts[0].deal_id, email_id: acts[0].email_id, occurred_at: acts[0].occurred_at }, { kind: 'email', body: 'Hello', person_id: person.id, deal_id: deal.id, email_id: d.id, occurred_at: mail.sent_at });
  const ops = rows(r.env, "SELECT id, parent_op, ok FROM audit_op WHERE command = 'email send' ORDER BY seq");
  assert.equal(ops.length, 2);
  assert.equal(ops[0].parent_op, null);
  assert.equal(ops[1].parent_op, ops[0].id);
  assert.equal((done as { op: string }).op, ops[1].id);
  assert.equal(failure(await send(r, d.id)).code, 'conflict');
  assert.equal(r.mail.calls.length, 1);
});

test('definite failure: status failed, error stored, send again works and increments attempt_count', async (t) => {
  const r = await rig(t, { script: [{ kind: 'failed', message: 'recipient rejected', reauth: false }] });
  await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const d = await draft(r);
  const e = failure(await send(r, d.id));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /email send/);
  const got = await r.env.ok('email get', { id: d.id });
  assert.equal(got.status, 'failed');
  assert.equal(got.error, 'recipient rejected');
  assert.equal(got.attempt_count, 1);
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 0);
  const ops = rows(r.env, "SELECT ok, error_code, parent_op FROM audit_op WHERE command = 'email send' ORDER BY seq");
  assert.deepEqual(ops.map((o) => [o.ok, o.error_code]), [[1, null], [0, 'provider_error']]);
  assert.ok(ops[1].parent_op);

  await r.env.ok('email update', { id: d.id, body_text: 'fixed text' });
  const again = await send(r, d.id);
  assert.ok(again.ok, JSON.stringify(again));
  assert.equal((again as { data: any }).data.attempt_count, 2);
  assert.equal((again as { data: any }).data.message_id_header, `<${d.id}.2@example.com>`);
  assert.equal((again as { data: any }).data.error, null);
  assert.equal(r.mail.calls.length, 2);
  assert.equal(r.mail.calls[1]!.text, 'fixed text');
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 1);
});

test('reverting the op that recorded a failed send says it recorded the outcome of a send and cannot be undone, not that it changed nothing', async (t) => {
  const r = await rig(t, { script: [{ kind: 'failed', message: 'recipient rejected', reauth: false }] });
  const d = await draft(r);
  failure(await send(r, d.id));
  const ended = rows(r.env, "SELECT id FROM audit_op WHERE command = 'email send' AND ok = 0")[0].id as string;
  assert.ok(rows(r.env, 'SELECT COUNT(*) AS n FROM audit_change WHERE op_id = ?', ended)[0].n > 0, 'the failed op recorded the outcome');
  const e = failure(await r.env.run('audit revert', { op: ended }, { reason: 'undo' }));
  assert.equal(e.code, 'not_revertible');
  assert.doesNotMatch(e.message, /changed nothing/);
  assert.match(e.message, /recorded the outcome/);
  assert.match(e.message, /cannot be undone/);
});

test('reauth failure marks the account needs_reauth', async (t) => {
  const r = await rig(t, { script: [{ kind: 'failed', message: 'invalid_grant', reauth: true }] });
  const d = await draft(r);
  const e = failure(await send(r, d.id));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /reconnect|account/i);
  assert.equal(rows(r.env, 'SELECT status FROM email_accounts WHERE id = ?', r.acct)[0].status, 'needs_reauth');
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'failed');
  assert.equal(failure(await send(r, d.id)).code, 'not_connected');
  assert.equal(r.mail.calls.length, 1);
});

test('ambiguous failure: status unknown; send is refused; resolve needs attestation; resolve sent creates the activity', async (t) => {
  const r = await rig(t, { script: [{ kind: 'unknown', message: 'connection reset after request' }] });
  const person = await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const d = await draft(r);
  const e = failure(await send(r, d.id));
  assert.equal(e.code, 'provider_error');
  assert.match(e.hint, /Sent folder/);
  assert.match(e.hint, /email resolve/);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'unknown');
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 0);

  const refused = failure(await send(r, d.id));
  assert.equal(refused.code, 'conflict');
  assert.match(refused.hint, /email resolve/);
  assert.equal(failure(await r.env.run('email update', { id: d.id, subject: 'x' })).code, 'conflict');
  assert.equal(failure(await r.env.run('email delete', { id: d.id })).code, 'conflict');
  assert.equal(r.mail.calls.length, 1);

  assert.equal(failure(await r.env.run('email resolve', { id: d.id, outcome: 'sent' }, { reason: 'checked' })).code, 'attestation_required');
  assert.equal(failure(await r.env.run('email resolve', { id: d.id, outcome: 'sent' }, { attestHuman: 'it is there' })).code, 'reason_required');
  assert.equal(failure(await r.env.run('email resolve', { id: d.id, outcome: 'maybe' }, ATTEST)).code, 'validation');
  const resolved = await r.env.ok('email resolve', { id: d.id, outcome: 'sent' }, { reason: 'found it in Sent', attestHuman: 'It is in my Sent folder' });
  assert.equal(resolved.status, 'sent');
  assert.ok(resolved.sent_at);
  assert.equal(resolved.sent_via, 'gmail');
  const acts = rows(r.env, 'SELECT * FROM activities');
  assert.equal(acts.length, 1);
  assert.equal(acts[0].person_id, person.id);
  assert.equal(acts[0].email_id, d.id);
  assert.equal(failure(await r.env.run('email resolve', { id: d.id, outcome: 'sent' }, ATTEST)).code, 'conflict');
});

test('resolve failed returns the email to a sendable state without an activity; resolving a draft or sent email is a conflict', async (t) => {
  const r = await rig(t, { script: [new Error('socket hang up')] });
  const d = await draft(r);
  assert.equal(failure(await r.env.run('email resolve', { id: d.id, outcome: 'failed' }, ATTEST)).code, 'conflict');
  assert.equal(failure(await send(r, d.id)).code, 'provider_error');
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'unknown');
  const resolved = await r.env.ok('email resolve', { id: d.id, outcome: 'failed' }, ATTEST);
  assert.equal(resolved.status, 'failed');
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 0);
  assert.ok((await send(r, d.id)).ok);
  assert.equal(failure(await r.env.run('email resolve', { id: d.id, outcome: 'failed' }, ATTEST)).code, 'conflict');
});

test('a gateway that never answers is unknown after ACRM_SEND_TIMEOUT_MS, and the timer does not keep the process waiting', async (t) => {
  const r = await rig(t, { script: ['hang'], env: { ACRM_SEND_TIMEOUT_MS: '40' } });
  const d = await draft(r);
  const started = Date.now();
  const e = failure(await send(r, d.id));
  assert.equal(e.code, 'provider_error');
  assert.ok(Date.now() - started < 5000);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'unknown');
  assert.equal(r.mail.signals.length, 1);
  assert.equal(r.mail.signals[0]!.aborted, true, 'the outbox aborts the gateway call when its time limit fires');
  const ok = await rig(t, { env: { ACRM_SEND_TIMEOUT_MS: '60000' } });
  const fast = await draft(ok);
  assert.ok((await send(ok, fast.id)).ok, 'a quick answer wins the race (and its 60 s timer is cleared, or this test would hang)');
  assert.equal(ok.mail.signals[0]!.aborted, true, 'the signal is aborted once the outbox is done, whatever the answer');
});

test('crash mid-send: a row left in sending reads as sending, then as unknown after 121 s, and can only be resolved', async (t) => {
  const r = await rig(t);
  const d = await draft(r);
  mutate(r.env, "UPDATE emails SET status = 'sending', claimed_at = ?, attempt_count = 1, message_id_header = ? WHERE id = ?", r.env.clock.now(), `<${d.id}.1@example.com>`, d.id);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'sending');
  const early = failure(await send(r, d.id));
  assert.equal(early.code, 'conflict');
  assert.match(early.hint, /wait/);
  assert.match(early.hint, /email resolve/);
  assert.equal(failure(await r.env.run('email resolve', { id: d.id, outcome: 'failed' }, ATTEST)).code, 'conflict');

  r.env.clock.advance(120_000);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'sending');
  r.env.clock.advance(1_000);
  const got = await r.env.ok('email get', { id: d.id });
  assert.equal(got.status, 'unknown');
  assert.equal(rows(r.env, 'SELECT status FROM emails WHERE id = ?', d.id)[0].status, 'sending', 'reading wrote nothing');
  assert.equal((await r.env.ok('email list', { status: 'unknown' })).items.length, 1);
  assert.equal((await r.env.ok('email list', { status: 'sending' })).items.length, 0);
  assert.equal(failure(await send(r, d.id)).code, 'conflict');
  assert.equal(failure(await r.env.run('email update', { id: d.id, subject: 'x' })).code, 'conflict');
  assert.equal(failure(await r.env.run('email delete', { id: d.id })).code, 'conflict');
  assert.equal(r.mail.calls.length, 0);

  const resolved = await r.env.ok('email resolve', { id: d.id, outcome: 'sent' }, ATTEST);
  assert.equal(resolved.status, 'sent');
});

test('sending twice at once: the second call is a conflict and the gateway is called once', async (t) => {
  const r = await rig(t);
  const d = await draft(r);
  const [a, b] = await Promise.all([send(r, d.id), send(r, d.id)]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
  const loser = failure(a.ok ? b : a);
  assert.equal(loser.code, 'conflict');
  assert.equal(r.mail.calls.length, 1);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'sent');
});

test('the gateway sees a committed sending claim, and the claim names the op that set it', async (t) => {
  let seen: { status: string; op: string | undefined } | null = null;
  const holder: { env?: TestEnv } = {};
  const mail = fakeMail([], {
    onDeliver(_account, msg) {
      const raw = holder.env!.openRaw();
      try {
        const id = msg.messageId.slice(1, msg.messageId.indexOf('.'));
        const row = raw.raw.prepare('SELECT status FROM emails WHERE id = ?').get(id) as { status: string };
        const op = raw.raw.prepare("SELECT o.id FROM audit_op o JOIN audit_change c ON c.op_id = o.id WHERE c.tbl = 'emails' AND c.row_id = ? AND c.\"after\" LIKE '%\"sending\"%'").get(id) as { id: string } | undefined;
        seen = { status: row.status, op: op?.id };
      } finally { raw.close(); }
    },
  });
  const env = makeEnv({ overrides: { mail } });
  holder.env = env;
  t.after(() => env.dispose());
  await addAccount(env);
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'x', attestHuman: 'x' });
  const r: Rig = { env, mail, acct: '' };
  const d = await draft(r);
  assert.ok((await send(r, d.id)).ok);
  assert.equal(seen!.status, 'sending');
  assert.ok(seen!.op);
});

test('email record is self_reported, does not count toward the cap, creates an activity', async (t) => {
  const r = await rig(t);
  await r.env.ok('policy set', { key: 'email.daily_cap', value: 1 }, { reason: 'x', attestHuman: 'x' });
  const person = await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  r.env.clock.advance(1000);
  const rec = await r.env.ok('email record', { to: ['Ada@Example.com'], subject: 'Sent from my own tool', body_text: 'Hi', sent_at: '2026-01-01T00:00:00Z' });
  assert.equal(rec.status, 'sent');
  assert.equal(rec.sent_via, 'external');
  assert.equal(rec.self_reported, true);
  assert.equal(rec.person_id, person.id);
  assert.equal(rec.sent_at, '2026-01-01T00:00:00.000Z');
  assert.equal(rec.account_id, null);
  const acts = rows(r.env, 'SELECT * FROM activities');
  assert.equal(acts.length, 1);
  assert.deepEqual({ kind: acts[0].kind, body: acts[0].body, person_id: acts[0].person_id, email_id: acts[0].email_id, occurred_at: acts[0].occurred_at }, { kind: 'email', body: 'Sent from my own tool', person_id: person.id, email_id: rec.id, occurred_at: '2026-01-01T00:00:00.000Z' });
  await r.env.ok('email record', { to: ['x@y.test'], subject: 'again', body_text: 'b', person_id: person.id });
  const d = await draft(r);
  assert.ok((await send(r, d.id)).ok, 'the cap of 1 is still free');
  const second = await draft(r);
  assert.equal((failure(await send(r, second.id)).details as { reason: string }).reason, 'daily_cap');
  assert.equal(failure(await r.env.run('email send', { id: rec.id }, SEND_GLOBALS)).code, 'conflict');
  assert.equal(failure(await r.env.run('email record', { to: ['x@y.test'], subject: 'no link', body_text: 'b', sent_at: 'yesterday' })).code, 'validation');
});

test('email record with no matching person or link still records the email, with no activity', async (t) => {
  const r = await rig(t);
  const rec = await r.env.ok('email record', { to: ['stranger@x.test'], subject: 'Hi', body_text: 'b' });
  assert.equal(rec.person_id, null);
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 0);
  assert.equal(rec.sent_at, r.env.clock.now());
});

test('update and delete are refused for sent emails; allowed for drafts and failed emails', async (t) => {
  const r = await rig(t, { script: [{ kind: 'failed', message: 'nope', reauth: false }] });
  const d = await draft(r);
  assert.equal(failure(await send(r, d.id)).code, 'provider_error');
  assert.equal((await r.env.ok('email update', { id: d.id, subject: 'Better' })).subject, 'Better');
  assert.ok((await send(r, d.id)).ok);
  for (const [command, args] of [['email update', { id: d.id, subject: 'x' }], ['email delete', { id: d.id }]] as [string, Record<string, unknown>][]) {
    const e = failure(await r.env.run(command, args));
    assert.equal(e.code, 'conflict', command);
    assert.match(e.message, /sent/);
  }
  const keep = await draft(r);
  assert.deepEqual(await r.env.ok('email delete', { id: keep.id }), { id: keep.id, deleted: [keep.id], unlinked: [] });
  assert.equal(failure(await r.env.run('email get', { id: keep.id })).code, 'not_found');
  const failed = await draft(r);
  mutate(r.env, "UPDATE emails SET status = 'failed' WHERE id = ?", failed.id);
  assert.equal((await r.env.ok('email delete', { id: failed.id })).id, failed.id);
});

test('auto-link by first recipient', async (t) => {
  const r = await rig(t);
  const ada = await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const bo = await r.env.ok('person add', { name: 'Bo', email: 'bo@example.com' });
  assert.equal((await draft(r, { to: ['ADA@example.com', 'bo@example.com'] })).person_id, ada.id);
  assert.equal((await draft(r, { to: ['x@example.com', 'ada@example.com'] })).person_id, null);
  assert.equal((await draft(r, { to: ['ada@example.com'], person_id: bo.id })).person_id, bo.id);
  assert.equal((await draft(r, { to: ['stranger@example.com'] })).person_id, null);
});

test('get and list present addresses as arrays and the effective status; list pages, filters, and leaves bodies out', async (t) => {
  const r = await rig(t);
  const ada = await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const deal = await r.env.ok('deal add', { title: 'D', person_id: ada.id });
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    r.env.clock.advance(1000);
    ids.push((await draft(r, { subject: `Subject ${i}`, ...(i % 2 === 0 ? { deal_id: deal.id } : {}) })).id);
  }
  const got = await r.env.ok('email get', { id: ids[0] });
  assert.deepEqual([got.to, got.cc, got.bcc], [['ada@example.com'], [], []]);
  assert.equal(got.body_text, 'Hi Ada');
  const page1 = await r.env.ok('email list', { limit: 2 });
  assert.deepEqual(page1.items.map((i: any) => i.id), [ids[4], ids[3]]);
  assert.ok(page1.next_cursor);
  assert.equal('body_text' in page1.items[0], false);
  assert.deepEqual(page1.items[0].to, ['ada@example.com']);
  const page2 = await r.env.ok('email list', { limit: 2, cursor: page1.next_cursor });
  assert.deepEqual(page2.items.map((i: any) => i.id), [ids[2], ids[1]]);
  assert.deepEqual((await r.env.ok('email list', { deal_id: deal.id })).items.map((i: any) => i.id), [ids[4], ids[2], ids[0]]);
  assert.equal((await r.env.ok('email list', { person_id: ada.id })).items.length, 5);
  assert.equal((await r.env.ok('email list', { status: 'sent' })).items.length, 0);
  assert.equal((await r.env.ok('email list', { status: 'draft' })).items.length, 5);
  assert.equal((await r.env.ok('email list', { q: 'subject 3' })).items.length, 1);
  assert.equal(failure(await r.env.run('email list', { status: 'bogus' })).code, 'validation');
});

test('suppression add is idempotent and lower-cases; list shows entries; remove needs attestation and a reason', async (t) => {
  const r = await rig(t);
  // The reason the agent gives (--reason, the operation's reason) is the entry's own reason, so the list says why each address is on it.
  const first = await r.env.ok('suppression add', { address: 'Gone@X.test' }, { reason: 'unsubscribed' });
  assert.equal(first.address, 'gone@x.test');
  assert.equal(first.reason, 'unsubscribed');
  const cli = await r.env.cli(['suppression', 'add', 'bounce@x.test', '--reason', 'hard bounce', '--as', 'tester']);
  assert.equal(JSON.parse(cli.stdout).data.reason, 'hard bounce');
  await r.env.ok('suppression remove', { address: 'bounce@x.test' }, ATTEST);
  const again = await r.env.ok('suppression add', { address: 'gone@x.test' }, { reason: 'a different reason' });
  assert.deepEqual(again, first, 'the existing entry comes back unchanged');
  assert.equal(failure(await r.env.run('suppression add', { address: 'Ada <a@x.test>' })).code, 'validation');
  assert.equal(failure(await r.env.run('suppression add', { address: 'a@x.test\nBcc: b@x.test' })).code, 'validation');
  await r.env.ok('suppression add', { address: 'other@x.test' });
  assert.deepEqual((await r.env.ok('suppression list')).items.map((i: any) => i.address), ['gone@x.test', 'other@x.test']);
  const page = await r.env.ok('suppression list', { limit: 1 });
  assert.deepEqual(page.items.map((i: any) => i.address), ['gone@x.test']);
  assert.deepEqual((await r.env.ok('suppression list', { cursor: page.next_cursor })).items.map((i: any) => i.address), ['other@x.test']);

  assert.equal(failure(await r.env.run('suppression remove', { address: 'gone@x.test' }, { reason: 'the person said so' })).code, 'attestation_required');
  assert.equal(failure(await r.env.run('suppression remove', { address: 'gone@x.test' }, { attestHuman: 'yes' })).code, 'reason_required');
  assert.equal(failure(await r.env.run('suppression remove', { address: 'nobody@x.test' }, ATTEST)).code, 'not_found');
  assert.equal((await r.env.ok('suppression list')).items.length, 2);
  await r.env.ok('suppression remove', { address: 'GONE@x.test' }, ATTEST);
  assert.deepEqual((await r.env.ok('suppression list')).items.map((i: any) => i.address), ['other@x.test']);
});

test('reverting a suppression add is not_revertible and the address stays suppressed; so is reverting a remove', async (t) => {
  const r = await rig(t);
  const added = await r.env.run('suppression add', { address: 'gone@x.test' });
  assert.ok(added.ok);
  const e = failure(await r.env.run('audit revert', { op: (added as { op: string }).op }, { reason: 'undo' }));
  assert.equal(e.code, 'not_revertible');
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM suppressions')[0].n, 1);
  const d = await draft(r, { to: ['gone@x.test'] });
  assert.equal(failure(await send(r, d.id)).code, 'policy_blocked');
  const removed = await r.env.run('suppression remove', { address: 'gone@x.test' }, ATTEST);
  assert.ok(removed.ok);
  assert.equal(failure(await r.env.run('audit revert', { op: (removed as { op: string }).op }, { reason: 'undo' })).code, 'not_revertible');
});

test('drafting, updating and deleting are ordinary revertible writes; a send is not', async (t) => {
  const r = await rig(t);
  const created = await r.env.run('email draft', { to: ['a@x.test'], subject: 's', body_text: 'b' });
  assert.ok(created.ok);
  const id = (created as { data: any }).data.id;
  const upd = await r.env.run('email update', { id, subject: 'new' });
  assert.ok((await r.env.run('audit revert', { op: (upd as { op: string }).op }, { reason: 'undo' })).ok);
  assert.equal((await r.env.ok('email get', { id })).subject, 's');
  assert.ok((await r.env.run('audit revert', { op: (created as { op: string }).op }, { reason: 'undo' })).ok);
  assert.equal(failure(await r.env.run('email get', { id })).code, 'not_found');
  const d = await draft(r);
  const sent = await send(r, d.id);
  assert.equal(failure(await r.env.run('audit revert', { op: (sent as { op: string }).op }, { reason: 'undo' })).code, 'not_revertible');
});

test('help for every email and suppression command describes each argument and has an example', async (t) => {
  const r = await rig(t);
  for (const name of ['email draft', 'email update', 'email get', 'email list', 'email delete', 'email send', 'email resolve', 'email record', 'email received', 'suppression add', 'suppression remove', 'suppression list']) {
    const def = r.env.registry.get(name)!;
    assert.ok(def, name);
    assert.ok(def.examples && def.examples.length > 0, `${name} has an example`);
    for (const [arg, schema] of Object.entries(def.args.properties ?? {})) assert.ok(schema.description && schema.description.length > 8, `${name} --${arg} has a description`);
  }
  const send = r.env.registry.get('email send')!;
  assert.equal(send.kind, 'staged');
  assert.equal(send.sends, true);
  assert.equal(send.requiresReason, true);
  assert.notEqual(send.sensitive, true);
});

// ---- review round 1 ----

test('the approval code covers every field, including the account and the sending address', () => {
  const base = { id: 'eml_1', account_id: 'acct_1', to: ['a@x.test'], cc: [] as string[], bcc: [] as string[], subject: 's', body_text: 'b', body_html: null as string | null };
  const from = 'me@example.com';
  const variants: Array<[string, string]> = [
    ['base', approvalCode(base, from)],
    ['id', approvalCode({ ...base, id: 'eml_2' }, from)],
    ['account_id', approvalCode({ ...base, account_id: 'acct_2' }, from)],
    ['no account', approvalCode({ ...base, account_id: null }, null)],
    ['from', approvalCode(base, 'other@example.com')],
    ['to', approvalCode({ ...base, to: ['b@x.test'] }, from)],
    ['cc', approvalCode({ ...base, cc: ['a@x.test'] }, from)],
    ['bcc', approvalCode({ ...base, bcc: ['a@x.test'] }, from)],
    ['subject', approvalCode({ ...base, subject: 't' }, from)],
    ['body_text', approvalCode({ ...base, body_text: 'c' }, from)],
    ['body_html', approvalCode({ ...base, body_html: '<p>b</p>' }, from)],
  ];
  assert.equal(new Set(variants.map(([, code]) => code)).size, variants.length, JSON.stringify(variants));
  assert.equal(approvalCode({ ...base }, from), variants[0]![1]);
});

test('ask mode: moving the draft to another account changes the code and the preview address', async (t) => {
  const r = await rig(t, { mode: 'ask' });
  const second = await addAccount(r.env, 'outlook', 'other@example.com');
  const d = await draft(r);
  const first = failure(await send(r, d.id)).details as { approval_code: string; preview: { from: string } };
  assert.equal(first.preview.from, 'me@example.com');
  await r.env.ok('email update', { id: d.id, account_id: second });
  const e = failure(await send(r, d.id, { approval_code: first.approval_code }, ATTEST));
  assert.equal(e.code, 'approval_required');
  const next = e.details as { approval_code: string; preview: { from: string } };
  assert.notEqual(next.approval_code, first.approval_code);
  assert.equal(next.preview.from, 'other@example.com');
  assert.equal(r.mail.calls.length, 0);
});

test('a subject refuses every control character on draft, update and record', async (t) => {
  const r = await rig(t);
  const d = await draft(r);
  for (const ch of ['\t', '\u0000', '\u001b', '\u007f', '\u0085', '\u009f', '\r', '\n']) {
    const subject = `a${ch}b`;
    assert.equal(failure(await r.env.run('email draft', { to: ['a@x.test'], subject, body_text: 'b' })).code, 'validation', JSON.stringify(subject));
    assert.equal(failure(await r.env.run('email update', { id: d.id, subject })).code, 'validation', JSON.stringify(subject));
    assert.equal(failure(await r.env.run('email record', { to: ['a@x.test'], subject, body_text: 'b' })).code, 'validation', JSON.stringify(subject));
  }
  assert.equal((await draft(r, { subject: 'Grüße 🎉 Zoë' })).status, 'draft');
});

test('the gateway time limit is the configured value, but never more than half the stale-claim window', () => {
  const limit = (value: string | undefined): number => sendTimeoutMs(createRuntime(value === undefined ? {} : { ACRM_SEND_TIMEOUT_MS: value }));
  assert.equal(limit(undefined), 60_000);
  assert.equal(limit('5'), 5);
  assert.equal(limit('60000'), 60_000);
  assert.equal(limit('60001'), 60_000);
  assert.equal(limit('10000000'), 60_000);
  for (const bad of ['abc', '0', '-5', '']) assert.equal(limit(bad), 60_000, bad);
});

/** A gateway the test answers by hand, so a send can be held between its two stages. */
function heldMail() {
  const pending: Array<{ msg: OutboundMessage; answer(result: SendResult): void }> = [];
  const mail: MailGateway & { calls: OutboundMessage[] } = {
    calls: [],
    deliver: (_rt, _account, msg) => new Promise<SendResult>((answer) => { mail.calls.push(msg); pending.push({ msg, answer }); }),
  };
  const called = async (n: number): Promise<void> => { while (pending.length < n) await new Promise((done) => setTimeout(done, 2)); };
  return { mail, pending, called };
}
const SENT_ANSWER: SendResult = { kind: 'sent', providerMessageId: 'gm_late', threadId: 'gt_late' };

test('a late sent answer after resolve failed is kept: the email ends sent with one activity, and the gateway was called once', async (t) => {
  const held = heldMail();
  const r = await rig(t, { mail: held.mail as ReturnType<typeof fakeMail> });
  const person = await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const d = await draft(r);
  const first = send(r, d.id);
  await held.called(1);
  r.env.clock.advance(121_000);
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'unknown');
  assert.equal((await r.env.ok('email resolve', { id: d.id, outcome: 'failed' }, ATTEST)).status, 'failed');
  held.pending[0]!.answer(SENT_ANSWER);
  const done = await first;
  assert.ok(done.ok, JSON.stringify(done));
  const got = await r.env.ok('email get', { id: d.id });
  assert.equal(got.status, 'sent');
  assert.equal(got.provider_message_id, 'gm_late');
  assert.equal(got.sent_via, 'gmail');
  assert.equal(got.error, null);
  const acts = rows(r.env, 'SELECT person_id FROM activities WHERE email_id = ?', d.id);
  assert.deepEqual(acts.map((a) => a.person_id), [person.id]);
  assert.equal(held.mail.calls.length, 1);
  assert.equal(failure(await send(r, d.id)).code, 'conflict', 'a sent email is not sendable');
});

test('a late sent answer after resolve sent adds provider ids and no second activity', async (t) => {
  const held = heldMail();
  const r = await rig(t, { mail: held.mail as ReturnType<typeof fakeMail> });
  await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const d = await draft(r);
  const first = send(r, d.id);
  await held.called(1);
  r.env.clock.advance(121_000);
  await r.env.ok('email resolve', { id: d.id, outcome: 'sent' }, ATTEST);
  held.pending[0]!.answer(SENT_ANSWER);
  assert.ok((await first).ok);
  assert.equal((await r.env.ok('email get', { id: d.id })).provider_message_id, 'gm_late');
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities WHERE email_id = ?', d.id)[0].n, 1);
});

test('a late sent answer when a newer attempt is already claimed leaves the row alone and reports the conflict', async (t) => {
  const held = heldMail();
  const r = await rig(t, { mail: held.mail as ReturnType<typeof fakeMail> });
  await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  const d = await draft(r);
  const first = send(r, d.id);
  await held.called(1);
  r.env.clock.advance(121_000);
  await r.env.ok('email resolve', { id: d.id, outcome: 'failed' }, ATTEST);
  const second = send(r, d.id);
  await held.called(2);
  const before = rows(r.env, 'SELECT * FROM emails WHERE id = ?', d.id)[0];
  assert.equal(before.attempt_count, 2);
  held.pending[0]!.answer(SENT_ANSWER);
  const lost = await first;
  const e = failure(lost);
  assert.equal(e.code, 'conflict');
  assert.deepEqual(rows(r.env, 'SELECT * FROM emails WHERE id = ?', d.id)[0], before, 'the row is as the newer attempt left it');
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 0);
  assert.deepEqual(JSON.parse(rows(r.env, 'SELECT result_summary FROM audit_op WHERE id = ?', (lost as { op: string }).op)[0].result_summary), { provider_result: 'sent' });
  held.pending[1]!.answer(SENT_ANSWER);
  assert.ok((await second).ok);
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 1);
});

test('reverting the claim op of a send that is between its stages is not_revertible and leaves the row unchanged', async (t) => {
  const held = heldMail();
  const r = await rig(t, { mail: held.mail as ReturnType<typeof fakeMail> });
  const d = await draft(r);
  const inFlight = send(r, d.id);
  await held.called(1);
  const claim = rows(r.env, "SELECT id FROM audit_op WHERE command = 'email send' AND parent_op IS NULL")[0].id as string;
  const before = rows(r.env, 'SELECT * FROM emails WHERE id = ?', d.id)[0];
  assert.equal(before.status, 'sending');
  assert.equal(failure(await r.env.run('audit revert', { op: claim }, { reason: 'undo' })).code, 'not_revertible');
  assert.deepEqual(rows(r.env, 'SELECT * FROM emails WHERE id = ?', d.id)[0], before);
  held.pending[0]!.answer(SENT_ANSWER);
  assert.ok((await inFlight).ok);
});

test('do_not_email puts the address on the suppression list; clearing the flag does not lift it; only suppression remove does', async (t) => {
  const r = await rig(t);
  const person = await r.env.ok('person add', { name: 'Dee', email: 'dee@x.test', do_not_email: true });
  assert.deepEqual(rows(r.env, 'SELECT id, reason FROM suppressions'), [{ id: 'dee@x.test', reason: `do_not_email:${person.id}` }]);
  const d = await draft(r, { to: ['dee@x.test'] });
  const blocked = failure(await send(r, d.id));
  assert.deepEqual(blocked.details, { reason: 'suppressed', addresses: ['dee@x.test'] });
  assert.match(blocked.hint, /acrm suppression remove dee@x\.test/);
  assert.match(blocked.hint, /attest-human/);
  await r.env.ok('person update', { id: person.id, do_not_email: false });
  assert.equal(failure(await send(r, d.id)).code, 'policy_blocked', 'clearing the flag leaves the suppression');
  await r.env.ok('suppression remove', { address: 'dee@x.test' }, ATTEST);
  assert.ok((await send(r, d.id)).ok);
});

test('the do_not_email block names suppression remove, and so does the suppressed block', async (t) => {
  const r = await rig(t);
  const person = await r.env.ok('person add', { name: 'Dee', email: 'dee@x.test' });
  mutate(r.env, 'UPDATE people SET do_not_email = 1 WHERE id = ?', person.id);
  const d = await draft(r, { to: ['dee@x.test'] });
  const e = failure(await send(r, d.id));
  assert.equal((e.details as { reason: string }).reason, 'do_not_email');
  assert.match(e.hint, /acrm suppression remove dee@x\.test/);
  assert.match(e.hint, /attest-human/);
});

test('an approved lift stays lifted: attested remove, then a name edit, and the send is allowed; the remove lists the flags it cleared', async (t) => {
  const r = await rig(t);
  const person = await r.env.ok('person add', { name: 'Dee', email: 'dee@x.test', do_not_email: true });
  const d = await draft(r, { to: ['dee@x.test'] });
  assert.equal(failure(await send(r, d.id)).code, 'policy_blocked');
  const lifted = await r.env.ok('suppression remove', { address: 'dee@x.test' }, ATTEST);
  assert.deepEqual(lifted.cleared_do_not_email, [person.id]);
  assert.equal(lifted.removed, true);
  assert.equal((await r.env.ok('person get', { id: person.id })).do_not_email, false);
  await r.env.ok('person update', { id: person.id, name: 'Dee Dee' });
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM suppressions')[0].n, 0, 'a name edit brings nothing back');
  assert.ok((await send(r, d.id)).ok);
});

test('suppression remove on an address that is only flagged clears the flag; on an unknown address it is not_found', async (t) => {
  const r = await rig(t);
  const person = await r.env.ok('person add', { name: 'Dee', email: 'dee@x.test' });
  mutate(r.env, 'UPDATE people SET do_not_email = 1 WHERE id = ?', person.id);
  const lifted = await r.env.ok('suppression remove', { address: 'DEE@x.test' }, ATTEST);
  assert.deepEqual(lifted, { address: 'dee@x.test', removed: false, cleared_do_not_email: [person.id] });
  assert.equal((await r.env.ok('person get', { id: person.id })).do_not_email, false);
  assert.equal(failure(await r.env.run('suppression remove', { address: 'nobody@x.test' }, ATTEST)).code, 'not_found');
  assert.match(r.env.registry.get('suppression remove')!.summary, /do_not_email/);
});

test('an edit after resolve failed clears the Message-ID; a late sent for the old version parks the email as unknown, with no activity', async (t) => {
  const held = heldMail();
  const r = await rig(t, { mail: held.mail as ReturnType<typeof fakeMail> });
  await r.env.ok('person add', { name: 'Ada', email: 'ada@example.com' });
  await r.env.ok('person add', { name: 'Bo', email: 'bo@example.com' });
  const d = await draft(r);
  const first = send(r, d.id);
  await held.called(1);
  r.env.clock.advance(121_000);
  await r.env.ok('email resolve', { id: d.id, outcome: 'failed' }, ATTEST);
  assert.ok((await r.env.ok('email get', { id: d.id })).message_id_header);
  const edited = await r.env.ok('email update', { id: d.id, to: ['bo@example.com'], person_id: null });
  assert.equal(edited.message_id_header, null);
  held.pending[0]!.answer(SENT_ANSWER);
  const late = failure(await first);
  assert.equal(late.code, 'provider_error');
  assert.match(late.hint, /Sent folder/);
  const got = await r.env.ok('email get', { id: d.id });
  assert.equal(got.status, 'unknown');
  assert.match(got.error, /earlier version/);
  assert.equal(rows(r.env, 'SELECT COUNT(*) AS n FROM activities')[0].n, 0);
  const again = failure(await send(r, d.id));
  assert.equal(again.code, 'conflict');
  assert.match(again.hint, /email resolve/);
  assert.equal(held.mail.calls.length, 1);
});

test('help for email send and email record says the activity needs a link', async (t) => {
  const r = await rig(t);
  for (const name of ['email send', 'email record']) assert.match(r.env.registry.get(name)!.summary, /activity.*only.*linked|only.*linked.*activity/i, name);
});

test('ask mode: the approval code is never stored in the audit log, whether it was right, wrong or absent', async (t) => {
  const r = await rig(t, { mode: 'ask' });
  const d = await draft(r);
  const code = (failure(await send(r, d.id)).details as { approval_code: string }).approval_code;
  assert.equal(failure(await send(r, d.id, { approval_code: 'DEADBEEF' }, { attestHuman: 'yes' })).code, 'approval_required');
  assert.ok((await send(r, d.id, { approval_code: code }, ATTEST)).ok);
  const stored = rows(r.env, "SELECT args, result_summary FROM audit_op WHERE command = 'email send' OR command = 'usage: email send'");
  assert.ok(stored.length >= 3);
  for (const row of stored) {
    assert.ok(!JSON.stringify(row).includes(code), `the code is in ${JSON.stringify(row)}`);
    assert.ok(!JSON.stringify(row).includes('DEADBEEF'), `the wrong code is in ${JSON.stringify(row)}`);
  }
  assert.ok(stored.some((row) => JSON.parse(row.args).approval_code === '[redacted]'), 'the argument is kept as a redacted placeholder');
});

test('idempotency key on an ask-mode send: approval_required stores nothing; with the code it delivers once; any later code or none replays the sent answer', async (t) => {
  const r = await rig(t, { mode: 'ask' });
  const d = await draft(r);
  const key = { idempotencyKey: 'send-key-1' };
  const stored = (): number => rows(r.env, 'SELECT COUNT(*) AS n FROM idempotency')[0].n;

  const first = failure(await send(r, d.id, {}, key));
  assert.equal(first.code, 'approval_required');
  assert.equal(stored(), 0, 'a refused call leaves no idempotency row');
  const code = (first.details as { approval_code: string }).approval_code;

  const delivered = await send(r, d.id, { approval_code: code }, { ...ATTEST, ...key });
  assert.ok(delivered.ok, JSON.stringify(delivered));
  assert.equal(r.mail.calls.length, 1);
  assert.equal(stored(), 1);

  const wrong = await send(r, d.id, { approval_code: 'DEADBEEF' }, { ...ATTEST, ...key });
  assert.deepEqual(wrong, delivered, 'the same key with a wrong code replays the stored sent answer');
  const none = await send(r, d.id, {}, key);
  assert.deepEqual(none, delivered, 'the same key with no code replays the stored sent answer');
  assert.equal(r.mail.calls.length, 1, 'no second delivery');
  assert.equal(stored(), 1);
});

test('addresses with a control, format, separator or default-ignorable character are refused at input; a suppression for the plain address blocks every spelling that gets in', async (t) => {
  const r = await rig(t);
  await r.env.ok('suppression add', { address: 'ada@example.com' }, { reason: 'asked to stop' });
  for (const sneaky of ['ada@example.com\u200b', 'ada@exam\u00adple.com', 'ada@example.com\u00a0', 'ada\u0007@example.com', 'ada@example.com\ufe0f', 'a\u034fda@example.com', 'ada@exa\u180bmple.com', 'ada\u3164@example.com']) {
    for (const field of ['to', 'cc', 'bcc']) {
      const e = failure(await r.env.run('email draft', { to: ['ok@x.test'], subject: 's', body_text: 'b', [field]: [sneaky] }));
      assert.equal(e.code, 'validation', `${field} ${JSON.stringify(sneaky)}`);
      assert.match(e.message, /control, invisible or space character/);
    }
    assert.equal(failure(await r.env.run('email record', { to: [sneaky], subject: 's', body_text: 'b' })).code, 'validation');
    assert.equal(failure(await r.env.run('suppression add', { address: sneaky })).code, 'validation');
    assert.equal(failure(await r.env.run('suppression remove', { address: sneaky }, ATTEST)).code, 'validation');
    assert.equal(failure(await r.env.run('person add', { name: 'Ada', email: sneaky })).code, 'validation', `person email ${JSON.stringify(sneaky)}`);
    const domain = sneaky.split('@')[1]!;
    if (domain !== 'example.com') assert.equal(failure(await r.env.run('company add', { name: 'Example', domain })).code, 'validation', `company domain ${JSON.stringify(domain)}`);
  }
  const d = await draft(r, { to: ['ADA@Example.com'] });
  const e = failure(await send(r, d.id));
  assert.deepEqual(e.details, { reason: 'suppressed', addresses: ['ada@example.com'] });
  assert.equal(r.mail.calls.length, 0);
});

test('a disconnect made while a send is in flight stays a disconnect when the send then needs a reauth', async (t) => {
  let env: TestEnv | undefined;
  let acct = '';
  const mail = fakeMail([{ kind: 'failed', message: 'the sign-in is no longer accepted', reauth: true }], {
    onDeliver: () => { mutate(env!, "UPDATE email_accounts SET status = 'disconnected', is_default = 0 WHERE id = ?", acct); },
  });
  const r = await rig(t, { mail });
  env = r.env;
  acct = r.acct;
  const d = await draft(r);
  const e = failure(await send(r, d.id));
  assert.equal(e.code, 'provider_error');
  assert.equal(rows(r.env, 'SELECT status FROM email_accounts WHERE id = ?', acct)[0].status, 'disconnected');
  assert.equal((await r.env.ok('email get', { id: d.id })).status, 'failed');
});

test('do_not_email without a suppression behind it is reachable through commands alone, and still blocks a send', async (t) => {
  const r = await rig(t);
  const person = await r.env.ok('person add', { name: 'Dee', email: 'dee@x.test', do_not_email: true });
  await r.env.ok('person delete', { id: person.id });
  const deleted = (await r.env.ok('audit log', { command: 'person delete', limit: 1 })).items[0].op;
  await r.env.ok('suppression remove', { address: 'dee@x.test' }, ATTEST);
  await r.env.ok('audit revert', { op: deleted }, { reason: 'deleted by mistake' });
  assert.equal(rows(r.env, 'SELECT do_not_email FROM people WHERE id = ?', person.id)[0].do_not_email, 1);
  assert.equal(rows(r.env, 'SELECT * FROM suppressions').length, 0);
  const d = await draft(r, { to: ['dee@x.test'] });
  const e = failure(await send(r, d.id));
  assert.deepEqual(e.details, { reason: 'do_not_email', addresses: ['dee@x.test'] });
  assert.equal(r.mail.calls.length, 0);
});
