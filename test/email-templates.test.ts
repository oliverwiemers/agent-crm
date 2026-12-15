import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};

async function intro(env: TestEnv): Promise<void> {
  await env.ok('template add', {
    name: 'intro',
    subject: 'Hello {{first_name}}',
    body_text: 'Hi {{ first_name }} {{last_name|}},\nabout {{deal|our work}} at {{company|your team}}.',
    body_html: '<p>Hi {{first_name}} of {{company|your team}}</p>',
  });
}

test('email draft --template fills the placeholders from the person, the person\'s company and the deal; HTML values are escaped', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await intro(env);
  const company = (await env.ok('company add', { name: 'Engines & <Sons>' })).id;
  await env.ok('person add', { name: 'Ada King Lovelace', email: 'ada@example.com', company_id: company });
  const deal = (await env.ok('deal add', { title: 'Pilot' })).id;

  const email = await env.ok('email draft', { to: ['ada@example.com'], template: 'intro', deal_id: deal });
  assert.equal(email.subject, 'Hello Ada');
  assert.equal(email.body_text, 'Hi Ada Lovelace,\nabout Pilot at Engines & <Sons>.');
  assert.equal(email.body_html, '<p>Hi Ada of Engines &amp; &lt;Sons&gt;</p>');
  assert.equal(email.status, 'draft');

  // A value given on the command line wins over the template's.
  const own = await env.ok('email draft', { to: ['ada@example.com'], template: 'intro', subject: 'My own subject' });
  assert.deepEqual([own.subject, own.body_text], ['My own subject', 'Hi Ada Lovelace,\nabout our work at Engines & <Sons>.']);
});

test('a placeholder with no value and no fallback refuses the draft, naming what to link; fallbacks fill the gaps', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await intro(env);
  const err = failure(await env.run('email draft', { to: ['stranger@example.com'], template: 'intro' }));
  assert.equal(err.code, 'validation');
  assert.match(err.message, /uses \{\{first_name\}\}, and the person of this email gives none/);
  assert.match(err.hint, /--person-id/);
  await env.ok('template add', { name: 'cold', subject: 'Hello {{first_name|there}}', body_text: 'Hi {{name|there}}' });
  const cold = await env.ok('email draft', { to: ['stranger@example.com'], template: 'cold' });
  assert.deepEqual([cold.subject, cold.body_text, cold.body_html], ['Hello there', 'Hi there', null]);
  assert.equal(failure(await env.run('email draft', { to: ['x@example.com'], template: 'missing' })).code, 'not_found');
  assert.match(failure(await env.run('email draft', { to: ['x@example.com'] })).message, /subject: is required/);
});

test('templates: unknown placeholders and a multi-line subject are refused when saved; names are unique; upsert by name; reverts work', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const bad = failure(await env.run('template add', { name: 'x', subject: 'Hi {{nick}}', body_text: 'b' }));
  assert.equal(bad.code, 'validation');
  assert.match(bad.hint, /\{\{first_name\}\}/);
  assert.equal(failure(await env.run('template add', { name: 'x', subject: 'a\nb', body_text: 'b' })).code, 'validation');
  assert.equal(failure(await env.run('template add', { name: 'Not A Name', subject: 'a', body_text: 'b' })).code, 'validation');
  await intro(env);
  assert.equal(failure(await env.run('template add', { name: 'intro', subject: 'a', body_text: 'b' })).code, 'conflict');
  const up = await env.run('template upsert', { name: 'intro', subject: 'Hi {{first_name|there}}' });
  assert.ok(up.ok);
  assert.equal((up as { data: { created: boolean; body_html: string } }).data.created, false);
  assert.equal(failure(await env.run('template update', { id: (up as { data: { id: string } }).data.id, body_text: '{{dealname}}' })).code, 'validation');
  assert.deepEqual((await env.ok('template list', { name: 'intro' })).items.map((x: { subject: string }) => x.subject), ['Hi {{first_name|there}}']);
  await env.ok('audit revert', { op: up.op! }, { reason: 'keep the old subject' });
  assert.equal((await env.ok('template list', {})).items[0].subject, 'Hello {{first_name}}');
});
