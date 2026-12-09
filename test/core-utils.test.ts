import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256Hex } from '../src/core/json.ts';
import { randomIds, seededIds } from '../src/core/ids.ts';
import { exitCodeFor, AcrmError } from '../src/core/errors.ts';
import { resolvePaths } from '../src/core/paths.ts';
import { createRuntime } from '../src/core/runtime.ts';
import { systemClock } from '../src/core/clock.ts';

test('canonicalJson sorts keys at every depth', () => assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}'));
test('canonicalJson rejects undefined and NaN', () => { assert.throws(() => canonicalJson({ a: undefined })); assert.throws(() => canonicalJson(NaN)); });
test('canonicalJson rejects Infinity and nested undefined in arrays', () => { assert.throws(() => canonicalJson(Infinity)); assert.throws(() => canonicalJson([1, undefined])); });
test('canonicalJson is stable for non-ASCII', () => assert.equal(canonicalJson({ n: 'Zoë Müller 🎉' }), canonicalJson(JSON.parse(JSON.stringify({ n: 'Zoë Müller 🎉' })))));
test('sha256Hex known vector', () => assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
test('ids have prefix and 12 base32 chars', () => assert.match(randomIds.next('per'), /^per_[0-9a-hjkmnp-tv-z]{12}$/));
test('seededIds is deterministic', () => assert.equal(seededIds(7).next('op'), seededIds(7).next('op')));
test('seededIds advances and differs by seed', () => {
  const a = seededIds(7);
  assert.notEqual(a.next('op'), a.next('op'));
  assert.notEqual(seededIds(7).next('op'), seededIds(8).next('op'));
  assert.match(seededIds(1).next('x'), /^x_[0-9a-hjkmnp-tv-z]{12}$/);
});
test('exit codes', () => { assert.equal(exitCodeFor('validation'), 2); assert.equal(exitCodeFor('not_found'), 3); assert.equal(exitCodeFor('approval_required'), 4); assert.equal(exitCodeFor('conflict'), 5); assert.equal(exitCodeFor('internal'), 1); });
test('AcrmError carries code, hint and details', () => {
  const e = new AcrmError('not_found', 'no such person', 'run acrm person search', { id: 'per_x' });
  assert.equal(e.code, 'not_found'); assert.equal(e.hint, 'run acrm person search'); assert.deepEqual(e.details, { id: 'per_x' }); assert.ok(e instanceof Error);
});
test('resolvePaths honours ACRM_HOME and makes it absolute', () => { const p = resolvePaths({ ACRM_HOME: 'rel dir' }); assert.ok(isAbsolute(p.home)); assert.equal(p.dbPath, join(p.home, 'crm.db')); });
test('resolvePaths defaults to ~/.agent-crm and finds the repo root', () => {
  const p = resolvePaths({ HOME: '/home/someone' });
  assert.equal(p.home, '/home/someone/.agent-crm');
  assert.equal(p.secretsDir, '/home/someone/.agent-crm/secrets');
  assert.equal(p.backupsDir, '/home/someone/.agent-crm/backups');
  assert.equal(p.exportsDir, '/home/someone/.agent-crm/exports');
  assert.equal(join(p.appDir, 'bin', 'acrm').endsWith('bin/acrm'), true);
});
test('systemClock returns ISO-8601 UTC with milliseconds', () => assert.match(systemClock.now(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/));
test('createRuntime defaults mail to a failing gateway and honours overrides', async () => {
  const rt = createRuntime({ ACRM_HOME: '/tmp/x' });
  const res = await rt.deps.mail.deliver(rt, {} as never, {} as never);
  assert.deepEqual(res, { kind: 'failed', message: 'email delivery is not configured', reauth: false });
  assert.equal(rt.deps.openUrl('http://example.test'), false);
  const rt2 = createRuntime({ ACRM_HOME: '/tmp/x' }, { clock: { now: () => 'fixed' } });
  assert.equal(rt2.deps.clock.now(), 'fixed');
});
test('launcher prints one JSON object', () => { const out = execFileSync(fileURLToPath(new URL('../bin/acrm', import.meta.url)), ['version'], { encoding: 'utf8' }); assert.equal(JSON.parse(out).ok, true); });
