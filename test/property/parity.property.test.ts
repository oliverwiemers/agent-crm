import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { buildRegistry } from '../../src/commands/index.ts';
import type { Envelope, Globals } from '../../src/core/types.ts';
import { makeEnv, mcpSession } from '../helpers.ts';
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
      const reply = await s.request('tools/call', {
        name: 'acrm_run',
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
  const known = fc.array(actionArb.filter((a) => registry.get(a.command) !== undefined), { maxLength: MAX_ACTIONS, size: 'max' });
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
      for (const [i, c] of viaCli.entries()) {
        assert.deepEqual(viaMcp[i]!.envelope, c.envelope, `call ${i}: ${c.command} ${JSON.stringify(c.args)} ${JSON.stringify(c.globals)}`);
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

test('I12: every registry command is reachable by acrm_run except those with sends, which are reachable by acrm_send_email', async (t) => {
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
  const reached = (e: Envelope): boolean => e.ok || !/^unknown command/.test(e.error.message);
  for (const def of registry.list()) {
    const described = await callTool('acrm_help', { command: def.name });
    assert.ok(described.ok && (described.data as { name: string }).name === def.name, def.name);
    if (def.sends) {
      const refused = await callTool('acrm_run', { command: def.name, args: {} });
      assert.ok(!refused.ok && refused.error.code === 'usage' && /acrm_send_email/.test(refused.error.hint), def.name);
      const sent = await callTool('acrm_send_email', { email_id: 'eml_missing', reason: 'probe' });
      assert.ok(!sent.ok && sent.error.code === 'not_found', JSON.stringify(sent));
    } else {
      assert.ok(reached(await callTool('acrm_run', { command: def.name, args: {} })), def.name);
    }
  }
  assert.deepEqual(registry.list().filter((d) => d.sends).map((d) => d.name), ['email send']);
});
