import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Runs a program with a clean environment: only PATH, and the HOME given. Nothing else of the real environment reaches it. */
function runIn(home: string, file: string, args: string[], extraPath = ''): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(file, args, { encoding: 'utf8', env: { PATH: `${extraPath}${extraPath ? ':' : ''}${process.env.PATH}`, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null' } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Clones the working repository (no network: a local path), then lays the working tree over the clone so work not yet committed is installed too. */
function cloneWorkingRepo(into: string): void {
  const clone = runIn(dirname(into), 'git', ['clone', '-q', SOURCE, into]);
  assert.equal(clone.status, 0, clone.stderr);
  const listed = spawnSync('git', ['-C', SOURCE, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
  for (const rel of listed.stdout.split('\0').filter(Boolean)) {
    const from = join(SOURCE, rel);
    if (!existsSync(from) || lstatSync(from).isDirectory()) continue;
    mkdirSync(dirname(join(into, rel)), { recursive: true });
    copyFileSync(from, join(into, rel));
  }
}

test('clone, setup, doctor in an empty HOME with a space in its path', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'acrm-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'h ome');
  const app = join(home, '.agent-crm', 'app');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(dirname(app), { recursive: true });
  chmodSync(dirname(app), 0o700); // as INSTALL.md does: mkdir -p -m 700 ~/.agent-crm
  cloneWorkingRepo(app);
  const launcher = join(app, 'bin', 'acrm');

  const setup = runIn(home, launcher, ['setup', '--agent-name', 'e2e-agent', '--harness', 'claude-code']);
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  const out = JSON.parse(setup.stdout) as { ok: boolean; data: any };
  assert.equal(out.ok, true);
  assert.equal(realpathSync(out.data.home), realpathSync(join(home, '.agent-crm')));
  assert.equal(out.data.agent.role, 'admin');
  const link = join(home, '.local', 'bin', 'acrm');
  assert.equal(out.data.link.status, 'created');
  assert.equal(readlinkSync(link), realpathSync(launcher));
  const skillPath = join(home, '.claude', 'skills', 'agent-crm', 'SKILL.md');
  assert.equal(out.data.skill.status, 'written');
  assert.equal(realpathSync(out.data.skill.path), realpathSync(skillPath));

  // The skill's first example runs from a shell as written, with the spaces in the path.
  const skill = readFileSync(skillPath, 'utf8');
  const brief = skill.split('\n').find((l) => / brief --as e2e-agent$/.test(l));
  assert.ok(brief, 'the skill has the brief line');
  const viaShell = runIn(home, 'sh', ['-c', brief!]);
  assert.equal(viaShell.status, 0, viaShell.stdout + viaShell.stderr);
  assert.equal((JSON.parse(viaShell.stdout) as { ok: boolean }).ok, true);

  // A second setup changes nothing.
  const again = JSON.parse(runIn(home, launcher, ['setup', '--agent-name', 'e2e-agent', '--harness', 'claude-code']).stdout) as { data: any };
  assert.deepEqual([again.data.agent.created, again.data.link.status, again.data.skill.status], [false, 'exists', 'unchanged']);

  // doctor through the linked launcher, with the link's directory on PATH: every check passes.
  const doctor = runIn(home, link, ['doctor'], join(home, '.local', 'bin'));
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  assert.equal(doctor.stdout.trim().split('\n').length, 1);
  const report = JSON.parse(doctor.stdout) as { ok: boolean; data: { ok: boolean; checks: { name: string; ok: boolean; detail: string; fix: string | null }[] } };
  assert.deepEqual(report.data.checks.filter((c) => !c.ok), []);
  assert.equal(report.data.ok, true);
  assert.equal(doctor.stderr, '');
  assert.ok(existsSync(join(home, '.agent-crm', 'crm.db')));
});
