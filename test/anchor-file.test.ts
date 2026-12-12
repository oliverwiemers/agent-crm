import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { checkAnchorFile, syncAnchorFile } from '../src/core/anchor-file.ts';
import { recomputeHashAt } from '../src/core/audit.ts';
import { makeEnv, rawConnection } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { RUNS } from './property/arbitraries.ts';

const GATE = { reason: 'test', attestHuman: 'the owner said so' };
const code = (answer: unknown): string => (answer as { error: { code: string } }).error.code;

/** A directory outside the acrm home, removed when the test ends. */
function outside(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'acrm-anchor-'));
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  return realpathSync(dir);
}

async function anchored(t: { after(fn: () => void): void }, name = 'anchor.txt'): Promise<{ env: TestEnv; dir: string; file: string }> {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  const file = join(dir, name);
  await env.ok('policy set', { key: 'audit.anchor_path', value: file }, GATE);
  return { env, dir, file };
}

const setFile = (env: TestEnv, file: string): Promise<unknown> => env.run('policy set', { key: 'audit.anchor_path', value: file }, GATE);
const lines = (file: string): string[] => readFileSync(file, 'utf8').split('\n').slice(0, -1);

function tamperEarly(env: TestEnv): void {
  const raw = rawConnection(env.rt);
  try {
    for (const name of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) raw.exec(`DROP TRIGGER acrm_${name}`);
    raw.exec("UPDATE audit_op SET reason = 'rewritten' WHERE seq = 2");
  } finally { raw.close(); }
}

test('a good verify appends one line', async (t) => {
  const { env, file } = await anchored(t);
  const head = await env.ok('audit head');
  const v = await env.ok('audit verify');
  assert.equal(v.ok, true);
  assert.equal(v.anchor_file.ok, true);
  assert.equal(v.anchor_file.appended, true);
  assert.equal(v.anchor_file.checkpoints, 1);
  assert.equal(v.anchor_file.path, file);
  assert.equal(readFileSync(file, 'utf8'), `${head.seq}:${head.hash}\n`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('the answer to a passing verify with the policy set starts with the prefix the shell scripts read', async (t) => {
  const { env } = await anchored(t);
  const res = await env.cli(['audit', 'verify', '--as', 'tester']);
  assert.ok(res.stdout.startsWith('{"ok":true,"data":{"ok":true,'), res.stdout.slice(0, 80));
});

test('a second verify with no new operation does not repeat the last line', async (t) => {
  const { env, file } = await anchored(t);
  await env.ok('audit verify');
  const before = readFileSync(file, 'utf8');
  env.clock.set('2026-01-03T00:00:00.000Z');
  const v = await env.ok('audit verify');
  assert.equal(v.anchor_file.appended, false);
  assert.equal(v.anchor_file.ok, true);
  assert.equal(v.anchor_file.checkpoints, 1);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(statSync(file).mtimeMs, Date.parse('2026-01-03T00:00:00.000Z'));
});

test('a new operation adds a second line, and both lines verify', async (t) => {
  const { env, file } = await anchored(t);
  await env.ok('audit verify');
  await env.ok('company add', { name: 'Later' });
  const head = await env.ok('audit head');
  const v = await env.ok('audit verify');
  assert.equal(v.anchor_file.appended, true);
  assert.equal(v.anchor_file.checkpoints, 2);
  assert.equal(lines(file)[1], `${head.seq}:${head.hash}`);
  const raw = rawConnection(env.rt);
  try { assert.equal(checkAnchorFile(raw, file).ok, true); } finally { raw.close(); }
});

test('a tampered chain appends nothing, returns not ok, and leaves the file and its time alone', async (t) => {
  const { env, file } = await anchored(t);
  await env.ok('company add', { name: 'One' });
  await env.ok('audit verify');
  await env.ok('company add', { name: 'Two' });
  const bytes = readFileSync(file);
  utimesSync(file, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
  const mtime = statSync(file).mtimeMs;
  tamperEarly(env);
  env.clock.set('2026-01-09T00:00:00.000Z');
  const v = await env.ok('audit verify');
  assert.equal(v.ok, false);
  assert.equal(v.chain_ok, false);
  assert.equal(v.anchor_file.appended, false);
  assert.deepEqual(readFileSync(file), bytes);
  assert.equal(statSync(file).mtimeMs, mtime);
});

test('a path inside the home, inside the app clone, relative, or behind a symlink into the home is refused by policy set', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  mkdirSync(join(env.home, 'sub'), { recursive: true });
  symlinkSync(join(env.home, 'sub'), join(dir, 'link'));
  symlinkSync(env.home, join(dir, 'homelink'));
  writeFileSync(join(env.home, 'inside.txt'), '');
  symlinkSync(join(env.home, 'inside.txt'), join(dir, 'filelink.txt'));
  const bad = [join(env.home, 'anchor.txt'), join(env.home, 'sub', 'anchor.txt'), join(env.rt.paths.appDir, 'anchor.txt'), 'anchor.txt', './anchor.txt',
    join(dir, 'link', 'anchor.txt'), join(dir, 'homelink', 'new', 'anchor.txt'), join(dir, 'filelink.txt')];
  // Only a filesystem that answers to a changed-case name is case-insensitive; on any other, the upper-case path is simply another place.
  if (env.home.toUpperCase() !== env.home && existsSync(env.home.toUpperCase())) bad.push(env.home.toUpperCase() + '/x.txt');
  for (const path of bad) assert.equal((await setFile(env, path) as { error?: { code?: string } }).error?.code, 'validation', path);
  assert.equal((await env.ok('policy get', { key: 'audit.anchor_path' })).value, null);
  await env.ok('policy set', { key: 'audit.anchor_path', value: join(dir, 'ok.txt') }, GATE);
  await env.ok('policy set', { key: 'audit.anchor_path', value: null }, GATE);
  assert.equal((await env.ok('policy get', { key: 'audit.anchor_path' })).value, null);
  const v = await env.ok('audit verify');
  assert.equal('anchor_file' in v, false);
});

test('a path that now breaks the rule is not ok at verify, and nothing is written', async (t) => {
  const { env } = await anchored(t);
  const raw = rawConnection(env.rt);
  const inHome = join(env.home, 'late.txt');
  try {
    for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'policy'").all() as { name: string }[]) raw.exec(`DROP TRIGGER "${name}"`);
    raw.prepare('UPDATE policy SET value = ? WHERE id = ?').run(JSON.stringify(inHome), 'audit.anchor_path'); } finally { raw.close(); }
  const v = await env.ok('audit verify');
  assert.equal(v.ok, false);
  assert.equal(v.anchor_file.ok, false);
  assert.equal(existsSync(inHome), false);
});

const CASES: [string, (hash: string, seq: number) => string][] = [
  ['crlf line ends', (h, s) => `${s}:${h}\r\n`],
  ['a blank line in the middle', (h, s) => `${s}:${h}\n\n${s}:${h}\n`],
  ['no final newline', (h, s) => `${s}:${h}`],
  ['a seq lower than the one before', (h, s) => `${s}:${h}\n1:${'0'.repeat(64)}\n`],
  ['a seq beyond the head', (_h, s) => `${s + 5}:${'a'.repeat(64)}\n`],
  ['a hash one character off', (h, s) => `${s}:${h.slice(0, 63)}${h.endsWith('0') ? '1' : '0'}\n`],
  ['a zero-padded seq', (h, s) => `00${s}:${h}\n`],
  ['an upper-case hash', (h, s) => `${s}:${h.toUpperCase().replace(/[0-9]/g, 'A')}\n`],
];
for (const [name, make] of CASES) {
  test(`a file with ${name} is not ok and stays as it was`, async (t) => {
    const { env, file } = await anchored(t);
    const head = await env.ok('audit head');
    writeFileSync(file, make(head.hash, head.seq), { mode: 0o600 });
    utimesSync(file, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    const bytes = readFileSync(file);
    const v = await env.ok('audit verify');
    assert.equal(v.ok, false);
    assert.equal(v.anchor_file.ok, false);
    assert.equal(v.anchor_file.appended, false);
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(statSync(file).mtimeMs, Date.parse('2020-01-01T00:00:00Z'));
  });
}

test('a line that names a seq the log does not reach says the log ends before it', async (t) => {
  const { env, file } = await anchored(t);
  writeFileSync(file, `${(await env.ok('audit head')).seq + 5}:${'a'.repeat(64)}\n`);
  const v = await env.ok('audit verify');
  assert.match(v.anchor_file.detail, /line 1.*ends at seq/);
});

test('a missing parent directory is an error and creates nothing; a directory at the path is an error', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  await env.ok('policy set', { key: 'audit.anchor_path', value: join(dir, 'gone', 'anchor.txt') }, GATE);
  const v = await env.ok('audit verify');
  assert.equal(v.ok, false);
  assert.equal(v.anchor_file.ok, false);
  assert.match(v.anchor_file.detail, /does not exist/);
  assert.equal(existsSync(join(dir, 'gone')), false);
  mkdirSync(join(dir, 'isdir'));
  await env.ok('policy set', { key: 'audit.anchor_path', value: join(dir, 'isdir') }, GATE);
  const w = await env.ok('audit verify');
  assert.equal(w.ok, false);
  assert.match(w.anchor_file.detail, /not a file/);
});

test('--check-file checks a copy and never writes', async (t) => {
  const { env, dir, file } = await anchored(t);
  await env.ok('company add', { name: 'One' });
  await env.ok('audit verify');
  const copy = join(dir, 'copy.txt');
  writeFileSync(copy, readFileSync(file));
  utimesSync(copy, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
  const bytes = readFileSync(copy);
  const good = await env.ok('audit verify', { check_file: copy });
  assert.equal(good.ok, true);
  assert.deepEqual({ ...good.check_file, detail: '' }, { path: copy, ok: true, checkpoints: 1, detail: '' });
  assert.deepEqual(readFileSync(copy), bytes);
  assert.equal(statSync(copy).mtimeMs, Date.parse('2020-01-01T00:00:00Z'));

  await env.ok('company add', { name: 'Two' });
  const policyBytes = readFileSync(file);
  const wrong = readFileSync(copy, 'utf8').replace(/.$/m, (c) => (c === '0' ? '1' : '0'));
  writeFileSync(copy, wrong);
  const bad = await env.ok('audit verify', { check_file: copy });
  assert.equal(bad.ok, false);
  assert.equal(bad.check_file.ok, false);
  assert.deepEqual(readFileSync(file), policyBytes, 'nothing is appended to the policy file');
  assert.equal(bad.anchor_file.appended, false);
  assert.equal(readFileSync(copy, 'utf8'), wrong);
});

test('--check-file on a missing file or a directory is not ok, and a relative path is a validation error', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  const missing = await env.ok('audit verify', { check_file: join(dir, 'none.txt') });
  assert.equal(missing.ok, false);
  assert.equal(missing.check_file.ok, false);
  assert.match(missing.check_file.detail, /does not exist/);
  assert.equal(existsSync(join(dir, 'none.txt')), false);
  const asDir = await env.ok('audit verify', { check_file: dir });
  assert.equal(asDir.ok, false);
  assert.match(asDir.check_file.detail, /not a file/);
  assert.equal(code(await env.run('audit verify', { check_file: 'relative.txt' })), 'validation');
});

test('a file over 16 MiB is not ok', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const big = join(outside(t), 'big.txt');
  writeFileSync(big, Buffer.alloc(16 * 1024 * 1024 + 1, 'a'));
  const v = await env.ok('audit verify', { check_file: big });
  assert.equal(v.check_file.ok, false);
  assert.match(v.check_file.detail, /larger than 16 MiB/);
});

test('audit head reports db_id, 16 hex characters, the same before and after more writes', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const a = await env.ok('audit head');
  assert.match(a.db_id, /^[0-9a-f]{16}$/);
  await env.ok('company add', { name: 'More' });
  const b = await env.ok('audit head');
  assert.equal(b.db_id, a.db_id);
  assert.notEqual(b.seq, a.seq);
});

interface Check { name: string; ok: boolean; level: string; detail: string; fix: string | null }
async function anchorCheckOf(env: TestEnv): Promise<{ ok: boolean; check: Check }> {
  const res = await env.cli(['doctor']);
  const data = (JSON.parse(res.stdout) as { data: { ok: boolean; checks: Check[] } }).data;
  return { ok: data.ok, check: data.checks.find((c) => c.name === 'anchor')! };
}

test('doctor: no policy is ok; a missing file, an unreadable file, a bad line and a stale file fail and state the age; a fresh verify passes', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const none = await anchorCheckOf(env);
  assert.equal(none.check.ok, true);
  assert.equal(none.check.level, 'warn');
  assert.equal(none.check.detail, 'no anchor file is set (policy audit.anchor_path)');

  const dir = outside(t);
  const file = join(dir, 'anchor.txt');
  await env.ok('policy set', { key: 'audit.anchor_path', value: file }, GATE);
  const missing = await anchorCheckOf(env);
  assert.equal(missing.check.ok, false);
  assert.equal(missing.check.level, 'error');
  assert.match(missing.check.detail, /does not exist.*never confirmed.*0 checkpoints/);
  assert.match(missing.check.fix!, /audit verify --as <your-name>/);
  assert.equal(missing.ok, false);

  await env.ok('audit verify');
  const fresh = await anchorCheckOf(env);
  assert.equal(fresh.check.ok, true, fresh.check.detail);
  assert.equal(fresh.check.level, 'error');
  assert.match(fresh.check.detail, /1 checkpoint matches the log; last confirmed 0 hours ago/);

  env.clock.advance(5 * 3_600_000);
  utimesSync(file, new Date(env.clock.now()), new Date(env.clock.now()));
  env.clock.advance(3 * 3_600_000);
  assert.match((await anchorCheckOf(env)).check.detail, /last confirmed 3 hours ago/);
  await env.ok('policy set', { key: 'audit.anchor_max_age_hours', value: 1 }, GATE);
  const stale = await anchorCheckOf(env);
  assert.equal(stale.check.ok, false);
  assert.match(stale.check.detail, /1 checkpoint matches the log; last confirmed 3 hours ago; the limit is 1 hour/);
  assert.match(stale.check.fix!, /audit verify --as <your-name>/);
  await env.ok('audit verify');
  assert.equal((await anchorCheckOf(env)).check.ok, true);

  const good = readFileSync(file, 'utf8');
  writeFileSync(file, good.replace(/.\n$/, (c) => (c[0] === '0' ? '1\n' : '0\n')));
  const bad = await anchorCheckOf(env);
  assert.equal(bad.check.ok, false);
  assert.match(bad.check.detail, /line 2.*another hash.*last confirmed 0 hours ago; 1 checkpoint/);
  assert.match(bad.check.fix!, /do not delete/);

  writeFileSync(file, good);
  chmodSync(file, 0o000);
  if (process.getuid?.() !== 0) {
    const unreadable = await anchorCheckOf(env);
    assert.equal(unreadable.check.ok, false);
    assert.match(unreadable.check.detail, /cannot be read.*last confirmed/);
  }
  chmodSync(file, 0o600);
  assert.equal((await anchorCheckOf(env)).check.ok, true);
});

test('I22: with the policy set, every line equals the recomputed hash at its seq, one line per distinct head, and after a stored value changes verify is not ok and the file is unchanged', async () => {
  const step = fc.constantFrom('company', 'person', 'verify');
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 10 }), fc.nat(10_000), fc.boolean(), async (steps, victim, onLine) => {
    const env = makeEnv();
    const dir = mkdtempSync(join(tmpdir(), 'acrm-anchor-prop-'));
    try {
      const file = join(dir, 'anchor.txt');
      await env.ok('policy set', { key: 'audit.anchor_path', value: file }, GATE);
      const heads = new Set<number>();
      let n = 0;
      const verify = async (): Promise<boolean> => {
        const head = await env.ok('audit head');
        const v = await env.ok('audit verify');
        heads.add(head.seq);
        return v.ok;
      };
      for (const s of steps) {
        n++;
        if (s === 'company') await env.ok('company add', { name: `C${n}` });
        else if (s === 'person') await env.ok('person add', { name: `P${n}` });
        else assert.equal(await verify(), true);
      }
      assert.equal(await verify(), true);
      const raw = rawConnection(env.rt);
      try {
        const checked = checkAnchorFile(raw, file);
        assert.equal(checked.ok, true, checked.detail);
        assert.equal(checked.checkpoints, heads.size);
      } finally { raw.close(); }
      assert.equal(lines(file).length, heads.size);
      await env.ok('company add', { name: 'After the last line' }); // a head the file does not hold yet, so a verify that passed would add it
      const raw2 = rawConnection(env.rt);
      let changed = 0;
      try {
        for (const l of lines(file)) {
          const [seq, hash] = l.split(':') as [string, string];
          assert.equal(recomputeHashAt(raw2, Number(seq)).hash, hash, `line ${l} equals the recomputed hash`);
        }
        // change one stored value of any operation, with the append-only triggers out of the way
        const last = (raw2.prepare('SELECT max(seq) AS n FROM audit_op').get() as { n: number }).n;
        // Half the time the changed operation is one the file holds a line for.
        const held = lines(file).map((l) => Number(l.split(':')[0]));
        changed = onLine ? held[victim % held.length]! : 1 + (victim % last);
        for (const name of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) raw2.exec(`DROP TRIGGER acrm_${name}`);
        raw2.prepare("UPDATE audit_op SET command = command || 'x' WHERE seq = ?").run(changed);
      } finally { raw2.close(); }
      const bytes = readFileSync(file);
      const after = await env.ok('audit verify');
      assert.equal(after.ok, false);
      // What failed is the changed operation: the chain names its seq. A line is recomputed from its own operation's stored values (its
      // stored prev_hash included), so the anchor file fails only when it holds a line at that very seq; otherwise it stays good and gains nothing.
      assert.equal(after.chain_ok, false);
      assert.ok(after.problems.some((p: { seq: number | null; kind: string }) => p.seq === changed && p.kind === 'hash_mismatch'), JSON.stringify(after.problems));
      const at = lines(file).findIndex((l) => Number(l.split(':')[0]) === changed);
      if (at === -1) {
        assert.equal(after.anchor_file.ok, true, JSON.stringify(after.anchor_file));
        assert.equal(after.anchor_file.detail, 'nothing was added because the verification did not pass');
      } else {
        assert.equal(after.anchor_file.ok, false, JSON.stringify(after.anchor_file));
        assert.match(after.anchor_file.detail, new RegExp(`^line ${at + 1}: the log has another hash at seq ${changed};`));
      }
      assert.deepEqual(readFileSync(file), bytes);
    } finally { env.dispose(); rmSync(dir, { recursive: true, force: true }); }
  }), { numRuns: RUNS });
});

// ---- fix round 1 ----

test('a link that leads nowhere is refused by policy set when it points into the home', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  symlinkSync(join(env.home, 'planted.txt'), join(dir, 'dangling.txt'));
  assert.equal(code(await setFile(env, join(dir, 'dangling.txt'))), 'validation');
  symlinkSync(join(dir, 'loop-b'), join(dir, 'loop-a'));
  symlinkSync(join(dir, 'loop-a'), join(dir, 'loop-b'));
  assert.equal(code(await setFile(env, join(dir, 'loop-a'))), 'validation');
  assert.equal(existsSync(join(env.home, 'planted.txt')), false);
});

test('a link made after the policy was set writes nothing at its target, and doctor reports it', async (t) => {
  const { env, dir, file } = await anchored(t);
  symlinkSync(join(env.home, 'planted.txt'), file);
  const v = await env.ok('audit verify');
  assert.equal(v.ok, false);
  assert.equal(v.anchor_file.ok, false);
  assert.equal(v.anchor_file.appended, false);
  assert.equal(existsSync(join(env.home, 'planted.txt')), false);
  assert.equal(lstatSync(file).isSymbolicLink(), true);
  assert.equal((await anchorCheckOf(env)).check.ok, false);
  assert.ok(dir);
});

test('a link to an existing file outside the home still works: one line lands in the target', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  writeFileSync(join(dir, 'real.txt'), '', { mode: 0o600 });
  symlinkSync(join(dir, 'real.txt'), join(dir, 'link.txt'));
  await env.ok('policy set', { key: 'audit.anchor_path', value: join(dir, 'link.txt') }, GATE);
  const v = await env.ok('audit verify');
  assert.equal(v.anchor_file.appended, true);
  assert.equal(lines(join(dir, 'real.txt')).length, 1);
});

test('doctor: the limit is exact; a file 1 h 30 min old fails a 1 hour limit and one exactly 1 hour old passes', async (t) => {
  const { env, file } = await anchored(t);
  await env.ok('audit verify');
  await env.ok('policy set', { key: 'audit.anchor_max_age_hours', value: 1 }, GATE);
  const stamp = statSync(file).mtimeMs;
  env.clock.set(new Date(stamp + 3_600_000).toISOString());
  assert.equal((await anchorCheckOf(env)).check.ok, true);
  env.clock.set(new Date(stamp + 5_400_000).toISOString());
  const late = await anchorCheckOf(env);
  assert.equal(late.check.ok, false);
  assert.match(late.check.detail, /last confirmed 1 hour ago/);
});

test('doctor: each kind of problem names its own next command', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  const setRaw = (value: string): void => {
    const raw = rawConnection(env.rt);
    try {
      for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'policy'").all() as { name: string }[]) raw.exec(`DROP TRIGGER "${name}"`);
      raw.prepare('INSERT OR REPLACE INTO policy(id, value, created_at, updated_at) VALUES (?, ?, ?, ?)').run('audit.anchor_path', JSON.stringify(value), 'x', 'x');
    } finally { raw.close(); }
  };
  // the directory is missing
  setRaw(join(dir, 'gone', 'a.txt'));
  let c = (await anchorCheckOf(env)).check;
  assert.match(c.fix!, new RegExp(`^plug in the drive or mount the folder that holds ${join(dir, 'gone')}, or create the directory, then run .*audit verify --as <your-name>$`));
  assert.doesNotMatch(c.detail, /last confirmed/);
  // the file is missing
  setRaw(join(dir, 'a.txt'));
  c = (await anchorCheckOf(env)).check;
  assert.match(c.fix!, /^.*audit verify --as <your-name> to start the file/);
  // a directory
  mkdirSync(join(dir, 'isdir'));
  setRaw(join(dir, 'isdir'));
  c = (await anchorCheckOf(env)).check;
  assert.match(c.fix!, /policy set audit\.anchor_path <path> --as <your-name> --reason "<why>" --attest-human/);
  assert.doesNotMatch(c.detail, /last confirmed/);
  // too large
  writeFileSync(join(dir, 'big.txt'), Buffer.alloc(16 * 1024 * 1024 + 1, 'a'));
  setRaw(join(dir, 'big.txt'));
  c = (await anchorCheckOf(env)).check;
  assert.match(c.fix!, /keep the old file.*policy set audit\.anchor_path <path>/);
  // the path rule
  setRaw(join(env.home, 'x.txt'));
  c = (await anchorCheckOf(env)).check;
  assert.match(c.fix!, /policy set audit\.anchor_path <path> --as <your-name> --reason/);
  // a bad line
  writeFileSync(join(dir, 'bad.txt'), 'nonsense\n');
  setRaw(join(dir, 'bad.txt'));
  c = (await anchorCheckOf(env)).check;
  assert.match(c.fix!, /compare the file with a backup.*do not delete/);
  // unreadable
  if (process.getuid?.() !== 0) {
    chmodSync(join(dir, 'bad.txt'), 0o000);
    c = (await anchorCheckOf(env)).check;
    assert.match(c.fix!, /chmod 600 .*bad\.txt.*audit verify --as <your-name>/);
    chmodSync(join(dir, 'bad.txt'), 0o600);
  }
});

test('doctor: the count and the age are each stated once when the file is good', async (t) => {
  const { env } = await anchored(t);
  await env.ok('audit verify');
  const c = (await anchorCheckOf(env)).check;
  assert.equal(c.detail.match(/checkpoint/g)!.length, 1, c.detail);
  assert.match(c.detail, /1 checkpoint matches the log; last confirmed 0 hours ago/);
});

test('syncAnchorFile: a last line ahead of this head is ok and adds nothing; the head seq with another hash is not ok', async (t) => {
  const { env, file } = await anchored(t);
  await env.ok('audit verify');
  const old = await env.ok('audit head');
  await env.ok('company add', { name: 'Later' });
  await env.ok('audit verify');
  const bytes = readFileSync(file);
  const raw = rawConnection(env.rt);
  try {
    const ahead = syncAnchorFile(raw, file, { passed: true, head: { seq: old.seq, hash: old.hash }, now: env.clock.now() });
    assert.equal(ahead.ok, true, ahead.detail);
    assert.equal(ahead.appended, false);
    assert.equal(ahead.checkpoints, 2);
    assert.deepEqual(readFileSync(file), bytes);
    const head = await env.ok('audit head');
    const other = syncAnchorFile(raw, file, { passed: true, head: { seq: head.seq, hash: 'f'.repeat(64) }, now: env.clock.now() });
    assert.equal(other.ok, false);
    assert.equal(other.appended, false);
    assert.deepEqual(readFileSync(file), bytes);
  } finally { raw.close(); }
});

test('a path through a file is reported as such, not as a link that leads nowhere; policy set refuses it and doctor says to set another path', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const dir = outside(t);
  writeFileSync(join(dir, 'plain.txt'), 'x');
  const path = join(dir, 'plain.txt', 'anchor.txt');
  const refused = await setFile(env, path) as { error: { code: string; message: string } };
  assert.equal(refused.error.code, 'validation');
  assert.doesNotMatch(refused.error.message, /leads nowhere/);
  assert.match(refused.error.message, new RegExp(`${join(dir, 'plain.txt')} is on the path to the anchor file but is not a directory`));
  await env.ok('policy set', { key: 'audit.anchor_path', value: join(dir, 'ok.txt') }, GATE);
  rawPolicy(env, path);
  const c = (await anchorCheckOf(env)).check;
  assert.equal(c.ok, false);
  assert.match(c.detail, /is on the path to the anchor file but is not a directory/);
  assert.match(c.fix!, /policy set audit\.anchor_path <path> --as <your-name>/);
  const v = await env.ok('audit verify');
  assert.equal(v.ok, false);
  assert.match(v.anchor_file.detail, /is not a directory/);
  assert.doesNotMatch(v.anchor_file.detail, /leads nowhere/);
});

test('a folder on the path that cannot be read is reported as such, with chmod for that folder in doctor\'s fix', async (t) => {
  if (process.getuid?.() === 0) { t.skip('root can read anything'); return; }
  const env = makeEnv();
  t.after(env.dispose);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acrm-anchor-')));
  const locked = join(dir, 'locked');
  mkdirSync(locked);
  // Hooks run in the order they are registered: the folder must be readable again before the tree is removed.
  t.after(() => chmodSync(locked, 0o700));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await env.ok('policy set', { key: 'audit.anchor_path', value: join(locked, 'anchor.txt') }, GATE);
  chmodSync(locked, 0o000);
  const c = (await anchorCheckOf(env)).check;
  assert.equal(c.ok, false);
  assert.doesNotMatch(c.detail, /leads nowhere/);
  assert.match(c.detail, new RegExp(`the folder ${locked} on the path to the anchor file cannot be read by your account`));
  assert.match(c.fix!, new RegExp(`chmod u\\+rx ${locked}, then run .*audit verify --as <your-name>`));
  const refused = await setFile(env, join(locked, 'other.txt')) as { error: { code: string; message: string } };
  assert.equal(refused.error.code, 'validation');
  assert.match(refused.error.message, /cannot be read by your account/);
});

/** Writes the policy row directly, past the rule `policy set` applies, to see what doctor and verify say about a path that stopped fitting. */
function rawPolicy(env: TestEnv, value: string): void {
  const raw = rawConnection(env.rt);
  try {
    for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'policy'").all() as { name: string }[]) raw.exec(`DROP TRIGGER "${name}"`);
    raw.prepare('INSERT OR REPLACE INTO policy(id, value, created_at, updated_at) VALUES (?, ?, ?, ?)').run('audit.anchor_path', JSON.stringify(value), 'x', 'x');
  } finally { raw.close(); }
}
