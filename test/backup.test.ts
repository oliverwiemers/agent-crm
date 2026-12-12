import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../src/core/audit.ts';
import { seededIds } from '../src/core/ids.ts';
import { makeEnv, rawConnection } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const code = (answer: unknown): string => (answer as { error: { code: string } }).error.code;
const hint = (answer: unknown): string => (answer as { error: { hint: string } }).error.hint;

function tmp(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-backup-'));
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  return realpathSync(dir);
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
  // The copy never holds the backup's own second log entry, so the live log is longer.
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
    // If the rule regresses these would be written into the repository: remove exactly these paths either way.
    for (const p of [inClone, inHome, join(process.cwd(), `${command}.out`)]) t.after(() => rmSync(p, { force: true }));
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
    for (const p of [join(env.rt.paths.appDir, 'docs', `${command}.out`), join(env.home, `${command}.out`)]) t.after(() => rmSync(p, { force: true }));
    assert.equal(code(await env.run(command, { out: join(toClone, `${command}.out`) })), 'validation');
    assert.equal(code(await env.run(command, { out: join(toHome, `${command}.out`) })), 'validation');
    assert.deepEqual(readdirSync(join(env.rt.paths.appDir, 'docs')).sort(), cloneBefore);
    assert.deepEqual(readdirSync(env.home).sort(), homeBefore);
  });
}

test('an unwritable directory: nothing is created, and the error says what to check', async (t) => {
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

test('a copy that fails its read-back is removed with everything this call made next to it', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await withPeople(env);
  // Break the chain: change an old entry with its protecting trigger taken out, then put the trigger back exactly as it was.
  const raw = rawConnection(env.rt);
  const trigger = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name = 'acrm_audit_op_upd'").get() as { name: string; sql: string };
  raw.exec(`DROP TRIGGER ${trigger.name}`);
  raw.exec("UPDATE audit_op SET reason = 'edited' WHERE seq = 2");
  raw.exec(trigger.sql);
  raw.close();
  const dir = tmp(t);
  const answer = await env.run('backup', { out: join(dir, 'copy.db') });
  assert.equal(code(answer), 'internal');
  assert.match((answer as { error: { message: string } }).error.message, /audit check/);
  assert.match(hint(answer), /acrm backup/);
  assert.deepEqual(readdirSync(dir), []);
});

test('a leftover -wal, -journal or -shm next to the target is refused with conflict and left as it was', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = tmp(t);
  for (const suffix of ['-wal', '-journal', '-shm']) {
    const foreign = join(dir, `copy.db${suffix}`);
    writeFileSync(foreign, 'not yours');
    const answer = await env.run('backup', { out: join(dir, 'copy.db') });
    assert.equal(code(answer), 'conflict', suffix);
    assert.match(hint(answer), /another/, suffix);
    assert.equal(readFileSync(foreign, 'utf8'), 'not yours');
    assert.deepEqual(readdirSync(dir), [`copy.db${suffix}`]);
    rmSync(foreign);
  }
});

test('the path a command returns is the resolved one: a symlinked parent shows where the file really is', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = tmp(t);
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  const result = await env.ok('backup', { out: join(dir, 'link', 'copy.db') });
  assert.equal(result.path, join(dir, 'real', 'copy.db'));
  assert.deepEqual(readdirSync(join(dir, 'real')), ['copy.db']);
});

for (const command of ['backup', 'export']) {
  test(`${command}: a case variant of the home or the app clone is still refused on a case-insensitive filesystem`, async (t) => {
    const env = makeEnv();
    t.after(env.dispose);
    const flip = (path: string): string => join(dirname(path), basename(path).toUpperCase());
    const variants = [env.home, env.rt.paths.appDir].map(flip);
    // Only a filesystem that answers to a changed-case name is a case-insensitive one.
    if (!variants.every((v) => existsSync(v))) { t.skip('this filesystem is case-sensitive'); return; }
    for (const v of variants) {
      const target = join(v, `acrm-case-${command}.out`);
      t.after(() => rmSync(target, { force: true }));
      const answer = await env.run(command, { out: target });
      assert.equal(code(answer), 'validation', v);
      assert.equal(existsSync(join(realpathSync(v), `acrm-case-${command}.out`)), false, v);
    }
  });
}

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

test('doctor says so when backups/ cannot be read, rather than "no backup yet"', async (t) => {
  if (process.getuid?.() === 0) { t.skip('root can read anything'); return; }
  const env = makeEnv();
  const dir = join(env.home, 'backups');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o000);
  // Hooks run in the order they are registered: the directory must be readable again before the home is removed.
  t.after(() => chmodSync(dir, 0o700));
  t.after(env.dispose);
  const res = await env.cli(['doctor']);
  const check = (JSON.parse(res.stdout) as { data: { checks: { name: string; ok: boolean; level: string; detail: string; fix: string | null }[] } }).data.checks.find((c) => c.name === 'backups')!;
  assert.equal(check.ok, false);
  assert.equal(check.level, 'warn');
  assert.match(check.detail, /could not be read/);
  assert.match(check.fix!, /chmod 700 .*backups/);
});

test('the restore steps of docs/security.md with an anchor file: the old file fails doctor and verify until audit.anchor_path names a new file', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = tmp(t);
  const GATE = { reason: 'test', attestHuman: 'the owner said so' };
  const oldFile = join(dir, 'anchor-old.txt');
  await env.ok('policy set', { key: 'audit.anchor_path', value: oldFile }, GATE);
  await withPeople(env, 2);
  assert.equal((await env.ok('audit verify')).ok, true);
  const copy = await env.ok('backup', { out: join(dir, 'copy.db') });
  for (const name of ['After 1', 'After 2', 'After 3']) await env.ok('person add', { name });
  assert.equal((await env.ok('audit verify')).ok, true, 'the anchor file now holds a line after the backup');
  const before = readFileSync(oldFile);

  // Steps 2 to 5: a new directory, the copy as crm.db, modes 0700 and 0600, the agents pointed at it.
  const restoredHome = join(dir, 'acrm-restored');
  mkdirSync(restoredHome, { mode: 0o700 });
  copyFileSync(copy.path, join(restoredHome, 'crm.db'));
  chmodSync(join(restoredHome, 'crm.db'), 0o600);
  // Another id seed: the copy already holds the ids the first seed gives.
  const restored = makeEnv({ setup: false, env: { ACRM_HOME: restoredHome }, overrides: { ids: seededIds(2) } });
  t.after(restored.dispose);
  const doctor = async (): Promise<{ ok: boolean; detail: string; fix: string | null }> => {
    const res = await restored.cli(['doctor']);
    return (JSON.parse(res.stdout) as { data: { checks: { name: string; ok: boolean; detail: string; fix: string | null }[] } }).data.checks.find((c) => c.name === 'anchor')!;
  };

  // Step 6, before the new step: what the page says the person sees.
  const stale = await doctor();
  assert.equal(stale.ok, false);
  assert.match(stale.detail, /the log ends at seq \d+, before this seq \d+/);
  assert.match(stale.fix!, /do not delete the anchor file/);
  assert.match(stale.fix!, /after a restore from a backup/);
  assert.match(stale.fix!, /policy set audit\.anchor_path <new-path> --as <your-name> --reason "<why>" --attest-human "<the person's words>"/);
  const failed = await restored.ok('audit verify');
  assert.equal(failed.ok, false);
  assert.equal(failed.chain_ok, true, 'the restored log itself is good');
  assert.equal(failed.anchor_file.ok, false);
  assert.deepEqual(readFileSync(oldFile), before, 'the old file is kept as it was');

  // The new step: a new anchor file; the old one stays.
  const newFile = join(dir, 'anchor-new.txt');
  await restored.ok('policy set', { key: 'audit.anchor_path', value: newFile }, GATE);
  const verified = await restored.ok('audit verify');
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.anchor_file.appended, true);
  assert.equal((await doctor()).ok, true);
  assert.deepEqual(readFileSync(oldFile), before);
});
