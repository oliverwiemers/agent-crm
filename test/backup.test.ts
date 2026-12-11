import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../src/core/audit.ts';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const code = (answer: unknown): string => (answer as { error: { code: string } }).error.code;
const hint = (answer: unknown): string => (answer as { error: { hint: string } }).error.hint;

function tmp(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-backup-'));
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function headOf(path: string): { seq: number; hash: string } {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT seq, hash FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string }; } finally { db.close(); }
}

async function withPeople(env: TestEnv, n = 3): Promise<void> {
  for (let i = 0; i < n; i++) await env.ok('person add', { name: `Person ${i}`, email: `p${i}@example.com` });
}

test('backup round trip: the file holds the database as of the copy, and its numbers are reported', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withPeople(env);
  const dir = tmp(t);
  const out = join(dir, 'copy.db');
  const result = await env.ok('backup', { out });
  assert.equal(result.path, out);
  // No -wal, -shm or -journal file is left next to the copy.
  assert.deepEqual(readdirSync(dir), ['copy.db']);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(result.bytes, statSync(out).size);
  const live = env.openRaw();
  const liveVersion = (live.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const people = (live.raw.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number }).n;
  live.close();
  assert.equal(result.user_version, liveVersion);
  assert.equal(result.counts.people, people);
  assert.equal(people, 3);
  assert.deepEqual(result.head, headOf(out));
  // The copy ends at the begin operation; the end operation came after it, so the live log is longer.
  const verified = await env.ok('audit verify', { anchor_seq: result.head.seq, anchor_hash: result.head.hash });
  assert.equal(verified.ok, true);
  const copy = new DatabaseSync(out, { readOnly: true });
  assert.equal(verifyChain(copy).ok, true);
  assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM audit_op').get() as { n: number }).n, result.counts.audit_op);
  copy.close();
});

test('the default target is <home>/backups/backup-<time>.db in a 0700 directory', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  env.clock.set('2026-03-04T05:06:07.089Z');
  const result = await env.ok('backup');
  assert.equal(result.path, join(env.home, 'backups', 'backup-2026-03-04T05-06-07-089Z.db'));
  assert.equal(statSync(join(env.home, 'backups')).mode & 0o777, 0o700);
  assert.equal(statSync(result.path).mode & 0o777, 0o600);
});

test('an existing target is refused with conflict and left byte for byte as it was', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = tmp(t);
  const target = join(dir, 'mine.db');
  writeFileSync(target, 'precious');
  const answer = await env.run('backup', { out: target });
  assert.equal(code(answer), 'conflict');
  assert.equal(readFileSync(target, 'utf8'), 'precious');
});

for (const command of ['backup', 'export']) {
  test(`${command}: a target inside the app clone, directly in the home, relative, or in a missing directory is refused with validation and creates nothing`, async (t) => {
    const env = makeEnv();
    t.after(env.dispose);
    const dir = tmp(t);
    const inClone = join(env.rt.paths.appDir, `acrm-test-${command}.out`);
    const inHome = join(env.home, `${command}.out`);
    const missing = join(dir, 'nope', `${command}.out`);
    const cloneBefore = readdirSync(env.rt.paths.appDir).sort();
    const homeBefore = readdirSync(env.home).sort();
    for (const [label, out] of [['clone', inClone], ['home', inHome], ['relative', `${command}.out`], ['missing', missing]] as const) {
      const answer = await env.run(command, { out });
      assert.equal(code(answer), 'validation', label);
      assert.ok(hint(answer).length > 0, label);
    }
    assert.deepEqual(readdirSync(env.rt.paths.appDir).sort(), cloneBefore);
    assert.deepEqual(readdirSync(env.home).sort(), homeBefore);
    assert.equal(existsSync(join(process.cwd(), `${command}.out`)), false);
    assert.deepEqual(readdirSync(dir), []);
    // The two directories that are meant for these files still work.
    const exportsDir = join(env.home, 'exports');
    mkdirSync(exportsDir, { recursive: true });
    assert.equal((await env.run(command, { out: join(exportsDir, `${command}.out`) })).ok, true);
  });

  test(`${command}: a target whose parent is a symlink into the app clone or the home is refused`, async (t) => {
    const env = makeEnv();
    t.after(env.dispose);
    const dir = tmp(t);
    const toClone = join(dir, 'to-clone');
    const toHome = join(dir, 'to-home');
    symlinkSync(join(env.rt.paths.appDir, 'docs'), toClone);
    symlinkSync(env.home, toHome);
    const cloneBefore = readdirSync(join(env.rt.paths.appDir, 'docs')).sort();
    const homeBefore = readdirSync(env.home).sort();
    assert.equal(code(await env.run(command, { out: join(toClone, `${command}.out`) })), 'validation');
    assert.equal(code(await env.run(command, { out: join(toHome, `${command}.out`) })), 'validation');
    assert.deepEqual(readdirSync(join(env.rt.paths.appDir, 'docs')).sort(), cloneBefore);
    assert.deepEqual(readdirSync(env.home).sort(), homeBefore);
  });
}

test('a failed copy removes the partial file and says what to check', async (t) => {
  if (process.getuid?.() === 0) { t.skip('root can write anywhere'); return; }
  const env = makeEnv();
  t.after(env.dispose);
  const dir = tmp(t);
  const locked = join(dir, 'locked');
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  const answer = await env.run('backup', { out: join(locked, 'copy.db') });
  assert.equal(code(answer), 'internal');
  assert.match(hint(answer), /acrm backup/);
  assert.ok(hint(answer).includes(locked));
  chmodSync(locked, 0o700);
  assert.deepEqual(readdirSync(locked), []);
});

test('writers running during the backup do not break it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withPeople(env, 20);
  const dir = tmp(t);
  const out = join(dir, 'busy.db');
  const adds = [0, 1, 2, 3, 4, 5].map((i) => env.run('person add', { name: `Late ${i}`, email: `late${i}@example.com` }));
  const [result] = await Promise.all([env.ok('backup', { out }), ...adds]);
  for (const a of await Promise.all(adds)) assert.equal(a.ok, true);
  const copy = new DatabaseSync(out, { readOnly: true });
  assert.equal(verifyChain(copy).ok, true);
  assert.deepEqual(result.head, headOf(out));
  assert.ok(result.counts.people >= 20 && result.counts.people <= 26);
  copy.close();
});

test('backup needs the admin role', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wanda', kind: 'generic', role: 'writer' });
  const dir = tmp(t);
  const answer = await env.run('backup', { out: join(dir, 'x.db') }, { as: 'wanda' });
  assert.equal(code(answer), 'permission_denied');
  assert.deepEqual(readdirSync(dir), []);
});

test('a restored copy works: it verifies in a new home', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withPeople(env);
  const dir = tmp(t);
  const result = await env.ok('backup', { out: join(dir, 'copy.db') });
  const restoredHome = join(dir, 'restored');
  mkdirSync(restoredHome, { mode: 0o700 });
  copyFileSync(result.path, join(restoredHome, 'crm.db'));
  const restored = makeEnv({ setup: false, env: { ACRM_HOME: restoredHome } });
  t.after(restored.dispose);
  const verified = await restored.ok('audit verify');
  assert.equal(verified.ok, true);
  assert.equal((await restored.ok('person list')).items.length, 3);
});

test('doctor shows the newest backup and its age, and says how to make one when there is none', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const backups = async (): Promise<{ name: string; ok: boolean; level: string; detail: string }> => {
    const res = await env.cli(['doctor']);
    const checks = (JSON.parse(res.stdout) as { data: { checks: { name: string; ok: boolean; level: string; detail: string }[] } }).data.checks;
    return checks.find((c) => c.name === 'backups')!;
  };
  const none = await backups();
  assert.equal(none.ok, true);
  assert.equal(none.level, 'warn');
  assert.match(none.detail, /^no backup yet; make one with .*bin\/acrm backup --as <your-name>$/);

  const dir = join(env.home, 'backups');
  mkdirSync(dir, { recursive: true });
  const old = join(dir, 'crm-v1-old.db');
  const recent = join(dir, 'backup-recent.db');
  writeFileSync(old, 'x');
  writeFileSync(recent, 'x');
  writeFileSync(join(dir, 'newest-but-not-a-db.txt'), 'x');
  const ago = (ms: number): Date => new Date(Date.parse(env.clock.now()) - ms);
  utimesSync(old, ago(5 * 86_400_000), ago(5 * 86_400_000));
  utimesSync(recent, ago(5 * 3_600_000), ago(5 * 3_600_000));
  utimesSync(join(dir, 'newest-but-not-a-db.txt'), ago(0), ago(0));
  assert.equal((await backups()).detail, 'newest backup: backup-recent.db, 5 hours old');
  utimesSync(recent, ago(3 * 86_400_000 + 3_600_000), ago(3 * 86_400_000 + 3_600_000));
  assert.equal((await backups()).detail, 'newest backup: backup-recent.db, 3 days old');
  utimesSync(recent, ago(30 * 3_600_000), ago(30 * 3_600_000));
  assert.equal((await backups()).detail, 'newest backup: backup-recent.db, 30 hours old');
});
