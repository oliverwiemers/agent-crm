import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRegistry } from '../src/commands/index.ts';
import { ATTEST_FLAG, GATED, commandLine, line } from '../src/core/hint.ts';
import { ungatedLines } from './hint-lines.ts';

/*
 * Every answer a test gets through makeEnv's run, ok and cli, and every MCP reply through mcpSession, is read by ungatedLines (test/helpers.ts),
 * and the end-to-end scenario reads every answer it captured the same way. So every hint, next text and instruction the suite reaches is
 * checked: a command line naming a sensitive command or a send carries --attest-human, and --reason where the command needs one.
 */

test('the hint table names exactly the commands that need the person\'s words or a reason, with the same flags', () => {
  const fromRegistry = Object.fromEntries(buildRegistry().list()
    .filter((d) => d.sensitive || d.sends || d.requiresReason)
    .map((d) => [d.name, { name: d.name, ...(d.sensitive ? { sensitive: true } : {}), ...(d.sends ? { sends: true } : {}), ...(d.requiresReason ? { requiresReason: true } : {}) }]));
  assert.deepEqual(GATED, fromRegistry);
});

test('a hint\'s command line carries --attest-human for a sensitive command or a send, and --reason where it is required', () => {
  assert.equal(line('agent update', 'wendy --role admin'), `acrm agent update wendy --role admin ${ATTEST_FLAG}`);
  assert.equal(line('email send', 'eml_1'), `acrm email send eml_1 --reason "<why>" ${ATTEST_FLAG}`);
  assert.equal(line('audit revert', 'op_1'), 'acrm audit revert op_1 --reason "<why>"');
  assert.equal(line('person list'), 'acrm person list');
  assert.equal(line('suppression remove', 'a@b.example --reason "asked" --attest-human "yes"'), 'acrm suppression remove a@b.example --reason "asked" --attest-human "yes"');
  assert.equal(commandLine({ name: 'x', sensitive: true }), `acrm x ${ATTEST_FLAG}`);
});

test('the checker finds a gated command line without its flags anywhere in an answer, and leaves help texts alone', () => {
  const defs = buildRegistry().list();
  assert.deepEqual(ungatedLines({ ok: false, error: { hint: 'ask an admin to run `acrm agent update` to enable it' } }, defs), ['acrm agent update  (no --attest-human)']);
  assert.deepEqual(ungatedLines({ data: { next: 'then run /opt/acrm/bin/acrm policy set x 1\nmore' } }, defs), ['acrm policy set x 1  (no --attest-human)', 'acrm policy set x 1  (no --reason)']);
  assert.deepEqual(ungatedLines({ data: { hint: `run \`${line('email resolve', 'eml_1 --outcome sent')}\`` } }, defs), []);
  assert.deepEqual(ungatedLines({ data: { hint: 'run `acrm person update per_1`, then `acrm update`' } }, defs), ['acrm update  (no --attest-human)']);
  assert.deepEqual(ungatedLines({ data: { summary: '`acrm agent update`', examples: ['acrm email send x'], text: 'acrm update' } }, defs), []);
});
