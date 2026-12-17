import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildRegistry } from '../src/commands/index.ts';
import { resolveRegistryForArgv } from '../src/commands/lazy.ts';
import { verifyChain } from '../src/core/audit.ts';
import { openDb } from '../src/core/db.ts';
import { MIGRATIONS } from '../src/core/migrations.ts';
import { diffAudited, replayInto } from '../src/core/replay.ts';
import { KNOWN_TABLES, LATEST_SCHEMA_VERSION } from '../src/core/schema-meta.ts';
import { triggerProblems } from '../src/core/triggers.ts';
import { makeEnv, mcpSession, rawConnection } from './helpers.ts';

test('schema-meta LATEST_SCHEMA_VERSION and KNOWN_TABLES match MIGRATIONS exactly', () => {
  const expectedVersion = Math.max(...MIGRATIONS.map((m) => m.version));
  assert.equal(LATEST_SCHEMA_VERSION, expectedVersion);
  const expectedTables = new Set<string>();
  for (const m of MIGRATIONS) {
    for (const step of m.steps) {
      if (step.kind !== 'schema') continue;
      for (const hit of step.sql.matchAll(/CREATE\s+TABLE\s+"?(\w+)"?/gi)) expectedTables.add(hit[1]!);
    }
  }
  assert.deepEqual([...KNOWN_TABLES].sort(), [...expectedTables].sort());
});

test('lazy CLI command resolver resolves every registered command and falls back on typos', async () => {
  const full = buildRegistry();
  for (const def of full.list()) {
    const argv = def.name.split(' ');
    const lazy = await resolveRegistryForArgv(argv);
    const resolved = lazy.get(def.name);
    assert.ok(resolved, `lazy resolver missed command: ${def.name}`);
    assert.equal(resolved.name, def.name);
    assert.equal(resolved.kind, def.kind);
    assert.equal(resolved.role, def.role);
    assert.equal(resolved.sensitive, def.sensitive);
  }
  // Typos and flags-before-command fall back to the full registry for suggestions.
  for (const argv of [['person', 'lst'], ['agnt', 'list'], ['--as', 'tester', 'person', 'list'], []]) {
    const fallback = await resolveRegistryForArgv(argv);
    assert.equal(fallback.list().length, full.list().length, JSON.stringify(argv));
  }
});

test('triggerProblems cache invalidates on same-connection DDL and cross-connection tampering', () => {
  const env = makeEnv();
  try {
    const db = env.openRaw();
    try {
      // Warm both the global snapshot cache and the per-connection (schema_version, data_version) cache.
      assert.deepEqual(triggerProblems(db.raw), []);
      assert.deepEqual(triggerProblems(db.raw), []);

      // Cross-connection tamper: drop a trigger from a second connection.
      const other = rawConnection(env.rt);
      try {
        other.exec('DROP TRIGGER acrm_audit_people_ins');
      } finally { other.close(); }
      assert.deepEqual(triggerProblems(db.raw), ['missing: acrm_audit_people_ins']);

      // Same-connection DDL: add an unexpected table on a fresh healthy DB.
      const env2 = makeEnv();
      try {
        const db2 = env2.openRaw();
        try {
          assert.deepEqual(triggerProblems(db2.raw), []);
          assert.deepEqual(triggerProblems(db2.raw), []);
          db2.raw.exec('CREATE TABLE sneaky (id TEXT PRIMARY KEY)');
          assert.deepEqual(triggerProblems(db2.raw), ['unexpected table: sneaky']);
        } finally { db2.close(); }
      } finally { env2.dispose(); }
    } finally { db.close(); }
  } finally { env.dispose(); }
});

test('MCP reused DB connection detects external schema_changed and DB removal mid-session', async (t) => {
  const env = makeEnv({ env: { ACRM_AGENT: 'tester' } });
  t.after(env.dispose);
  await env.ok('agent whoami');
  const mcp = mcpSession(env);
  t.after(() => mcp.end());

  const call = async (command: string, args: Record<string, unknown> = {}) =>
    (await mcp.request('tools/call', { name: 'acrm_run', arguments: { command, args } })).result.structuredContent;

  // Warm the reused MCP session connection.
  assert.equal((await call('person add', { name: 'Ada' })).ok, true);
  assert.equal((await call('person list')).data.items.length, 1);

  // External process upgrades user_version -> next MCP call must refuse with schema_changed.
  const other = rawConnection(env.rt);
  try { other.exec('PRAGMA user_version = 9999'); } finally { other.close(); }
  const bumped = await call('person list');
  assert.equal(bumped.ok, false);
  assert.equal(bumped.error.code, 'schema_changed');

  // Restore user_version -> MCP recovers cleanly.
  const restore = rawConnection(env.rt);
  try { restore.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION}`); } finally { restore.close(); }
  assert.equal((await call('person list')).ok, true);

  // Remove the database file -> next MCP call reports not_initialized rather than using a stale fd.
  unlinkSync(env.rt.paths.dbPath);
  const missing = await call('person list');
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'not_initialized');
});

test('replayInto handles unique-key swaps within the same schema epoch', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const a = await env.ok('person add', { name: 'A', email: 'a@example.com' });
  const b = await env.ok('person add', { name: 'B', email: 'b@example.com' });
  await env.ok('person update', { id: a.id, email: 'tmp@example.com' });
  await env.ok('person update', { id: b.id, email: 'a@example.com' });
  await env.ok('person update', { id: a.id, email: 'b@example.com' });

  const db = env.openRaw();
  try {
    assert.equal(verifyChain(db.raw).ok, true);
    const target = new DatabaseSync(':memory:');
    try {
      replayInto(db.raw, target);
      assert.deepEqual(diffAudited(db.raw, target), []);
    } finally { target.close(); }
  } finally { db.close(); }
});

test('bin/acrm node-version cache invalidates when PATH switches to an older node', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-cache-inv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const old = join(dir, 'old');
  mkdirSync(home);
  mkdirSync(old);
  writeFileSync(join(old, 'node'), '#!/bin/sh\nprintf 20.11.0\n');
  chmodSync(join(old, 'node'), 0o755);

  const launcher = new URL('../bin/acrm', import.meta.url).pathname;
  // First run populates $HOME/.cache/agent-crm/node-ok for the real node.
  const okRun = spawnSync(launcher, ['version'], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ACRM_HOME: join(dir, 'acrm') },
    encoding: 'utf8',
  });
  assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
  assert.equal(JSON.parse(okRun.stdout).ok, true);

  // Switching PATH to the older node must invalidate the cache and report older than 22.18.
  const oldRun = spawnSync(launcher, ['version'], {
    env: { PATH: `${old}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: home, ACRM_HOME: join(dir, 'acrm') },
    encoding: 'utf8',
  });
  assert.equal(oldRun.status, 1);
  assert.match(JSON.parse(oldRun.stdout).error.message, /older than 22\.18/);
});
