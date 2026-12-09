import { hostname } from 'node:os';
import { VERSION } from '../version.ts';
import { canonicalJson } from './json.ts';
import type { Runtime } from './types.ts';

// Only these environment variables are ever recorded; never the whole environment.
const HARNESS_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_HOME', 'CURSOR_TRACE_ID', 'GEMINI_CLI', 'TERM_PROGRAM', 'ACRM_AGENT'] as const;

const MAX_EXTRA_CHARS = 2000;

/** What was observed about the caller, as opposed to what it claimed. Caller-supplied `extra` (for example the MCP client name) is kept under one `extra` key and bounded. */
export function collectEvidence(rt: Runtime, extra?: Record<string, unknown>): Record<string, unknown> {
  const harness: Record<string, string> = {};
  for (const name of HARNESS_ENV) {
    const value = rt.env[name];
    if (value !== undefined) harness[name] = value;
  }
  return {
    ...(extra === undefined ? {} : { extra: boundedExtra(extra) }),
    pid: process.pid, ppid: process.ppid, cwd: process.cwd(), hostname: hostname(),
    acrm_version: VERSION, node: process.version, harness,
  };
}

function boundedExtra(extra: Record<string, unknown>): unknown {
  try {
    return canonicalJson(extra).length > MAX_EXTRA_CHARS ? '[too large]' : extra;
  } catch {
    return '[too large]';
  }
}
