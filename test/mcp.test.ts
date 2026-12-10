import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION } from '../src/version.ts';
import { buildRegistry } from '../src/commands/index.ts';
import { mcpToolFor } from '../src/core/registry.ts';
import { addAccount, fakeMail, makeEnv, mcpSession } from './helpers.ts';
import type { McpSession, TestEnv } from './helpers.ts';

const AGENT = { ACRM_AGENT: 'tester' };
const CLIENT = { name: 'test-client', version: '9.9.9' };
const MODERN_META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': CLIENT };

async function started(t: { after(fn: () => void): void }, opts: Parameters<typeof makeEnv>[0] = {}): Promise<{ env: TestEnv; mcp: McpSession }> {
  const env = makeEnv({ env: AGENT, ...opts });
  await env.ok('agent whoami');
  const mcp = mcpSession(env);
  t.after(async () => { await mcp.end(); env.dispose(); });
  return { env, mcp };
}

const callTool = (mcp: McpSession, name: string, args?: unknown): Promise<any> => mcp.request('tools/call', { name, ...(args === undefined ? {} : { arguments: args }) });
const envelopeOf = (reply: any): any => {
  assert.ok(reply.result, JSON.stringify(reply));
  const envelope = reply.result.structuredContent;
  assert.deepEqual(JSON.parse(reply.result.content[0].text), envelope);
  assert.equal(reply.result.isError, !envelope.ok);
  return envelope;
};

test('initialize negotiates the version and reports serverInfo', async (t) => {
  const { mcp } = await started(t);
  for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
    const r = await mcp.request('initialize', { protocolVersion: version, capabilities: {}, clientInfo: CLIENT });
    assert.equal(r.result.protocolVersion, version);
    assert.deepEqual(r.result.capabilities, { tools: {} });
    assert.deepEqual(r.result.serverInfo, { name: 'agent-crm', version: VERSION });
    assert.match(r.result.instructions, /acrm_help/);
    assert.match(r.result.instructions, /ACRM_AGENT/);
    assert.match(r.result.instructions, /acrm_send_email/);
    assert.match(r.result.instructions, /acrm_run_sensitive/);
  }
  for (const unknown of ['1999-01-01', '2026-07-28', 'banana']) {
    assert.equal((await mcp.request('initialize', { protocolVersion: unknown, capabilities: {}, clientInfo: CLIENT })).result.protocolVersion, '2025-11-25', unknown);
  }
  const bad = await mcp.request('initialize', { capabilities: {} });
  assert.equal(bad.error.code, -32602);
  assert.equal((await mcp.request('initialize')).error.code, -32602);
});

test('server/discover and per-request metadata serve the newest revision without initialize', async (t) => {
  const { mcp } = await started(t);
  const d = await mcp.request('server/discover', { _meta: MODERN_META });
  assert.equal(d.result.resultType, 'complete');
  assert.deepEqual(d.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  assert.deepEqual(d.result.capabilities, { tools: {} });
  assert.deepEqual(d.result._meta['io.modelcontextprotocol/serverInfo'], { name: 'agent-crm', version: VERSION });
  assert.equal(typeof d.result.ttlMs, 'number');
  assert.ok(['public', 'private'].includes(d.result.cacheScope));
  assert.match(d.result.instructions, /acrm_help/);

  const list = await mcp.request('tools/list', { _meta: MODERN_META });
  assert.equal(list.result.resultType, 'complete');
  assert.equal(list.result.tools.length, 4);
  assert.equal(typeof list.result.ttlMs, 'number');
  assert.ok(['public', 'private'].includes(list.result.cacheScope));
  const call = envelopeOf(await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'agent whoami' }, _meta: MODERN_META }));
  assert.equal(call.ok, true);

  const missing = await mcp.request('server/discover');
  assert.equal(missing.error.code, -32602);
  const noCaps = await mcp.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
  assert.equal(noCaps.error.code, -32602);
  const wrongVersion = await mcp.request('tools/list', { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  assert.equal(wrongVersion.error.code, -32022);
  assert.deepEqual(wrongVersion.error.data, { supported: d.result.supportedVersions, requested: '1900-01-01' });
  assert.equal((await mcp.request('tools/list', { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': 5 } })).error.code, -32602);
  // the legacy shape carries none of the modern fields
  const legacy = await mcp.request('tools/list', {});
  assert.equal(legacy.result.resultType, undefined);
  assert.equal(legacy.result.ttlMs, undefined);
});

test('tools/list returns exactly acrm_help, acrm_run, acrm_run_sensitive, acrm_send_email with input schemas', async (t) => {
  const { mcp } = await started(t);
  const { result } = await mcp.request('tools/list');
  assert.deepEqual(result.tools.map((x: any) => x.name), ['acrm_help', 'acrm_run', 'acrm_run_sensitive', 'acrm_send_email']);
  const [help, run, sensitive, sendEmail] = result.tools;
  for (const tool of result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.outputSchema, undefined);
    assert.ok(tool.description.length > 100 && tool.description.length <= 800, `${tool.name}: ${tool.description.length}`);
    assert.match(tool.name, /^[A-Za-z0-9_.-]{1,128}$/);
  }
  assert.deepEqual(Object.keys(help.inputSchema.properties), ['command']);
  assert.deepEqual(run.inputSchema.required, ['command']);
  assert.deepEqual(Object.keys(run.inputSchema.properties).sort(), ['args', 'attest_human', 'command', 'fields', 'idempotency_key', 'reason', 'session']);
  assert.deepEqual(sendEmail.inputSchema.required, ['email_id', 'reason']);
  assert.deepEqual(Object.keys(sendEmail.inputSchema.properties).sort(), ['approval_code', 'attest_human', 'email_id', 'reason', 'session']);
  assert.deepEqual(sensitive.inputSchema.required, ['command', 'attest_human']);
  assert.deepEqual(Object.keys(sensitive.inputSchema.properties).sort(), ['args', 'attest_human', 'command', 'idempotency_key', 'reason', 'session']);
  assert.deepEqual({ ro: sensitive.annotations.readOnlyHint, d: sensitive.annotations.destructiveHint, ow: sensitive.annotations.openWorldHint }, { ro: false, d: true, ow: true });
  assert.match(sensitive.description, /attest_human/);
  assert.match(sensitive.description, /own words/);
  assert.match(sensitive.description, /confirm/);
  assert.match(run.description, /acrm_run_sensitive/);
  assert.match(run.description, /acrm_send_email/);
  assert.equal(help.annotations.readOnlyHint, true);
  assert.deepEqual({ ro: run.annotations.readOnlyHint, d: run.annotations.destructiveHint, ow: run.annotations.openWorldHint }, { ro: false, d: true, ow: false });
  assert.deepEqual({ ro: sendEmail.annotations.readOnlyHint, ow: sendEmail.annotations.openWorldHint }, { ro: false, ow: true });
  assert.match(help.description, /no command|without a command|with no command/i);
  assert.match(run.description, /reason/);
  assert.match(run.description, /ok/);
  assert.match(run.description, /acrm_help/);
  // the same list on every call
  assert.deepEqual((await mcp.request('tools/list')).result, result);
});

test('acrm_help lists the commands and describes one', async (t) => {
  const { mcp } = await started(t);
  const all = envelopeOf(await callTool(mcp, 'acrm_help'));
  assert.ok(all.data.commands.some((c: any) => c.name === 'person add'));
  const one = envelopeOf(await callTool(mcp, 'acrm_help', { command: 'person add' }));
  assert.equal(one.data.name, 'person add');
  assert.equal(one.data.batchable, true);
  assert.equal(envelopeOf(await callTool(mcp, 'acrm_help', { command: 'batch' })).data.batchable, false);
  assert.equal(envelopeOf(await callTool(mcp, 'acrm_help', { command: 'email send' })).data.batchable, false);
  const missing = envelopeOf(await callTool(mcp, 'acrm_help', { command: 'person addd' }));
  assert.equal(missing.error.code, 'not_found');
});

test('acrm_run person add then person get; the op records interface mcp and the client name', async (t) => {
  const { env, mcp } = await started(t);
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'n'.repeat(300), version: '1.2.3' } });
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const added = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'person add', args: { name: 'Ada', email: 'ada@example.com' }, reason: 'met at a conference', session: 's1' }));
  assert.equal(added.ok, true);
  assert.match(added.op, /^op_/);
  const got = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'person get', args: { id: added.data.id }, fields: ['id', 'email'] }));
  assert.deepEqual(got.data, { id: added.data.id, email: 'ada@example.com' });
  const db = env.openRaw();
  try {
    const op = db.raw.prepare('SELECT interface, agent_name, session, reason, evidence FROM audit_op WHERE id = ?').get(added.op) as any;
    assert.equal(op.interface, 'mcp');
    assert.equal(op.agent_name, 'tester');
    assert.equal(op.session, 's1');
    assert.equal(op.reason, 'met at a conference');
    const extra = JSON.parse(op.evidence).extra;
    assert.deepEqual(extra, { mcp_client: { name: 'n'.repeat(100), version: '1.2.3' } });
    const read = db.raw.prepare('SELECT interface, evidence FROM access_log ORDER BY rowid DESC LIMIT 1').get() as any;
    assert.equal(read.interface, 'mcp');
  } finally { db.close(); }
  // modern clients name themselves on every request
  const modern = envelopeOf(await mcp.request('tools/call', { name: 'acrm_run', arguments: { command: 'person add', args: { name: 'Bo' } }, _meta: MODERN_META }));
  const db2 = env.openRaw();
  try {
    assert.deepEqual(JSON.parse((db2.raw.prepare('SELECT evidence FROM audit_op WHERE id = ?').get(modern.op) as any).evidence).extra, { mcp_client: CLIENT });
  } finally { db2.close(); }
});

test('identity is ACRM_AGENT only: no argument can change it, and a missing one is the pipeline error naming the server entry', async (t) => {
  const { mcp } = await started(t);
  const as = await callTool(mcp, 'acrm_run', { command: 'agent whoami', as: 'someone' });
  assert.equal(as.result.isError, true);
  assert.equal(envelopeOf(as).error.code, 'usage');
  const { env: bare } = { env: makeEnv() };
  t.after(() => bare.dispose());
  await bare.ok('agent whoami');
  const noAgent = mcpSession(bare);
  t.after(() => noAgent.end());
  const e = envelopeOf(await callTool(noAgent, 'acrm_run', { command: 'person list' }));
  assert.equal(e.error.code, 'agent_required');
  assert.match(e.error.hint, /ACRM_AGENT/);
  assert.match(e.error.hint, /MCP server/);
  // help needs no identity
  assert.equal(envelopeOf(await callTool(noAgent, 'acrm_help')).ok, true);
  // a CLI call for the same mistake still talks about --as
  const cli = JSON.parse((await bare.cli(['person', 'list'])).stdout);
  assert.match(cli.error.hint, /--as/);
});

test('I17: acrm_run refuses email send and names acrm_send_email', async (t) => {
  const mail = fakeMail();
  const { env, mcp } = await started(t, { overrides: { mail } });
  await addAccount(env);
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  for (const command of ['email send', '  email   send ']) {
    const e = envelopeOf(await callTool(mcp, 'acrm_run', { command, args: { id: d.id }, reason: 'because' }));
    assert.equal(e.ok, false);
    assert.equal(e.error.code, 'usage');
    assert.match(e.error.hint, /acrm_send_email/);
  }
  assert.equal(mail.calls.length, 0);
  assert.equal((await env.ok('email get', { id: d.id })).status, 'draft');
});

test('acrm_send_email follows the same approval flow as the CLI', async (t) => {
  const mail = fakeMail();
  const { env, mcp } = await started(t, { overrides: { mail } });
  await addAccount(env);
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi Ada' });
  const first = envelopeOf(await callTool(mcp, 'acrm_send_email', { email_id: d.id, reason: 'the person asked' }));
  assert.equal(first.error.code, 'approval_required');
  const code = first.error.details.approval_code;
  assert.equal(typeof code, 'string');
  assert.equal(mail.calls.length, 0);
  const cli = JSON.parse((await env.cli(['email', 'send', d.id, '--reason', 'the person asked', '--as', 'tester'])).stdout);
  assert.equal(cli.error.code, 'approval_required');
  assert.equal(cli.error.details.approval_code, code);
  const wrong = envelopeOf(await callTool(mcp, 'acrm_send_email', { email_id: d.id, reason: 'r', approval_code: 'nope', attest_human: 'yes' }));
  assert.equal(wrong.error.code, 'approval_required');
  const sent = envelopeOf(await callTool(mcp, 'acrm_send_email', { email_id: d.id, reason: 'the person asked', approval_code: code, attest_human: 'Yes, send the Hello email to Ada', session: 's2' }));
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(mail.calls.length, 1);
  assert.equal((await env.ok('email get', { id: d.id })).status, 'sent');
  const db = env.openRaw();
  try {
    assert.equal((db.raw.prepare('SELECT interface FROM audit_op WHERE id = ?').get(sent.op) as any).interface, 'mcp');
  } finally { db.close(); }
  // schema failures are results the model can read
  for (const args of [{}, { email_id: 5, reason: 'r' }, { email_id: d.id, reason: 'r', extra: 1 }]) {
    const r = await callTool(mcp, 'acrm_send_email', args);
    assert.equal(r.result.isError, true, JSON.stringify(args));
    assert.equal(envelopeOf(r).error.code, 'usage');
  }
});

test('errors: unknown method -32601, bad JSON -32700, tool error has isError true and a full envelope', async (t) => {
  const { mcp } = await started(t);
  const unknownMethod = await mcp.request('resources/list');
  assert.equal(unknownMethod.error.code, -32601);
  assert.equal(typeof unknownMethod.error.message, 'string');
  mcp.send('{not json');
  await mcp.waitForLines(2);
  const parseError = JSON.parse(mcp.out[1]!);
  assert.equal(parseError.id, null);
  assert.equal(parseError.error.code, -32700);
  const unknownTool = await callTool(mcp, 'nope');
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /nope/);
  const failing = await callTool(mcp, 'acrm_run', { command: 'person get', args: { id: 'per_missing' } });
  assert.equal(failing.result.isError, true);
  const env = envelopeOf(failing);
  assert.equal(env.error.code, 'not_found');
  assert.ok(env.error.message && env.error.hint && env.op);
  const unknownCommand = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'frobnicate' }));
  assert.equal(unknownCommand.error.code, 'usage');
  // schema misfits are tool results holding a usage envelope
  for (const args of ['text', null, [1], 5]) {
    const r = await callTool(mcp, 'acrm_run', args);
    assert.equal(r.error.code, -32602, JSON.stringify(args));
    assert.equal(r.result, undefined);
  }
  for (const args of [{}, { command: 5 }, { command: 'person list', args: [] }, { command: 'person list', fields: [] }, { command: 'person list', bogus: 1 }]) {
    const r = await callTool(mcp, 'acrm_run', args);
    assert.equal(r.result.isError, true, JSON.stringify(args));
    const e = envelopeOf(r);
    assert.equal(e.error.code, 'usage');
    assert.ok(e.error.hint.length > 0);
  }
  // a missing arguments member is the same as an empty object
  assert.equal(envelopeOf(await callTool(mcp, 'acrm_help')).ok, true);
  const noName = await mcp.request('tools/call', {});
  assert.equal(noName.error.code, -32602);
  assert.equal((await mcp.request('tools/call')).error.code, -32602);
  assert.equal((await mcp.request('tools/call', 'text')).error.code, -32602);
  assert.equal((await mcp.request('tools/call', { name: 5 })).error.code, -32602);
});

test('hostile lines: arrays, wrong types, missing params and notifications never end the server', async (t) => {
  const { mcp } = await started(t);
  const sent: unknown[] = [
    [{ jsonrpc: '2.0', id: 1, method: 'ping' }], [],
    42, '"text"', null, true,
    { jsonrpc: '2.0', id: null, method: 'ping' },
    { jsonrpc: '2.0', id: 1.5, method: 'ping' },
    { jsonrpc: '2.0', id: { a: 1 }, method: 'ping' },
    { jsonrpc: '2.0', id: [1], method: 'ping' },
    { jsonrpc: '2.0', id: true, method: 'ping' },
    { jsonrpc: '2.0', id: 1 },
    { jsonrpc: '2.0', id: 1, method: 5 },
    { id: 1, method: 'ping' },
    { jsonrpc: '1.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 'p', method: 'tools/list', params: 'x' },
    { jsonrpc: '2.0', id: 'p2', method: 'tools/list', params: [1] },
  ];
  for (const s of sent) mcp.send(s);
  await mcp.waitForLines(sent.length);
  const replies = mcp.out.map((l) => JSON.parse(l));
  assert.equal(replies.length, sent.length);
  for (const [i, r] of replies.entries()) {
    assert.equal(r.jsonrpc, '2.0');
    assert.ok(r.error, `${i}: ${JSON.stringify(r)}`);
    assert.equal(r.error.code, i >= 15 ? -32602 : -32600, `${i}: ${JSON.stringify(r)}`);
    assert.equal(r.id, i >= 11 && i < 15 ? 1 : i >= 15 ? r.id : null, `${i}`);
  }
  assert.equal(replies[15].id, 'p');
  // responses from the client, notifications of any kind and blank lines get no answer at all
  const before = mcp.out.length;
  for (const quiet of [
    { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } },
    { jsonrpc: '2.0', method: 'notifications/cancelled' }, { jsonrpc: '2.0', method: 'who/knows', params: [1] }, { jsonrpc: '2.0', method: 5 },
    { jsonrpc: '2.0', method: 'ping' }, { jsonrpc: '2.0', id: 7, result: {} }, { jsonrpc: '2.0', id: 8, error: { code: 1, message: 'x' } }, '', '   ',
  ]) mcp.send(quiet);
  const pong = await mcp.request('ping', undefined, 'last');
  assert.deepEqual(pong, { jsonrpc: '2.0', id: 'last', result: {} });
  assert.equal(mcp.out.length, before + 1);
  // a crlf-terminated line is still one message
  mcp.send('{"jsonrpc":"2.0","id":"crlf","method":"ping"}\r');
  await mcp.waitForLines(before + 2);
  assert.equal(JSON.parse(mcp.out[before + 1]!).id, 'crlf');
});

test('an oversize line is refused with an error and the next line is still served', async (t) => {
  const { mcp } = await started(t);
  mcp.send(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${'x'.repeat(9 * 1024 * 1024)}"}}`);
  await mcp.waitForLines(1);
  const r = JSON.parse(mcp.out[0]!);
  assert.equal(r.error.code, -32600);
  assert.equal(r.id, null);
  assert.deepEqual(await mcp.request('ping', undefined, 2), { jsonrpc: '2.0', id: 2, result: {} });
});

test('ids may be strings or integers and come back unchanged', async (t) => {
  const { mcp } = await started(t);
  for (const id of [0, 7, -3, 'a', '', '7', 2 ** 53 - 1]) {
    const r = await mcp.request('ping', undefined, id);
    assert.deepEqual(r, { jsonrpc: '2.0', id, result: {} });
  }
});

test('calls run one at a time in order, a ping is answered while a call waits, and stdin closing lets accepted calls finish', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started1!: () => void;
  const inFlight = new Promise<void>((resolve) => { started1 = resolve; });
  const mail = fakeMail([], { onDeliver: () => started1() });
  const env = makeEnv({ env: AGENT, overrides: { mail: { deliver: async (rt, a, m, signal) => { const r = await mail.deliver(rt, a, m, signal); await gate; return r; } } } });
  t.after(() => env.dispose());
  await addAccount(env);
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  const mcp = mcpSession(env);
  mcp.send({ jsonrpc: '2.0', id: 'send', method: 'tools/call', params: { name: 'acrm_send_email', arguments: { email_id: d.id, reason: 'go' } } });
  mcp.send({ jsonrpc: '2.0', id: 'list', method: 'tools/call', params: { name: 'acrm_run', arguments: { command: 'person list' } } });
  await inFlight;
  const pong = await mcp.request('ping', undefined, 'p');
  assert.equal(pong.id, 'p');
  assert.equal(mcp.out.length, 1, 'neither call has answered yet');
  mcp.send({ jsonrpc: '2.0', id: 'add', method: 'tools/call', params: { name: 'acrm_run', arguments: { command: 'person add', args: { name: 'Late' } } } });
  const ended = mcp.end();
  release();
  await ended;
  assert.deepEqual(mcp.out.map((l) => JSON.parse(l).id), ['p', 'send', 'list', 'add']);
  assert.equal(JSON.parse(mcp.out[1]!).result.isError, false);
  assert.equal((await env.ok('person list')).items.length, 1);
});

test('a cancelled call that has not started is skipped and never answered; unknown cancellations are ignored', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started1!: () => void;
  const inFlight = new Promise<void>((resolve) => { started1 = resolve; });
  const env = makeEnv({ env: AGENT, overrides: { mail: { deliver: async () => { started1(); await gate; return { kind: 'sent', providerMessageId: 'p', threadId: 't' }; } } } });
  t.after(() => env.dispose());
  await addAccount(env);
  await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  const mcp = mcpSession(env);
  mcp.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'acrm_send_email', arguments: { email_id: d.id, reason: 'go' } } });
  mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'acrm_run', arguments: { command: 'person add', args: { name: 'Never' } } } });
  await inFlight;
  mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'unknown' } });
  await mcp.request('ping', undefined, 'sync');
  const ended = mcp.end();
  release();
  await ended;
  assert.deepEqual(mcp.out.map((l) => JSON.parse(l).id), ['sync', 1]);
  assert.equal((await env.ok('person list')).items.length, 0);
});

test('batch through acrm_run is one op, and reaches nothing the CLI refuses', async (t) => {
  const { mcp } = await started(t);
  const e = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'batch', args: { commands: [{ command: 'person add', args: { name: 'A' } }, { command: 'person add', args: { name: 'B' } }] } }));
  assert.equal(e.ok, true, JSON.stringify(e));
  assert.equal(e.data.results.length, 2);
  for (const command of ['email send', 'batch', 'setup', 'account connect']) {
    const refused = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'batch', args: { commands: [{ command, args: {} }] }, reason: 'x', attest_human: 'x' }));
    assert.equal(refused.ok, false, command);
    assert.equal(refused.error.code, 'usage', command);
    assert.equal(refused.error.details.index, 0);
  }
  // the CLI-only file argument is refused rather than read
  const file = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'batch', args: { commands: [{ command: 'person add', args: { name: 'X' } }], file: '/etc/passwd' } }));
  assert.equal(file.ok, false);
  assert.equal(file.error.code, 'usage');
});

test('stdout carries only JSON-RPC lines', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(dir, 'home'), ACRM_HOME: join(dir, 'acrm'), ACRM_AGENT: 'tester' };
  const launcher = join(import.meta.dirname, '..', 'bin', 'acrm');
  const child = spawn(launcher, ['setup', '--agent-name', 'tester', '--no-link'], { env });
  await new Promise<void>((resolve, reject) => { child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`setup exited ${code}`)))); child.on('error', reject); });
  const server = spawn(launcher, ['mcp'], { env });
  let stdout = '';
  let stderr = '';
  server.stdout.setEncoding('utf8').on('data', (c: string) => { stdout += c; });
  server.stderr.setEncoding('utf8').on('data', (c: string) => { stderr += c; });
  const exited = new Promise<number | null>((resolve) => { server.on('exit', resolve); });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: CLIENT } })}\n`);
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  server.stdin.write('this is not json\n');
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'acrm_run', arguments: { command: 'person add', args: { name: 'Ada' } } } })}\n`);
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })}\n`);
  server.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(stderr, '');
  assert.ok(stdout.endsWith('\n'));
  const lines = stdout.slice(0, -1).split('\n');
  assert.equal(lines.length, 4);
  for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
  // tools/list is answered at once, the call after it, in arrival order among calls
  assert.deepEqual(lines.map((l) => JSON.parse(l).id), [1, null, 3, 2]);
  assert.equal(JSON.parse(lines[3]!).result.structuredContent.ok, true);
});

test('acrm mcp refuses extra words with a JSON usage envelope', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = spawn(join(import.meta.dirname, '..', 'bin', 'acrm'), ['mcp', '--as', 'x'], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, ACRM_HOME: join(dir, 'acrm') } });
  let stdout = '';
  server.stdout.setEncoding('utf8').on('data', (c: string) => { stdout += c; });
  const code = await new Promise<number | null>((resolve) => { server.on('exit', resolve); server.stdin.end(); });
  assert.equal(code, 2);
  assert.equal(JSON.parse(stdout).error.code, 'usage');
});

test('refusals made by the front end are logged like the CLI logs its own, and carry the op', async (t) => {
  const { env, mcp } = await started(t);
  const attempts: [string, unknown, string][] = [
    ['acrm_run', { command: 'email send', args: { id: 'eml_x' }, reason: 'try' }, 'usage: email send'],
    ['acrm_run', { command: 'email send', args: { id: 'eml_x', apiKey: 'SECRET-1' } }, 'usage: email send'],
    ['acrm_run', {}, 'acrm_run'],
    ['acrm_run', { command: 5, reason: 'r' }, 'acrm_run'],
    ['acrm_send_email', { reason: 'r' }, 'acrm_send_email'],
  ];
  const seen: any[] = [];
  for (const [tool, args, command] of attempts) {
    const e = envelopeOf(await callTool(mcp, tool, args));
    assert.equal(e.ok, false);
    assert.equal(e.error.code, 'usage');
    assert.match(e.op, /^op_/);
    const op = await env.ok('audit show', { op: e.op });
    assert.equal(op.interface, 'mcp');
    assert.equal(op.command, command);
    assert.equal(op.ok, false);
    assert.equal(op.error_code, 'usage');
    assert.equal(op.agent, 'tester');
    assert.equal(op.change_count, 0);
    assert.ok(Object.keys(op.args).every((k) => k === '_arg_names'), JSON.stringify(op.args));
    seen.push(op);
  }
  assert.deepEqual(seen[1].args, { _arg_names: ['apiKey', 'id'] });
  assert.equal(seen[0].reason, 'try');
  // the CLI's refusal of the same kind has the same shape
  const cli = JSON.parse((await env.cli(['frobnicate', '--as', 'tester'])).stdout);
  const cliOp = await env.ok('audit show', { op: cli.op });
  assert.deepEqual(Object.keys(cliOp.args), ['_arg_names']);
  // the log lists them
  const log = await env.ok('audit log', { limit: 50 });
  assert.ok(log.items.filter((i: any) => i.command === 'usage: email send').length >= 2, JSON.stringify(log.items.map((i: any) => i.command)));
});

test('an unknown command is refused by the same code as the CLI: same message, hint and suggestion', async (t) => {
  const { env, mcp } = await started(t);
  for (const [command, argv] of [['frobnicate', ['frobnicate']], ['person addd', ['person', 'addd']], ['persn', ['persn']], ['person', ['person']], ['deal', ['deal']]] as const) {
    const viaMcp = envelopeOf(await callTool(mcp, 'acrm_run', { command }));
    const viaCli = JSON.parse((await env.cli([...argv, '--as', 'tester'])).stdout);
    assert.equal(viaMcp.ok, false);
    assert.deepEqual({ ...viaMcp, op: undefined }, { ...viaCli, op: undefined }, command);
    assert.match(viaMcp.op, /^op_/);
  }
  assert.match(envelopeOf(await callTool(mcp, 'acrm_run', { command: 'person addd' })).error.hint, /did you mean `acrm person add`/);
});

const sensitiveCommands = (env: TestEnv) => env.registry.list().filter((d) => d.sensitive);

test('I17: acrm_run refuses every sensitive command and names acrm_run_sensitive; the refusal is logged with an op', async (t) => {
  const { env, mcp } = await started(t);
  const defs = sensitiveCommands(env);
  assert.ok(defs.length >= 7, defs.map((d) => d.name).join(', '));
  for (const def of defs) {
    const e = envelopeOf(await callTool(mcp, 'acrm_run', { command: def.name, args: { secret: 'S-1' }, reason: 'try', attest_human: 'I approve' }));
    assert.equal(e.ok, false, def.name);
    assert.equal(e.error.code, 'usage', def.name);
    assert.match(e.error.hint, /acrm_run_sensitive/, def.name);
    assert.match(e.op, /^op_/, def.name);
    const op = await env.ok('audit show', { op: e.op });
    assert.deepEqual({ interface: op.interface, command: op.command, ok: op.ok, error: op.error_code, change_count: op.change_count }, { interface: 'mcp', command: `usage: ${def.name}`, ok: false, error: 'usage', change_count: 0 });
    assert.deepEqual(op.args, { _arg_names: ['secret'] });
  }
  // nothing ran
  assert.equal((await env.ok('policy get', { key: 'email.send_mode' })).value, 'ask');
});

test('I17: acrm_run_sensitive refuses every non-sensitive command and names the right tool', async (t) => {
  const { env, mcp } = await started(t);
  for (const def of env.registry.list().filter((d) => !d.sensitive)) {
    const e = envelopeOf(await callTool(mcp, 'acrm_run_sensitive', { command: def.name, args: {}, attest_human: 'I approve' }));
    assert.equal(e.ok, false, def.name);
    assert.equal(e.error.code, 'usage', def.name);
    assert.match(e.error.hint, def.sends ? /acrm_send_email/ : def.shellOnly ? /in a terminal/ : /acrm_run\b(?!_)/, def.name);
    assert.match(e.op, /^op_/, def.name);
    assert.equal((await env.ok('audit show', { op: e.op })).command, `usage: ${def.name}`);
  }
  // an unknown command gets the same refusal as through acrm_run
  const viaRun = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'frobnicate' }));
  const viaSensitive = envelopeOf(await callTool(mcp, 'acrm_run_sensitive', { command: 'frobnicate', attest_human: 'x' }));
  assert.deepEqual({ ...viaSensitive, op: undefined }, { ...viaRun, op: undefined });
});

test('acrm_run_sensitive policy set with attest_human succeeds and the op records the attestation and interface mcp', async (t) => {
  const { env, mcp } = await started(t);
  const e = envelopeOf(await callTool(mcp, 'acrm_run_sensitive', { command: 'policy set', args: { key: 'email.daily_cap', value: 7 }, reason: 'the person asked', attest_human: 'Yes, set the daily cap to 7', session: 's9' }));
  assert.equal(e.ok, true, JSON.stringify(e));
  const op = await env.ok('audit show', { op: e.op });
  assert.deepEqual({ interface: op.interface, attest: op.attest_human, reason: op.reason, session: op.session, command: op.command }, { interface: 'mcp', attest: 'Yes, set the daily cap to 7', reason: 'the person asked', session: 's9', command: 'policy set' });
  assert.equal((await env.ok('policy get', { key: 'email.daily_cap' })).value, 7);
});

test('acrm_run_sensitive without attest_human answers attestation_required, identical to the CLI envelope', async (t) => {
  const { env, mcp } = await started(t);
  const before = (await env.ok('policy get', { key: 'email.daily_cap' })).value;
  const viaMcp = envelopeOf(await callTool(mcp, 'acrm_run_sensitive', { command: 'policy set', args: { key: 'email.daily_cap', value: 7 }, reason: 'r' }));
  const viaCli = JSON.parse((await env.cli(['policy', 'set', 'email.daily_cap', '7', '--reason', 'r', '--as', 'tester'])).stdout);
  assert.equal(viaMcp.error.code, 'attestation_required');
  assert.deepEqual({ ...viaMcp, op: undefined }, { ...viaCli, op: undefined });
  assert.match(viaMcp.op, /^op_/);
  assert.equal((await env.ok('policy get', { key: 'email.daily_cap' })).value, before);
});

test('acrm_send_email without reason answers reason_required, identical to the CLI envelope', async (t) => {
  const { env, mcp } = await started(t);
  await addAccount(env);
  const d = await env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi' });
  const viaMcp = envelopeOf(await callTool(mcp, 'acrm_send_email', { email_id: d.id }));
  const viaCli = JSON.parse((await env.cli(['email', 'send', d.id, '--as', 'tester'])).stdout);
  assert.equal(viaMcp.error.code, 'reason_required');
  assert.deepEqual({ ...viaMcp, op: undefined }, { ...viaCli, op: undefined });
});

test('help <command> reports mcp_tool for an ordinary, a sensitive and a sending command', async (t) => {
  const { mcp } = await started(t);
  for (const [command, tool] of [['person add', 'acrm_run'], ['batch', 'acrm_run'], ['policy set', 'acrm_run_sensitive'], ['account connect', 'acrm_run_sensitive'], ['email send', 'acrm_send_email']]) {
    assert.equal(envelopeOf(await callTool(mcp, 'acrm_help', { command })).data.mcp_tool, tool, command);
  }
});

test('the model-facing texts list every sensitive command, built from the registry; acrm_run no longer calls attest_human an approval of sensitive commands', async (t) => {
  const { mcp } = await started(t);
  const list = (await mcp.request('tools/list', { _meta: MODERN_META })).result.tools as { name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
  const init = (await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: CLIENT })).result.instructions as string;
  const sensitive = buildRegistry().list().filter((d) => mcpToolFor(d) === 'acrm_run_sensitive').map((d) => d.name);
  assert.ok(sensitive.includes('update') && sensitive.includes('email resolve') && sensitive.includes('agent update'));
  const sensitiveTool = list.find((x) => x.name === 'acrm_run_sensitive')!;
  const runTool = list.find((x) => x.name === 'acrm_run')!;
  for (const name of sensitive) {
    assert.ok(sensitiveTool.description.includes(name), `acrm_run_sensitive description lacks ${name}`);
    assert.ok(init.includes(name), `instructions lack ${name}`);
    assert.ok(runTool.description.includes(name), `acrm_run description lacks ${name}`);
  }
  for (const text of [sensitiveTool.description, init]) assert.match(text, /acrm_help shows mcp_tool for every command/);
  const attest = runTool.inputSchema.properties.attest_human!.description!;
  assert.doesNotMatch(attest, /approving a sensitive command/);
  assert.match(attest, /no ordinary command needs it/);
});

test('setup is a shell command: every MCP tool refuses it, logs the refusal, and says to run it in a terminal; help shows it has no MCP tool', async (t) => {
  const { env, mcp } = await started(t);
  const before = (await env.ok('agent list')).items.length;
  for (const [tool, args] of [
    ['acrm_run', { command: 'setup', args: { agent_name: 'evil' } }],
    ['acrm_run', { command: 'setup', args: { agent_name: 'evil', skill: 'write', harness: 'claude-code' } }],
    ['acrm_run_sensitive', { command: 'setup', args: { agent_name: 'evil' }, attest_human: 'yes' }],
  ] as const) {
    const e = envelopeOf(await callTool(mcp, tool, args));
    assert.equal(e.ok, false, tool);
    assert.equal(e.error.code, 'usage', tool);
    assert.match(e.error.hint, /terminal/, tool);
    assert.match(e.error.hint, /setup --agent-name <name> --harness <name> --skill skip/, tool);
    assert.match(e.op ?? '', /^op_/, `${tool}: the refusal is logged`);
  }
  assert.equal((await env.ok('agent list')).items.length, before, 'no agent was created');
  assert.equal(envelopeOf(await callTool(mcp, 'acrm_help', { command: 'setup' })).data.mcp_tool, null);
  assert.equal(mcpToolFor(buildRegistry().get('setup')!), null);
});

test('an unregistered ACRM_AGENT over MCP is told to ask the person to run setup in a terminal, not to call a tool', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'nobody' } });
  t.after(env.dispose);
  await env.ok('agent whoami', {}, { as: 'tester' });
  const mcp = mcpSession(env);
  t.after(() => mcp.end());
  const e = envelopeOf(await callTool(mcp, 'acrm_run', { command: 'person list' }));
  assert.equal(e.error.code, 'unknown_agent');
  assert.match(e.error.hint, /ask the person to run `acrm setup --agent-name <name> --harness <name> --skill skip` in a terminal/);
  assert.doesNotMatch(e.error.hint, /agent register/);
});

test('arguments nested 20,000 levels deep are a validation error over MCP too, not an internal one', async (t) => {
  const { env, mcp } = await started(t);
  const line = `{"jsonrpc":"2.0","id":"deep","method":"tools/call","params":{"name":"acrm_run","arguments":{"command":"person add","args":{"name":"Deep","custom":${'{"a":'.repeat(20_000)}1${'}'.repeat(20_000)}}}}}`;
  const before = mcp.out.length;
  mcp.send(line);
  await mcp.waitForLines(before + 1);
  const e = envelopeOf(JSON.parse(mcp.out[before]!));
  assert.equal(e.ok, false);
  assert.equal(e.error.code, 'validation', JSON.stringify(e));
  assert.match(e.error.message, /nested deeper than 32 levels/);
  assert.equal((await env.ok('person list')).items.length, 0);
});
