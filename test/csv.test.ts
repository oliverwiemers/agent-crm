import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';
import { csvCell, parseCsv } from '../src/core/csv.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string; details?: any } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

test('parseCsv reads what spreadsheets write: quotes, doubled quotes, line breaks in cells, CRLF, a BOM, semicolons and tabs', () => {
  assert.deepEqual(parseCsv('﻿name,note\r\n"Lovelace, Ada","said ""hi""\nthen left"\r\n\r\nBob,\r\n'), { header: ['name', 'note'], rows: [['Lovelace, Ada', 'said "hi"\nthen left'], ['Bob', '']] });
  assert.deepEqual(parseCsv('Name;E-Mail\nAda;ada@example.com'), { header: ['Name', 'E-Mail'], rows: [['Ada', 'ada@example.com']] });
  assert.deepEqual(parseCsv('a\tb\n1\t2'), { header: ['a', 'b'], rows: [['1', '2']] });
  assert.deepEqual(parseCsv('a,b\n;;\n,,\n1'), { header: ['a', 'b'], rows: [[';;'], ['1']] }, 'a line of only separators is blank; a short row is fine');
  assert.throws(() => parseCsv('a,b\n"open,2'), /never closes/);
  assert.throws(() => parseCsv('a,b\n1,2,3'), /line 2 of the CSV has 3 cells/);
  assert.throws(() => parseCsv('\n\n'), /empty/);
});

test('csvCell quotes what needs it and defuses formulas', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "x"'), '"say ""x"""');
  assert.equal(csvCell('=HYPERLINK("http://evil.example")'), '"\'=HYPERLINK(""http://evil.example"")"');
  assert.equal(csvCell('+49 30 1234'), "'+49 30 1234");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell(-5), '-5', 'a number is not a formula');
  assert.equal(csvCell(['vip', 'press']), '"vip; press"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(true), 'true');
});

test('batch --run imports a CSV: headers name the arguments, lists split at semicolons, custom.<key> columns, columns mapped or skipped', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('field add', { entity: 'person', key: 'seats', type: 'number' });
  const csv = 'Name;E-Mail;Tags;custom.seats;custom.source;Do Not Email;Firma\nAda Lovelace;ADA@example.com;"vip; press";12;fair;ja;Engines\n"Bob ""B"" Smith";bob@example.com;;;;nein;\n';
  const done = await env.ok('batch', { csv, run: 'person upsert', columns: { 'E-Mail': 'email', Firma: null } }, { reason: 'import the spreadsheet' });
  assert.equal(done.results.length, 2);
  const [ada, bob] = done.results;
  assert.deepEqual([ada.name, ada.email, ada.tags, ada.custom, ada.do_not_email], ['Ada Lovelace', 'ada@example.com', ['vip', 'press'], { seats: 12, source: 'fair' }, true]);
  assert.deepEqual([bob.name, bob.tags, bob.custom, bob.do_not_email], ['Bob "B" Smith', [], {}, false]);
  // The same file again changes nothing new: upsert matches by email.
  await env.ok('batch', { csv, run: 'person upsert', columns: { 'E-Mail': 'email', Firma: null } }, { reason: 'again' });
  assert.equal((await env.ok('person list', {})).items.length, 2);
});

test('a CSV that cannot go in is refused before anything runs; dry-run lists each bad row by its index', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const unknown = failure(await env.run('batch', { csv: 'name,emial\nAda,a@x.example', run: 'person upsert' }, { reason: 'import' }));
  assert.equal(unknown.code, 'validation');
  assert.match(unknown.message, /the column "emial" is not an argument of person upsert/);
  assert.match(unknown.hint, /email/);
  assert.match(unknown.hint, /--columns '\{"emial":"<argument>"\}'/);
  assert.equal(failure(await env.run('batch', { csv: 'name,Name\nA,B', run: 'person add' }, { reason: 'x' })).code, 'validation');
  assert.equal(failure(await env.run('batch', { csv: 'name\n', run: 'person add' }, { reason: 'x' })).code, 'validation');
  assert.equal(failure(await env.run('batch', { csv: 'name\nA', run: 'email send' }, { reason: 'x' })).code, 'usage');
  assert.equal(failure(await env.run('batch', { csv: 'name\nA' }, { reason: 'x' })).code, 'usage');
  assert.equal(failure(await env.run('batch', { run: 'person add', commands: [{ command: 'person add', args: { name: 'A' } }] }, { reason: 'x' })).code, 'usage');
  assert.equal(failure(await env.run('batch', { csv: 'name\nA', run: 'person add', columns: { name: 5 } }, { reason: 'x' })).code, 'validation');

  const dry = await env.ok('batch', { csv: 'title,amount,stage\nPilot,1200,lead\nBig,lots,lead\n,5,lead', run: 'deal add', dry_run: true });
  assert.equal(dry.ok, false);
  assert.deepEqual(dry.errors.map((e: { index: number }) => e.index), [1, 2]);
  const real = failure(await env.run('batch', { csv: 'title,amount\nPilot,1200\nBig,lots', run: 'deal add' }, { reason: 'import' }));
  assert.equal(real.details.index, 1);
  assert.equal((await env.ok('deal list', {})).items.length, 0, 'all or nothing');
});

test('the log keeps a CSV batch as the entries it made', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const run = await env.run('batch', { csv: 'name,email\nAda,ada@example.com', run: 'person upsert' }, { reason: 'import' });
  assert.ok(run.ok);
  const shown = await env.ok('audit show', { op: (run as { op: string }).op });
  assert.deepEqual(shown.args.commands, [{ command: 'person upsert', args: { name: 'Ada', email: 'ada@example.com' } }]);
  assert.equal(shown.args.csv, undefined);
});

test('csv export writes one entity filtered like its list, defuses formulas, and the file imports again unchanged', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const company = (await env.ok('company add', { name: 'Engines' })).id;
  await env.ok('person add', { name: 'Ada, Countess', email: 'ada@example.com', tags: ['vip', 'press'], phone: '+44 20 1234', company_id: company, custom: { note: '=1+1' } });
  await env.ok('person add', { name: 'Bob', email: 'bob@example.com' });
  await env.ok('person add', { name: 'Cy', email: 'cy@example.com', tags: ['vip'] });

  const out = join(env.home, '..', 'vip.csv');
  const done = await env.ok('csv export', { entity: 'person', filter: { tags_any: ['vip'] }, out });
  assert.equal(done.rows, 2);
  assert.ok(done.columns.includes('custom.note'));
  assert.ok(!done.columns.includes('created_at'));
  assert.equal(statSync(done.path).mode & 0o777, 0o600);
  const text = readFileSync(done.path, 'utf8');
  assert.match(text, /"Ada, Countess"/);
  assert.match(text, /'\+44 20 1234/);
  assert.match(text, /'=1\+1/);
  assert.match(text, /"vip; press"/);

  // Back in: nothing new, nothing changed (the apostrophes come off, the id column is skipped, upsert matches by email).
  const before = (await env.ok('person list', {})).items;
  const again = await env.ok('batch', { csv: text, run: 'person upsert' }, { reason: 'round trip' });
  assert.equal(again.results.length, 2);
  const after = (await env.ok('person list', {})).items;
  assert.deepEqual(after.map((p: any) => [p.id, p.name, p.phone, p.tags, p.custom, p.company_id]), before.map((p: any) => [p.id, p.name, p.phone, p.tags, p.custom, p.company_id]));

  // Every entity exports; a bad filter or an existing file is refused.
  for (const entity of ['company', 'deal', 'activity', 'task', 'stakeholder', 'relation']) assert.ok((await env.ok('csv export', { entity })).path.endsWith('.csv'), entity);
  assert.equal(failure(await env.run('csv export', { entity: 'person', filter: { colour: 'red' } })).code, 'validation');
  assert.equal(failure(await env.run('csv export', { entity: 'person', filter: { limit: 5 } })).code, 'validation');
  assert.equal(failure(await env.run('csv export', { entity: 'person', out })).code, 'conflict');
});

test('the command line reads a CSV file for batch --run, and pipes work too', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const file = join(env.home, '..', 'people.csv');
  writeFileSync(file, 'Name,Email\nAda,ada@example.com\n');
  const r = await env.cli(['batch', '--file', file, '--run', 'person upsert', '--reason', 'import', '--as', 'tester']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).data.results[0].email, 'ada@example.com');
  const piped = await env.cli(['batch', '--run', 'person upsert', '--reason', 'import', '--as', 'tester'], 'name,email\nBob,bob@example.com\n');
  assert.equal(piped.code, 0, piped.stdout + piped.stderr);
  assert.equal((await env.ok('person list', {})).items.length, 2);
});
