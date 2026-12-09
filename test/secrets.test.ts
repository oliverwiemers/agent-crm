import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deleteSecret, readSecret, writeSecret } from '../src/email/secrets.ts';
import { tempRuntime } from './helpers.ts';

const mode = (path: string): number => statSync(path).mode & 0o777;

test('writeSecret creates secrets/ as 0700 and the file as 0600; readSecret reads it back; deleteSecret removes it', (t) => {
  const { rt, dispose } = tempRuntime();
  t.after(dispose);
  assert.equal(readSecret(rt, 'account-acct_1'), null);
  writeSecret(rt, 'account-acct_1', { access_token: 'a', n: 1 });
  assert.equal(mode(rt.paths.secretsDir), 0o700);
  const file = join(rt.paths.secretsDir, 'account-acct_1.json');
  assert.equal(mode(file), 0o600);
  assert.deepEqual(readSecret(rt, 'account-acct_1'), { access_token: 'a', n: 1 });
  writeSecret(rt, 'account-acct_1', { access_token: 'b' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { access_token: 'b' });
  assert.equal(mode(file), 0o600);
  assert.deepEqual(readdirSync(rt.paths.secretsDir), ['account-acct_1.json'], 'no temp file is left behind');
  deleteSecret(rt, 'account-acct_1');
  assert.equal(existsSync(file), false);
  deleteSecret(rt, 'account-acct_1'); // deleting a missing secret is fine
});

test('secret names are limited to [a-z0-9_-]+: a path separator, dots, upper case or an empty name are refused', (t) => {
  const { rt, dispose } = tempRuntime();
  t.after(dispose);
  for (const name of ['../crm', 'a/b', 'a\\b', '..', 'x.json', 'Upper', '', 'a b']) {
    assert.throws(() => writeSecret(rt, name, {}), /secret name/, name);
    assert.throws(() => readSecret(rt, name), /secret name/, name);
    assert.throws(() => deleteSecret(rt, name), /secret name/, name);
  }
  assert.equal(existsSync(join(rt.paths.home, 'crm.json')), false);
});

test('a secret that is not valid JSON reads as null', (t) => {
  const { rt, dispose } = tempRuntime();
  t.after(dispose);
  writeSecret(rt, 'pending-gmail', { status: 'pending' });
  writeFileSync(join(rt.paths.secretsDir, 'pending-gmail.json'), '{"status": "pen');
  assert.equal(readSecret(rt, 'pending-gmail'), null);
});
