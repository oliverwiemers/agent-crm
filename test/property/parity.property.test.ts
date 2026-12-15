import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import fc from 'fast-check';
import { buildRegistry } from '../../src/commands/index.ts';
import { mcpToolFor } from '../../src/core/registry.ts';
import type { Envelope, Globals } from '../../src/core/types.ts';
import { addAccount, fakeMail, makeEnv, mcpSession } from '../helpers.ts';
import type { McpSession, TestEnv } from '../helpers.ts';
import { MAX_ACTIONS, RUNS, actionArb, runCalls, transcriptOf } from './arbitraries.ts';

const registry = buildRegistry();

/** The call as a command line: the command words, then `--json -` for every argument and the global flags. */
function argvFor(command: string, globals: Globals): string[] {
  const argv = [...command.split(' '), '--json', '-'];
  if (globals.as !== undefined) argv.push('--as', globals.as);
  if (globals.reason !== undefined) argv.push('--reason', globals.reason);
  if (globals.session !== undefined) argv.push('--session', globals.session);
  if (globals.idempotencyKey !== undefined) argv.push('--idempotency-key', globals.idempotencyKey);
  if (globals.attestHuman !== undefined) argv.push('--attest-human', globals.attestHuman);
  return argv;
}

/** MCP servers, one per agent name: identity is the server's environment, as in a real install. */
function mcpFor(env: TestEnv): { call(command: string, args: Record<string, unknown>, globals: Globals): Promise<Envelope>; end(): Promise<void> } {
  const sessions = new Map<string, McpSession>();
  const sessionFor = (agent: string): McpSession => {
    let s = sessions.get(agent);
    if (!s) {
      s = mcpSession({ ...env, rt: { ...env.rt, env: { ...env.rt.env, ACRM_AGENT: agent } } });
      sessions.set(agent, s);
    }
    return s;
  };
  let id = 1;
  return {
    async call(command, args, globals) {
      const s = sessionFor(globals.as ?? 'tester');
      const def = registry.get(command);
      const reply = await s.request('tools/call', {
        name: def === undefined ? 'acrm_run' : mcpToolFor(def) ?? 'acrm_run',
        arguments: {
          command, args,
          ...(globals.reason !== undefined ? { reason: globals.reason } : {}), ...(globals.session !== undefined ? { session: globals.session } : {}),
          ...(globals.idempotencyKey !== undefined ? { idempotency_key: globals.idempotencyKey } : {}), ...(globals.attestHuman !== undefined ? { attest_human: globals.attestHuman } : {}),
        },
      }, id++);
      assert.ok(reply.result, JSON.stringify(reply));
      return reply.result.structuredContent as Envelope;
    },
    async end() { for (const s of sessions.values()) await s.end(); },
  };
}

test('I12: for any action sequence, the CLI and MCP produce identical envelopes in two fresh identical environments', async () => {
  const known = fc.array(actionArb, { maxLength: MAX_ACTIONS, size: 'max' });
  await fc.assert(fc.asyncProperty(known, async (actions) => {
    const cliEnv = makeEnv();
    const mcpEnv = makeEnv();
    const mcp = mcpFor(mcpEnv);
    try {
      const viaCli = await runCalls(cliEnv, actions, {
        run: async (command, args, globals) => {
          const r = await cliEnv.cli(argvFor(command, { as: 'tester', ...globals }), JSON.stringify(args));
          return JSON.parse(r.stdout) as Envelope;
        },
      });
      const viaMcp = await runCalls(mcpEnv, actions, { run: (command, args, globals) => mcp.call(command, args, globals) });
      assert.equal(viaCli.length, viaMcp.length);
      // only a sensitive command or a send may ask for an attestation: no other handler raises attestation_required
      for (const c of viaCli) {
        const def = registry.get(c.command);
        if (def === undefined || def.sensitive || def.sends || c.envelope.ok) continue;
        assert.notEqual(c.envelope.error.code, 'attestation_required', `${c.command} ${JSON.stringify(c.args)} ${JSON.stringify(c.globals)}`);
      }
      // Each environment lives in its own temporary folder, and a few answers name a file in it (a key file): compare with that folder masked.
      const masked = (env: TestEnv, envelope: Envelope): unknown => JSON.parse(JSON.stringify(envelope).replaceAll(realpathSync(dirname(env.home)), '<env>'));
      for (const [i, c] of viaCli.entries()) {
        assert.deepEqual(masked(mcpEnv, viaMcp[i]!.envelope), masked(cliEnv, c.envelope), `call ${i}: ${c.command} ${JSON.stringify(c.args)} ${JSON.stringify(c.globals)}`);
      }
    } catch (e) {
      if (e instanceof Error) e.message += `\nCLI sequence:\n${transcriptOf(cliEnv)}`;
      throw e;
    } finally {
      await mcp.end();
      cliEnv.dispose();
      mcpEnv.dispose();
    }
  }), { numRuns: RUNS });
});

test('I12: every registry command is reachable by exactly one of the three running tools, decided by mcp_tool; a shell-only command by none', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'tester' } });
  t.after(env.dispose);
  await env.ok('agent whoami');
  const mcp = mcpSession(env);
  t.after(() => mcp.end());
  let id = 1;
  const callTool = async (name: string, args: unknown): Promise<Envelope> => {
    const reply = await mcp.request('tools/call', { name, arguments: args }, id++);
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result.structuredContent as Envelope;
  };
  const argsFor = (tool: string, command: string): Record<string, unknown> => (tool === 'acrm_send_email'
    ? { email_id: 'eml_missing', reason: 'probe' }
    : tool === 'acrm_run_sensitive' ? { command, args: {}, attest_human: 'probe' } : { command, args: {} });
  const RUNNING = ['acrm_run', 'acrm_run_sensitive', 'acrm_send_email'];
  for (const def of registry.list()) {
    const described = await callTool('acrm_help', { command: def.name });
    assert.ok(described.ok, def.name);
    const data = described.data as { name: string; mcp_tool: string | null };
    assert.equal(data.name, def.name);
    assert.equal(data.mcp_tool, mcpToolFor(def), def.name);
    if (data.mcp_tool === null) {
      // shell-only: every tool that takes a command name refuses it, says to run it in a terminal, and logs the refusal
      assert.ok(def.shellOnly, def.name);
      for (const tool of ['acrm_run', 'acrm_run_sensitive']) {
        const e = await callTool(tool, argsFor(tool, def.name));
        assert.ok(!e.ok && e.error.code === 'usage' && /terminal/.test(e.error.hint), `${tool} ${def.name}: ${JSON.stringify(e)}`);
        assert.match(e.op ?? '', /^op_/, `${tool} ${def.name}`);
      }
      continue;
    }
    assert.ok(RUNNING.includes(data.mcp_tool), def.name);
    for (const tool of RUNNING) {
      // acrm_send_email takes no command name: it can only be asked to send
      if (tool === 'acrm_send_email' && !def.sends) continue;
      const e = await callTool(tool, argsFor(tool, def.name));
      if (tool !== data.mcp_tool) {
        // the other two tools refuse it, name the right one, and log the refusal
        assert.ok(!e.ok && e.error.code === 'usage' && e.error.hint.includes(data.mcp_tool!), `${tool} ${def.name}: ${JSON.stringify(e)}`);
        assert.match(e.op ?? '', /^op_/, `${tool} ${def.name}`);
      } else if (tool === 'acrm_send_email') {
        assert.ok(!e.ok && e.error.code === 'not_found', JSON.stringify(e));
      } else {
        // With empty arguments the call must get past the front end into the pipeline: a meta command answers, anything else is logged (it has an op)
        // and fails (or succeeds) on its own terms, never as a usage refusal.
        assert.ok(e.ok || e.error.code !== 'usage', `${def.name}: ${JSON.stringify(e)}`);
        assert.ok(def.kind === 'meta' || def.kind === 'read' || /^op_/.test(e.op ?? ''), `${def.name}: ${JSON.stringify(e)}`);
      }
    }
  }
  assert.deepEqual(registry.list().filter((d) => d.sends).map((d) => d.name), ['email send']);
  assert.deepEqual(registry.list().filter((d) => d.shellOnly).map((d) => d.name).sort(), ['key recover', 'setup']);
});

test('I12: a sensitive command over the CLI and acrm_run_sensitive give identical envelopes, with and without the attestation', async (t) => {
  const make = (): { env: ReturnType<typeof makeEnv> } => { const env = makeEnv({ env: { ACRM_AGENT: 'tester' } }); t.after(env.dispose); return { env }; };
  const cliSide = make();
  const mcpSide = make();
  await cliSide.env.ok('agent whoami');
  await mcpSide.env.ok('agent whoami');
  const session = mcpSession(mcpSide.env);
  t.after(() => session.end());
  let id = 1;
  const both = async (command: string[], args: Record<string, unknown>, g: { reason?: string; attest?: string }): Promise<Envelope> => {
    const cli = JSON.parse((await cliSide.env.cli([...command, '--json', '-', ...(g.reason ? ['--reason', g.reason] : []), ...(g.attest ? ['--attest-human', g.attest] : []), '--as', 'tester'], JSON.stringify(args))).stdout) as Envelope;
    const reply = await session.request('tools/call', { name: 'acrm_run_sensitive', arguments: { command: command.join(' '), args, ...(g.reason ? { reason: g.reason } : {}), ...(g.attest ? { attest_human: g.attest } : {}) } }, id++);
    assert.ok(reply.result, JSON.stringify(reply));
    assert.deepEqual(reply.result.structuredContent, cli, JSON.stringify({ command, g }));
    return cli;
  };
  const set = { key: 'email.daily_cap', value: 5 };
  assert.equal(((await both(['policy', 'set'], set, { reason: 'r' })) as any).error.code, 'attestation_required');
  assert.equal(((await both(['policy', 'set'], set, { attest: 'yes' })) as any).error.code, 'reason_required');
  assert.equal((await both(['policy', 'set'], set, { reason: 'r', attest: 'Yes, cap at 5' })).ok, true);
  assert.equal((await both(['suppression', 'remove'], { address: 'x@example.com' }, { reason: 'r' })).ok, false);
  assert.equal((await both(['suppression', 'remove'], { address: 'x@example.com' }, { reason: 'r', attest: 'ok' })).ok, false);
});

const ASK_ATTEST = 'Yes, send the Hello email to Ada';

/** The `email send` family through the CLI in one environment and through acrm_send_email in another, identical one, compared envelope for envelope. */
test('I12: email send over the CLI and acrm_send_email give identical envelopes: ask mode, wrong and right codes, attestation, auto mode, suppression, resent, unknown id', async (t) => {
  const make = async () => {
    const mail = fakeMail();
    const env = makeEnv({ env: { ACRM_AGENT: 'tester' }, overrides: { mail } });
    t.after(env.dispose);
    await addAccount(env);
    return { env, mail };
  };
  const cliSide = await make();
  const mcpSide = await make();
  const session = mcpSession(mcpSide.env);
  t.after(() => session.end());
  let id = 1;
  const globalsOf = (g: { reason?: string; attest?: string; session?: string }): string[] => [
    ...(g.reason !== undefined ? ['--reason', g.reason] : []), ...(g.attest ? ['--attest-human', g.attest] : []), ...(g.session ? ['--session', g.session] : []),
  ];
  const both = async (emailId: string, g: { code?: string; reason?: string; attest?: string; session?: string }): Promise<Envelope> => {
    const cli = JSON.parse((await cliSide.env.cli(['email', 'send', emailId, ...(g.code ? ['--approval-code', g.code] : []), ...globalsOf(g), '--as', 'tester'])).stdout) as Envelope;
    const reply = await session.request('tools/call', {
      name: 'acrm_send_email',
      arguments: { email_id: emailId, ...(g.code ? { approval_code: g.code } : {}), ...(g.reason !== undefined ? { reason: g.reason } : {}), ...(g.attest ? { attest_human: g.attest } : {}), ...(g.session ? { session: g.session } : {}) },
    }, id++);
    assert.ok(reply.result, JSON.stringify(reply));
    const mcp = reply.result.structuredContent as Envelope;
    assert.deepEqual(mcp, cli, JSON.stringify({ emailId, g }));
    return cli;
  };
  const draftBoth = async (over: Record<string, unknown> = {}): Promise<string> => {
    const a = await cliSide.env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi Ada', ...over });
    const b = await mcpSide.env.ok('email draft', { to: ['ada@example.com'], subject: 'Hello', body_text: 'Hi Ada', ...over });
    assert.equal(a.id, b.id);
    return a.id;
  };
  const codeOf = (e: Envelope): string => (e as any).error.details.approval_code;
  const REASON = 'the person asked';

  const d1 = await draftBoth();
  const noCode = await both(d1, { reason: REASON });
  assert.equal((noCode as any).error.code, 'approval_required');
  const wrong = await both(d1, { reason: REASON, code: 'nope', attest: ASK_ATTEST });
  assert.equal((wrong as any).error.code, 'approval_required');
  const noReason = await both(d1, { code: codeOf(noCode), attest: ASK_ATTEST });
  assert.equal((noReason as any).error.code, 'reason_required');
  // An empty reason is the pipeline's to refuse, the same on both front ends.
  const emptyReason = await both(d1, { reason: '', code: codeOf(noCode), attest: ASK_ATTEST });
  assert.equal((emptyReason as any).error.code, 'reason_required');
  const noAttest = await both(d1, { reason: REASON, code: codeOf(noCode) });
  assert.equal(noAttest.ok, false);
  const sent = await both(d1, { reason: REASON, code: codeOf(noCode), attest: ASK_ATTEST, session: 'sess-1' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const again = await both(d1, { reason: REASON, code: codeOf(noCode), attest: ASK_ATTEST });
  assert.equal(again.ok, false);
  assert.equal((await both('eml_unknown', { reason: REASON })).ok, false);

  // suppressed recipient
  for (const side of [cliSide, mcpSide]) await side.env.ok('suppression add', { address: 'blocked@example.com' });
  const d2 = await draftBoth({ to: ['blocked@example.com'] });
  const blocked = await both(d2, { reason: REASON });
  assert.equal(blocked.ok, false);
  assert.notEqual((blocked as any).error.code, 'approval_required');

  // auto mode
  for (const side of [cliSide, mcpSide]) await side.env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'test', attestHuman: 'test' });
  const d3 = await draftBoth({ subject: 'Auto' });
  const auto = await both(d3, { reason: REASON });
  assert.equal(auto.ok, true, JSON.stringify(auto));
  assert.equal(cliSide.mail.calls.length, 2);
  assert.deepEqual(mcpSide.mail.calls, cliSide.mail.calls);
});
