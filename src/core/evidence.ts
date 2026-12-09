import { hostname } from 'node:os';
import { VERSION } from '../version.ts';
import type { Runtime } from './types.ts';

// Only these environment variables are ever recorded; never the whole environment.
const HARNESS_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_HOME', 'CURSOR_TRACE_ID', 'GEMINI_CLI', 'TERM_PROGRAM', 'ACRM_AGENT'] as const;

/** What was observed about the caller, as opposed to what it claimed. `extra` (for example the MCP client name) is merged in first. */
export function collectEvidence(rt: Runtime, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const harness: Record<string, string> = {};
  for (const name of HARNESS_ENV) {
    const value = rt.env[name];
    if (value !== undefined) harness[name] = value;
  }
  return {
    ...extra,
    pid: process.pid, ppid: process.ppid, cwd: process.cwd(), hostname: hostname(),
    acrm_version: VERSION, node: process.version, harness,
  };
}
