import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAUNCHER = join(ROOT, 'bin', 'acrm');
const PUBLISH = join(ROOT, 'scripts', 'anchor-publish.sh');
const VERIFY = join(ROOT, 'scripts', 'anchor-verify.sh');
const AGENT = 'pub';
const DASH = '/bin/dash';
const GOOD_LINE = `1:${'a'.repeat(64)}`;

interface Fx {
  root: string;
  home: string;
  acrmHome: string;
  remote: string;
  clone: string;
}

type Env = Record<string, string | undefined>;

/** The environment for every git call and every script: no real git configuration, an invented identity, a temporary HOME. */
function gitEnv(home: string): Env {
  return {
    PATH: process.env.PATH, HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function clean(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

function git(fx: Fx, cwd: string, args: string[], extra: Env = {}): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: clean({ ...gitEnv(fx.home), ...extra }) });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Runs the launcher against the home of the fixture (or another acrm home). */
function acrm(fx: Fx, args: string[], acrmHome = fx.acrmHome): string {
  const env = { ...gitEnv(fx.home), ACRM_HOME: acrmHome, CLAUDE_CONFIG_DIR: join(fx.home, '.claude') };
  const r = spawnSync(LAUNCHER, args, { encoding: 'utf8', env: clean(env) });
  assert.equal(r.status, 0, `acrm ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}

/** A temporary directory whose name has a space: an acrm home made by setup, an empty bare remote, and a clone of it. */
function makeFixture(t: TestContext): Fx {
  const root = mkdtempSync(join(tmpdir(), 'acrm anchor '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fx: Fx = { root, home: join(root, 'home dir'), acrmHome: join(root, 'acrm home'), remote: join(root, 'remote dir.git'), clone: join(root, 'clone dir') };
  mkdirSync(join(fx.home, '.claude'), { recursive: true });
  acrm(fx, ['setup', '--agent-name', AGENT, '--harness', 'claude-code']);
  git(fx, root, ['init', '--bare', '-q', '-b', 'main', fx.remote]);
  git(fx, root, ['clone', '-q', fx.remote, fx.clone]);
  git(fx, fx.clone, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  return fx;
}

const addPerson = (fx: Fx, name: string): void => { acrm(fx, ['person', 'add', '--name', name, '--as', AGENT]); };

function head(fx: Fx, acrmHome = fx.acrmHome): { db_id: string; seq: number; hash: string } {
  return (JSON.parse(acrm(fx, ['audit', 'head', '--fields', 'db_id,seq,hash', '--as', AGENT], acrmHome)) as { data: { db_id: string; seq: number; hash: string } }).data;
}

interface Result { code: number | null; out: string }

/** Runs one script. Every run must print exactly one line on stdout and nothing on stderr. */
function runScript(fx: Fx, script: string, args: string[], opts: { shell?: string; env?: Env } = {}): Result {
  const env = clean({ ...gitEnv(fx.home), ACRM_HOME: fx.acrmHome, ACRM_AGENT: AGENT, ACRM_BIN: LAUNCHER, ...opts.env });
  const r = spawnSync(opts.shell ?? 'sh', [script, ...args], { cwd: fx.root, encoding: 'utf8', env });
  assert.match(r.stdout, /^(OK|ALARM|ERROR|RETRY): [^\n]+\n$/, `stdout must be exactly one line: ${JSON.stringify(r.stdout)}`);
  assert.equal(r.stderr, '', `stderr must be empty: ${r.stderr}`);
  return { code: r.status, out: r.stdout.trimEnd() };
}

const publish = (fx: Fx, opts: { shell?: string; env?: Env } = {}): Result => runScript(fx, PUBLISH, [fx.clone], opts);
const verifyRemote = (fx: Fx, opts: { shell?: string; env?: Env } = {}): Result => runScript(fx, VERIFY, [fx.remote], opts);

const remoteTip = (fx: Fx): string => {
  const r = spawnSync('git', ['--git-dir', fx.remote, 'rev-parse', '-q', '--verify', 'refs/heads/main'], { encoding: 'utf8', env: clean(gitEnv(fx.home)) });
  return r.status === 0 ? r.stdout.trim() : '';
};
const remoteCount = (fx: Fx): number => Number(git(fx, fx.root, ['--git-dir', fx.remote, 'rev-list', '--count', 'main']));
const remoteFile = (fx: Fx, id: string): string => git(fx, fx.root, ['--git-dir', fx.remote, 'show', `main:anchors/${id}.log`]);
const statePath = (fx: Fx): string => join(fx.acrmHome, 'anchor-publish.state');

/** A second clone of the remote, to play the person who can push there. Commits the files (null removes one) and pushes. */
function otherClone(fx: Fx): string {
  const dir = join(fx.root, 'other clone');
  git(fx, fx.root, ['clone', '-q', fx.remote, dir]);
  return dir;
}

function commitIn(fx: Fx, dir: string, files: Record<string, string | null>, force = false): void {
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) git(fx, dir, ['rm', '-q', '--', rel]);
    else {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
      git(fx, dir, ['add', '--', rel]);
    }
  }
  git(fx, dir, ['commit', '-q', '--allow-empty', '-m', 'change']);
  git(fx, dir, ['push', '-q', ...(force ? ['--force'] : []), 'origin', 'HEAD:refs/heads/main']);
}

/** A fixture with two published lines. */
function twoLines(t: TestContext): { fx: Fx; id: string; lines: string[] } {
  const fx = makeFixture(t);
  addPerson(fx, 'Ann');
  assert.equal(publish(fx).code, 0);
  addPerson(fx, 'Bob');
  assert.equal(publish(fx).code, 0);
  const id = head(fx).db_id;
  return { fx, id, lines: remoteFile(fx, id).split('\n') };
}

test('the output shapes the scripts parse, and the scripts are executable', () => {
  const fx = { root: '', home: '', acrmHome: '', remote: '', clone: '' } as Fx;
  const root = mkdtempSync(join(tmpdir(), 'acrm anchor '));
  try {
    fx.root = root; fx.home = join(root, 'home'); fx.acrmHome = join(root, 'acrm home');
    mkdirSync(join(fx.home, '.claude'), { recursive: true });
    acrm(fx, ['setup', '--agent-name', AGENT, '--harness', 'claude-code']);
    const headOut = acrm(fx, ['audit', 'head', '--fields', 'db_id,seq,hash', '--as', AGENT]);
    assert.match(headOut, /"db_id":"[0-9a-f]{16}"/);
    assert.match(headOut, /"seq":[0-9]+[,}]/);
    assert.match(headOut, /"hash":"[0-9a-f]{64}"/);
    assert.ok(acrm(fx, ['audit', 'verify', '--as', AGENT]).startsWith('{"ok":true,"data":{"ok":true,'));
    const wrong = spawnSync(LAUNCHER, ['audit', 'verify', '--as', 'nobody'], { encoding: 'utf8', env: clean({ ...gitEnv(fx.home), ACRM_HOME: fx.acrmHome }) });
    assert.ok(wrong.stdout.startsWith('{"ok":false,'), wrong.stdout.slice(0, 60));
    for (const script of [PUBLISH, VERIFY]) {
      assert.ok(statSync(script).mode & 0o100, `${script} is not executable`);
      assert.equal(readFileSync(script, 'utf8').split('\n')[0], '#!/bin/sh');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('first publish: one line in the remote, the state file at mode 0600', (t) => {
  const fx = makeFixture(t);
  const h = head(fx);
  const r = publish(fx);
  assert.deepEqual(r, { code: 0, out: `OK: published seq ${h.seq}` });
  assert.equal(remoteFile(fx, h.db_id), `${h.seq}:${h.hash}`);
  assert.equal(remoteCount(fx), 1);
  assert.equal(statSync(statePath(fx)).mode & 0o777, 0o600);
  assert.equal(readFileSync(statePath(fx), 'utf8'), `id=${h.db_id}\ntip=${remoteTip(fx)}\n`);
  assert.equal(git(fx, fx.clone, ['status', '--porcelain']), '');
});

test('nothing new: a second run prints so and adds no commit', (t) => {
  const fx = makeFixture(t);
  assert.equal(publish(fx).code, 0);
  const tip = remoteTip(fx);
  assert.deepEqual(publish(fx), { code: 0, out: 'OK: nothing new' });
  assert.equal(remoteTip(fx), tip);
  assert.equal(remoteCount(fx), 1);
});

test('a new operation publishes a second line and the first stays as it was', (t) => {
  const fx = makeFixture(t);
  publish(fx);
  const id = head(fx).db_id;
  const first = remoteFile(fx, id);
  addPerson(fx, 'Ann');
  const h = head(fx);
  assert.deepEqual(publish(fx), { code: 0, out: `OK: published seq ${h.seq}` });
  assert.equal(remoteFile(fx, id), `${first}\n${h.seq}:${h.hash}`);
  assert.equal(remoteCount(fx), 2);
});

test('anchor-verify.sh against the remote counts the checkpoints', (t) => {
  const { fx } = twoLines(t);
  const h = head(fx);
  assert.deepEqual(verifyRemote(fx), { code: 0, out: `OK: 2 checkpoints, newest seq ${h.seq}` });
  // It writes nothing: the home holds no state it did not hold before and the remote did not move.
  assert.equal(remoteCount(fx), 2);
  // A directory works as well as a remote.
  assert.deepEqual(runScript(fx, VERIFY, [fx.clone]), { code: 0, out: `OK: 2 checkpoints, newest seq ${h.seq}` });
});

test('the same under dash', { skip: !existsSync(DASH) }, (t) => {
  const fx = makeFixture(t);
  const h = head(fx);
  assert.deepEqual(publish(fx, { shell: DASH }), { code: 0, out: `OK: published seq ${h.seq}` });
  addPerson(fx, 'Ann');
  assert.equal(publish(fx, { shell: DASH }).code, 0);
  assert.deepEqual(publish(fx, { shell: DASH }), { code: 0, out: 'OK: nothing new' });
  assert.match(verifyRemote(fx, { shell: DASH }).out, /^OK: 2 checkpoints, newest seq \d+$/);
});

test('rewritten remote history is an alarm and nothing is pushed', (t) => {
  const { fx } = twoLines(t);
  const other = otherClone(fx);
  git(fx, other, ['reset', '-q', '--hard', 'HEAD~1']);
  commitIn(fx, other, {}, true);
  const tip = remoteTip(fx);
  addPerson(fx, 'Cy');
  const r = publish(fx);
  assert.equal(r.code, 1);
  assert.match(r.out, /^ALARM: /);
  assert.equal(remoteTip(fx), tip);
});

const TAMPER: [string, (fx: Fx, other: string, id: string, lines: string[]) => void][] = [
  ['edits a published line', (fx, o, id, l) => commitIn(fx, o, { [`anchors/${id}.log`]: `${l[0]!.replace(/.$/, (c) => (c === '0' ? '1' : '0'))}\n${l[1]}\n` })],
  ['edits a published line and adds a valid one', (fx, o, id, l) => commitIn(fx, o, { [`anchors/${id}.log`]: `${l[0]!.replace(/.$/, (c) => (c === '0' ? '1' : '0'))}\n${l[1]}\n${GOOD_LINE}\n` })],
  ['removes the newest published line', (fx, o, id, l) => commitIn(fx, o, { [`anchors/${id}.log`]: `${l[0]}\n` })],
  ['deletes the file', (fx, o, id) => commitIn(fx, o, { [`anchors/${id}.log`]: null })],
  ['renames the file', (fx, o, id) => { git(fx, o, ['mv', `anchors/${id}.log`, 'anchors/0123456789abcdef.log']); commitIn(fx, o, {}); }],
  ['replaces the file with a link', (fx, o, id) => {
    git(fx, o, ['rm', '-q', `anchors/${id}.log`]);
    mkdirSync(join(o, 'anchors'), { recursive: true });
    symlinkSync('/etc/hosts', join(o, 'anchors', `${id}.log`));
    git(fx, o, ['add', `anchors/${id}.log`]);
    commitIn(fx, o, {});
  }],
  ['adds a line that is not a checkpoint', (fx, o, id, l) => commitIn(fx, o, { [`anchors/${id}.log`]: `${l.join('\n')}\nhello\n` })],
  ['adds a line with a leading zero', (fx, o, id, l) => commitIn(fx, o, { [`anchors/${id}.log`]: `${l.join('\n')}\n01:${'b'.repeat(64)}\n` })],
  ['adds a line with no newline at the end', (fx, o, id, l) => commitIn(fx, o, { [`anchors/${id}.log`]: `${l.join('\n')}\n${GOOD_LINE}` })],
  ['adds another file', (fx, o) => commitIn(fx, o, { 'notes.txt': 'hello\n' })],
  ['adds a file under anchors with another name', (fx, o) => commitIn(fx, o, { 'anchors/readme.log': `${GOOD_LINE}\n` })],
  ['adds a file under a sub-folder of anchors', (fx, o) => commitIn(fx, o, { 'anchors/x/0123456789abcdef.log': `${GOOD_LINE}\n` })],
  ['adds a file whose name ends in a space', (fx, o, id, l) => commitIn(fx, o, { [`anchors/${id}.log `]: `${GOOD_LINE}\n` })],
  ['adds a file in a folder whose name starts with a space', (fx, o, id) => commitIn(fx, o, { [` anchors/${id}.log`]: `${GOOD_LINE}\n` })],
  ['adds a file of another database with a bad line', (fx, o) => commitIn(fx, o, { 'anchors/0123456789abcdef.log': 'nonsense\n' })],
];

test('a commit by someone else that does more than add checkpoint lines is an alarm, and nothing is pushed', (t) => {
  const { fx, id, lines } = twoLines(t);
  const other = otherClone(fx);
  const good = remoteTip(fx);
  addPerson(fx, 'Cy'); // without an alarm, each run below would publish this
  const cases: [string, () => void][] = [
    ...TAMPER.map(([name, change]): [string, () => void] => [name, () => change(fx, other, id, lines)]),
    ['merges two branches', () => {
      git(fx, other, ['checkout', '-q', '-b', 'side']);
      mkdirSync(join(other, 'anchors'), { recursive: true });
      writeFileSync(join(other, 'anchors', '0123456789abcdef.log'), `${GOOD_LINE}\n`);
      git(fx, other, ['add', '.']);
      git(fx, other, ['commit', '-q', '-m', 'side']);
      git(fx, other, ['checkout', '-q', 'main']);
      writeFileSync(join(other, 'anchors', 'fedcba9876543210.log'), `${GOOD_LINE}\n`);
      git(fx, other, ['add', '.']);
      git(fx, other, ['commit', '-q', '-m', 'main']);
      git(fx, other, ['merge', '-q', '--no-ff', '-m', 'merge', 'side']);
      git(fx, other, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    }],
  ];
  for (const [name, change] of cases) {
    change();
    const tip = remoteTip(fx);
    assert.notEqual(tip, good, `${name}: the change did not reach the remote`);
    const r = publish(fx);
    assert.equal(r.code, 1, `a commit that ${name}: ${r.out}`);
    assert.match(r.out, /^ALARM: /, name);
    assert.equal(remoteTip(fx), tip, `${name}: something was pushed`);
    // Put the remote back as it was, for the next case.
    git(fx, other, ['checkout', '-q', 'main']);
    git(fx, other, ['reset', '-q', '--hard', good]);
    git(fx, other, ['push', '-q', '--force', 'origin', 'HEAD:refs/heads/main']);
  }
  // With the remote back as it was, the same run publishes.
  assert.equal(publish(fx).code, 0);
});

test('lines added to the file of another database are none of its business', (t) => {
  const { fx } = twoLines(t);
  const other = otherClone(fx);
  commitIn(fx, other, { 'anchors/0123456789abcdef.log': `${GOOD_LINE}\n` });
  commitIn(fx, other, { 'anchors/0123456789abcdef.log': `${GOOD_LINE}\n2:${'c'.repeat(64)}\n` });
  addPerson(fx, 'Cy');
  const h = head(fx);
  assert.deepEqual(publish(fx), { code: 0, out: `OK: published seq ${h.seq}` });
});

test('a clone made while the remote was empty still publishes after someone else pushed first', (t) => {
  const fx = makeFixture(t);
  commitIn(fx, otherClone(fx), { 'anchors/0123456789abcdef.log': `${GOOD_LINE}\n` });
  const h = head(fx);
  assert.deepEqual(publish(fx), { code: 0, out: `OK: published seq ${h.seq}` });
  assert.equal(remoteFile(fx, h.db_id), `${h.seq}:${h.hash}`);
  assert.equal(remoteCount(fx), 2);
});

test('a database that no longer matches the published file is an alarm', (t) => {
  const fx = makeFixture(t);
  addPerson(fx, 'Ann');
  assert.equal(publish(fx).code, 0);
  const db = join(fx.acrmHome, 'crm.db');
  assert.ok(!existsSync(`${db}-wal`), 'the copy below would miss a write-ahead log');
  const old = join(fx.root, 'old.db');
  copyFileSync(db, old);
  addPerson(fx, 'Bob');
  assert.equal(publish(fx).code, 0);
  const tip = remoteTip(fx);
  copyFileSync(old, db); // a restored old backup
  const r = publish(fx);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^ALARM: /);
  assert.equal(remoteTip(fx), tip);
  const v = verifyRemote(fx);
  assert.equal(v.code, 1, v.out);
  assert.match(v.out, /^ALARM: /);
  // The line names the command that reproduces the check, with the paths quoted and the clone left as a placeholder.
  assert.ok(v.out.includes(`"${LAUNCHER}" audit verify --check-file "<clone>/anchors/${head(fx).db_id}.log" --as ${AGENT}`), v.out);
});

test('another database is an alarm', (t) => {
  const fx = makeFixture(t);
  assert.equal(publish(fx).code, 0);
  const second = join(fx.root, 'second home');
  acrm(fx, ['setup', '--agent-name', AGENT, '--harness', 'claude-code'], second);
  copyFileSync(statePath(fx), join(second, 'anchor-publish.state'));
  const tip = remoteTip(fx);
  const r = publish(fx, { env: { ACRM_HOME: second } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^ALARM: /);
  assert.equal(remoteTip(fx), tip);
});

test('anchor-verify.sh with a file that belongs to no database is an alarm', (t) => {
  const fx = makeFixture(t);
  const r = verifyRemote(fx); // the remote is empty
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^ALARM: /);
  assert.equal(existsSync(statePath(fx)), false);
});

test('an unreachable remote is RETRY, and the next run publishes', (t) => {
  const fx = makeFixture(t);
  assert.equal(publish(fx).code, 0);
  addPerson(fx, 'Ann');
  const away = `${fx.remote}.away`;
  renameSync(fx.remote, away);
  const p = publish(fx);
  assert.equal(p.code, 3, p.out);
  assert.match(p.out, /^RETRY: /);
  const v = verifyRemote(fx);
  assert.equal(v.code, 3, v.out);
  assert.match(v.out, /^RETRY: /);
  renameSync(away, fx.remote);
  const h = head(fx);
  assert.deepEqual(publish(fx), { code: 0, out: `OK: published seq ${h.seq}` });
});

test('a push that fails is RETRY, the commit stays, and the next run pushes it', (t) => {
  const fx = makeFixture(t);
  assert.equal(publish(fx).code, 0);
  addPerson(fx, 'Ann');
  const hook = join(fx.remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const tipBefore = remoteTip(fx);
  const p = publish(fx);
  assert.equal(p.code, 3, p.out);
  assert.match(p.out, /^RETRY: /);
  assert.equal(remoteTip(fx), tipBefore);
  assert.equal(git(fx, fx.clone, ['rev-list', '--count', 'origin/main..HEAD']), '1');
  rmSync(hook);
  assert.deepEqual(publish(fx), { code: 0, out: 'OK: nothing new' }); // the waiting commit already holds the newest line
  assert.equal(remoteTip(fx), git(fx, fx.clone, ['rev-parse', 'HEAD']));
  assert.equal(remoteCount(fx), 2);
});

test('a state from another repository is an alarm that names the state file, and removing it starts again', (t) => {
  const fx = makeFixture(t);
  assert.equal(publish(fx).code, 0);
  const remote2 = join(fx.root, 'second remote.git');
  const clone2 = join(fx.root, 'second clone');
  git(fx, fx.root, ['init', '--bare', '-q', '-b', 'main', remote2]);
  git(fx, fx.root, ['clone', '-q', remote2, clone2]);
  git(fx, clone2, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  addPerson(fx, 'Ann');
  const r = runScript(fx, PUBLISH, [clone2]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^ALARM: .*anchor-publish\.state/);
  assert.equal(git(fx, fx.root, ['--git-dir', remote2, 'rev-list', '--all', '--count']), '0');
  rmSync(statePath(fx));
  const h = head(fx);
  assert.deepEqual(runScript(fx, PUBLISH, [clone2]), { code: 0, out: `OK: published seq ${h.seq}` });
});

test('an anchors path that is a file in the clone is ERROR with one line', (t) => {
  const fx = makeFixture(t);
  commitIn(fx, otherClone(fx), { anchors: 'not a folder\n' });
  const r = publish(fx);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /^ERROR: /);
  assert.equal(remoteCount(fx), 1);
});

test('a command that fails where the script did not expect it still ends in one ERROR line, never exit 1', (t) => {
  const fx = makeFixture(t);
  mkdirSync(join(fx.clone, 'anchors'), { mode: 0o500 }); // the new file cannot be made there
  const r = publish(fx);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /^ERROR: /);
  assert.equal(remoteTip(fx), '');
});

test('a directory argument that starts with a dash is a directory, not an option', (t) => {
  const fx = makeFixture(t);
  git(fx, fx.root, ['clone', '-q', '--', fx.remote, '-clone']);
  git(fx, join(fx.root, '-clone'), ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const h = head(fx);
  assert.deepEqual(runScript(fx, PUBLISH, ['-clone']), { code: 0, out: `OK: published seq ${h.seq}` });
});

test('a first publish whose push fails against an empty remote is pushed by the next run', (t) => {
  const fx = makeFixture(t);
  const hook = join(fx.remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const p = publish(fx);
  assert.equal(p.code, 3, p.out);
  assert.equal(remoteTip(fx), '');
  rmSync(hook);
  const h = head(fx);
  assert.deepEqual(publish(fx), { code: 0, out: 'OK: nothing new' });
  assert.equal(remoteFile(fx, h.db_id), `${h.seq}:${h.hash}`);
  assert.equal(remoteCount(fx), 1);
});

test('a lost state file: the next run says OK and writes it again', (t) => {
  const fx = makeFixture(t);
  assert.equal(publish(fx).code, 0);
  rmSync(statePath(fx));
  const r = publish(fx);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^OK: /);
  assert.ok(existsSync(statePath(fx)));
  assert.equal(statSync(statePath(fx)).mode & 0o777, 0o600);
  // A state file that is not the two expected lines counts as lost too, and the line says so.
  writeFileSync(statePath(fx), 'garbage\n');
  const again = publish(fx);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /^OK: .*started again/);
  assert.match(readFileSync(statePath(fx), 'utf8'), /^id=[0-9a-f]{16}\ntip=[0-9a-f]{40,64}\n$/);
});

test('without the state file the history checks are skipped, and the database is still verified', (t) => {
  const { fx } = twoLines(t);
  rmSync(statePath(fx));
  const other = otherClone(fx);
  commitIn(fx, other, { 'notes.txt': 'x\n' });
  // With the state lost, nothing says the extra file is wrong. The line still verifies against the database.
  const r = publish(fx);
  assert.equal(r.code, 0, r.out);
});

test('usage and setup problems are ERROR, exit 2', (t) => {
  const fx = makeFixture(t);
  const expectError = (r: Result): void => { assert.equal(r.code, 2, r.out); assert.match(r.out, /^ERROR: /); };
  expectError(runScript(fx, PUBLISH, []));
  expectError(runScript(fx, PUBLISH, [fx.clone, 'extra']));
  expectError(runScript(fx, VERIFY, []));
  const plain = join(fx.root, 'plain dir');
  mkdirSync(plain);
  expectError(runScript(fx, PUBLISH, [plain]));
  expectError(runScript(fx, PUBLISH, [join(fx.root, 'missing')]));
  expectError(publish(fx, { env: { ACRM_AGENT: undefined } }));
  expectError(runScript(fx, VERIFY, [fx.remote], { env: { ACRM_AGENT: undefined } }));
  expectError(publish(fx, { env: { ACRM_AGENT: 'nobody' } }));
  expectError(publish(fx, { env: { ACRM_AGENT: 'a\nb' } }));
  expectError(runScript(fx, VERIFY, [fx.remote], { env: { ACRM_AGENT: 'a b' } }));
  expectError(publish(fx, { env: { ACRM_BIN: join(fx.root, 'no launcher') } }));
  expectError(runScript(fx, VERIFY, [fx.remote], { env: { ACRM_BIN: join(fx.root, 'no launcher') } }));
  // A wrong agent name is not tampering.
  assert.match(publish(fx, { env: { ACRM_AGENT: 'nobody' } }).out, /^ERROR: /);
  // Uncommitted changes in the clone.
  writeFileSync(join(fx.clone, 'scratch.txt'), 'x');
  expectError(publish(fx));
  assert.equal(remoteTip(fx), '');
});

test('a clone with no origin, a detached HEAD, or a diverged branch is ERROR and changes nothing', (t) => {
  const fx = makeFixture(t);
  const expectError = (r: Result): void => { assert.equal(r.code, 2, r.out); assert.match(r.out, /^ERROR: /); };
  const lone = join(fx.root, 'lone');
  git(fx, fx.root, ['init', '-q', '-b', 'main', lone]);
  expectError(runScript(fx, PUBLISH, [lone]));

  assert.equal(publish(fx).code, 0);
  const sha = git(fx, fx.clone, ['rev-parse', 'HEAD']);
  git(fx, fx.clone, ['checkout', '-q', '--detach']);
  expectError(publish(fx));
  git(fx, fx.clone, ['checkout', '-q', 'main']);

  // The remote moves (a valid commit by someone else) and the clone has a commit of its own that is not on the remote.
  const other = otherClone(fx);
  commitIn(fx, other, { 'anchors/0123456789abcdef.log': `${GOOD_LINE}\n` });
  mkdirSync(join(fx.clone, 'anchors'), { recursive: true });
  writeFileSync(join(fx.clone, 'anchors', 'fedcba9876543210.log'), `${GOOD_LINE}\n`);
  git(fx, fx.clone, ['add', '.']);
  git(fx, fx.clone, ['commit', '-q', '-m', 'local']);
  const local = git(fx, fx.clone, ['rev-parse', 'HEAD']);
  const tip = remoteTip(fx);
  addPerson(fx, 'Ann');
  expectError(publish(fx));
  assert.equal(git(fx, fx.clone, ['rev-parse', 'HEAD']), local);
  assert.equal(remoteTip(fx), tip);
  assert.notEqual(local, sha);
});

test('a local commit that edits a published line is an alarm and is not pushed', (t) => {
  const { fx, id, lines } = twoLines(t);
  writeFileSync(join(fx.clone, 'anchors', `${id}.log`), `${lines[0]}\n`);
  git(fx, fx.clone, ['commit', '-q', '-a', '-m', 'by hand']);
  const tip = remoteTip(fx);
  addPerson(fx, 'Cy');
  const r = publish(fx);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^ALARM: /);
  assert.equal(remoteTip(fx), tip);
});

test('without a git identity the commit fails: ERROR, and the clone is as it was', (t) => {
  const fx = makeFixture(t);
  assert.equal(publish(fx).code, 0);
  addPerson(fx, 'Ann');
  const tip = remoteTip(fx);
  const noIdentity: Env = {
    GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.useConfigOnly', GIT_CONFIG_VALUE_0: 'true',
  };
  const r = publish(fx, { env: noIdentity });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /^ERROR: .*identity/);
  assert.equal(git(fx, fx.clone, ['status', '--porcelain']), '');
  assert.equal(remoteTip(fx), tip);
  // And the same for the very first publish, where the file is new.
  const fresh = makeFixture(t);
  const r2 = publish(fresh, { env: noIdentity });
  assert.equal(r2.code, 2, r2.out);
  assert.equal(git(fresh, fresh.clone, ['status', '--porcelain']), '');
  assert.equal(existsSync(join(fresh.clone, 'anchors', `${head(fresh).db_id}.log`)), false);
  assert.equal(existsSync(statePath(fresh)), false);
});

test('an unplugged anchor folder makes audit verify fail, and the script says ALARM', (t) => {
  const fx = makeFixture(t);
  const drive = mkdtempSync(join(tmpdir(), 'acrm drive '));
  t.after(() => rmSync(drive, { recursive: true, force: true }));
  acrm(fx, ['policy', 'set', 'audit.anchor_path', join(drive, 'anchor.txt'), '--as', AGENT, '--reason', 'test', '--attest-human', 'the owner said so']);
  rmSync(drive, { recursive: true, force: true });
  const r = publish(fx);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^ALARM: audit verify did not pass/);
  assert.equal(remoteTip(fx), '');
});
