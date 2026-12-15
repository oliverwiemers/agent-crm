import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { makeEnv, withOp } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import type { Envelope } from '../src/core/types.ts';
import { verifyChain } from '../src/core/audit.ts';
import { diffAudited, replayInto } from '../src/core/replay.ts';

const failure = (e: Envelope): { code: string; message: string; hint: string } => {
  assert.equal(e.ok, false, `expected a failure: ${JSON.stringify(e)}`);
  return (e as { error: { code: string; message: string; hint: string } }).error;
};
const ATTEST = { reason: 'deletion request of 2026-03-01', attestHuman: 'yes, erase her as she asked' };

/** Every stored text of the log, the access log and the idempotency table, joined. */
function logText(env: TestEnv): string {
  const db = env.openRaw();
  try {
    const parts: string[] = [];
    for (const [table, cols] of [['audit_op', ['args', 'result_summary', 'reason', 'attest_human']], ['audit_change', ['"before"', '"after"']], ['access_log', ['args', 'result_summary']], ['idempotency', ['envelope']]] as const) {
      for (const r of db.raw.prepare(`SELECT ${cols.join(', ')} FROM ${table}`).all() as Record<string, unknown>[]) parts.push(...Object.values(r).map((v) => String(v)));
    }
    for (const r of db.raw.prepare('SELECT text FROM search_index').all() as { text: string }[]) parts.push(r.text);
    return parts.join('\n');
  } finally { db.close(); }
}

async function world(env: TestEnv): Promise<{ ada: string; bob: string; company: string; deal: string }> {
  const company = (await env.ok('company add', { name: 'Engines' })).id;
  const ada = (await env.ok('person add', { name: 'Ada Lovelace', email: 'ada@example.com', phone: '+44 20 7946 0000', company_id: company, tags: ['vip'] })).id;
  const bob = (await env.ok('person add', { name: 'Bob Byron', email: 'bob@example.com', company_id: company })).id;
  const deal = (await env.ok('deal add', { title: 'Pilot', person_id: ada, company_id: company })).id;
  await env.ok('person update', { id: ada, title: 'Countess' }, { reason: 'Ada Lovelace told me at the fair' });
  await env.ok('activity add', { person_id: ada, kind: 'call', body: 'Ada asked about pricing' });
  await env.ok('activity add', { company_id: company, body: 'Company note with no person' });
  await env.ok('task add', { title: 'Send Ada Lovelace the quote', person_id: ada, deal_id: deal });
  await env.ok('stakeholder add', { deal_id: deal, person_id: ada, role: 'champion' });
  await env.ok('relation add', { person_id: bob, kind: 'reports_to', other_person_id: ada });
  await env.ok('email record', { to: ['ada@example.com'], subject: 'Your quote', body_text: 'Dear Ada Lovelace, ...' });
  await env.ok('email received', { from: 'ada@example.com', subject: 'Re: Your quote', body_text: 'Thanks! Ada', message_id: '<a1@example.com>' });
  await env.ok('batch', { commands: [{ command: 'person upsert', args: { name: 'Cy', email: 'cy@example.com' } }, { command: 'person update', args: { id: ada, phone: '+44 20 7946 0000' } }] }, { reason: 'import' });
  await env.ok('search', { query: 'ada@example.com' });
  await env.ok('person get', { id: ada });
  return { ada, bob, company, deal };
}

test('person export writes everything about one person to a 0600 JSON file', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { ada } = await world(env);
  const done = await env.ok('person export', { id: ada });
  const data = JSON.parse(readFileSync(done.path, 'utf8'));
  assert.equal(data.person.name, 'Ada Lovelace');
  assert.equal(data.company.name, 'Engines');
  assert.deepEqual([data.deals.length, data.stakeholder_of.length, data.relations.length, data.activities.length, data.tasks.length, data.emails.length], [1, 1, 1, 3, 1, 2]);
  assert.ok(data.history.length >= 3);
  assert.equal(data.history[0].after.name, 'Ada Lovelace');
  assert.equal(done.counts.emails, 2);
});

test('person erase deletes the person and what is theirs, blanks them in the log, and audit verify still holds', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { ada, bob, company, deal } = await world(env);
  const headBefore = (await env.ok('audit verify', {})).head;
  assert.match(logText(env), /Ada Lovelace/);

  assert.equal(failure(await env.run('person erase', { id: ada }, { reason: 'x' })).code, 'attestation_required');
  const erased = await env.run('person erase', { id: ada }, ATTEST);
  assert.ok(erased.ok, JSON.stringify(erased));
  const result = (erased as { data: any }).data;
  assert.match(result.id, /^era_/);
  assert.deepEqual(result.deleted, { stakeholders: 1, relations: 1, activities: 3, tasks: 1, emails: 2, people: 1 });
  assert.deepEqual(result.unlinked_deals, [deal]);
  assert.ok(result.log.images_blanked >= 8);
  assert.ok(result.log.fields_blanked >= 2);

  // Nothing of hers is left: rows, log, access log, idempotency answers, search index.
  const text = logText(env);
  for (const s of ['Ada Lovelace', 'ada@example.com', '+44 20 7946 0000', 'Ada asked about pricing', 'Dear Ada', 'Countess']) assert.ok(!text.includes(s), `${s} is still stored`);
  assert.equal(failure(await env.run('person get', { id: ada })).code, 'not_found');
  assert.equal((await env.ok('deal get', { id: deal })).person_id, null);
  assert.equal((await env.ok('person get', { id: bob })).name, 'Bob Byron');
  assert.equal((await env.ok('activity list', { company_id: company })).items.length, 1);
  assert.equal((await env.ok('email list', {})).items.length, 0);
  assert.equal((await env.ok('search', { query: 'Ada' })).total, 0);

  // The chain: same stored hashes, so the head before the erase still links; every entry verifies or is reported as blanked.
  const verify = await env.ok('audit verify', {});
  assert.equal(verify.ok, true, JSON.stringify(verify.problems));
  assert.ok(verify.redacted_ops >= 6);
  const db = env.openRaw();
  try {
    assert.ok(db.raw.prepare('SELECT 1 FROM audit_op WHERE hash = ?').get(headBefore), 'the old head is still in the chain, unchanged');
    // The log still rebuilds the database.
    const target = new DatabaseSync(':memory:');
    replayInto(db.raw, target);
    assert.deepEqual(diffAudited(db.raw, target), []);
    target.close();
  } finally { db.close(); }

  // An erased entry cannot be reverted; the erasure itself cannot either.
  const raw = env.openRaw();
  const herActivityOp = (raw.raw.prepare("SELECT o.id FROM audit_op o WHERE o.command = 'activity add' AND EXISTS (SELECT 1 FROM audit_redaction r WHERE r.op_id = o.id)").get() as { id: string }).id;
  raw.close();
  const refused = failure(await env.run('audit revert', { op: herActivityOp }, { reason: 'try' }));
  assert.equal(refused.code, 'not_revertible');
  assert.equal(failure(await env.run('audit revert', { op: (erased as { op: string }).op }, { reason: 'try' })).code, 'not_revertible');
  assert.equal(failure(await env.run('person erase', { id: ada }, ATTEST)).code, 'not_found');
});

test('the log guards let only a listed blanking through; tampering is still caught', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { ada } = await world(env);
  await env.ok('person erase', { id: ada }, ATTEST);
  const db = env.openRaw();
  try {
    assert.throws(() => db.raw.exec("UPDATE audit_change SET \"after\" = '{}' WHERE id = (SELECT max(id) FROM audit_change WHERE tbl = 'companies')"), /append-only/);
    assert.throws(() => db.raw.exec("UPDATE audit_op SET command = 'x' WHERE seq = 3"), /append-only/);
    assert.throws(() => db.raw.exec('DELETE FROM audit_redaction'), /append-only/);
    // A blanking listed by no erasure is an alteration: list it first (as a tamperer could), and verify still names it.
    const victim = db.raw.prepare("SELECT c.id, c.op_id FROM audit_change c WHERE tbl = 'companies' ORDER BY id LIMIT 1").get() as { id: number; op_id: string };
    withOp(env.rt, db, () => {
      db.raw.prepare("INSERT INTO audit_redaction(by_op, op_id, change_id, field, ts) VALUES ('op_fake', ?, ?, 'after', 'x')").run(victim.op_id, victim.id);
      db.raw.prepare("UPDATE audit_change SET \"after\" = '{\"name\":\"Evil\"}' WHERE id = ?").run(victim.id);
    });
    const report = verifyChain(db.raw);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((p) => /not a later successful person erase/.test(p.detail)), JSON.stringify(report.problems));
  } finally { db.close(); }
});

test('what an entry about her said is blanked whatever it was, a late retry replays the blanked answer, and a blanked entry is sealed', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const added = await env.ok('person add', { name: 'Ada Lovelace', email: 'ada@example.com' }, { idempotencyKey: 'add-ada' });
  const anchor = await env.ok('audit head', {});
  await env.ok('person update', { id: added.id, custom: { favourite_dish: 'Bigos with plums' }, tags: ['opera-fan'] });
  await env.ok('person add', { name: 'Bob Byron', custom: { favourite_dish: 'Stew' } });
  await env.ok('person erase', { id: added.id }, ATTEST);

  const text = logText(env);
  for (const s of ['Bigos with plums', 'opera-fan', 'Ada Lovelace']) assert.ok(!text.includes(s), `${s} is still stored`);
  assert.ok(text.includes('Stew'), 'entries about others keep their words');
  // An anchor taken at an entry that was blanked since still holds.
  const anchored = await env.ok('audit verify', { anchor_seq: anchor.seq, anchor_hash: anchor.hash });
  assert.equal(anchored.anchor.ok, true, JSON.stringify(anchored.anchor));
  assert.equal(anchored.ok, true);

  // The key stays claimed: the same call replays the blanked answer (she is not added again), another call is a conflict.
  const again = await env.ok('person add', { name: 'Ada Lovelace', email: 'ada@example.com' }, { idempotencyKey: 'add-ada' });
  assert.deepEqual([again.id, again.name], [added.id, '[erased]']);
  assert.equal(failure(await env.run('person get', { id: added.id })).code, 'not_found');
  assert.equal(failure(await env.run('person add', { name: 'Someone else' }, { idempotencyKey: 'add-ada' })).code, 'idempotency_conflict');

  // Every field the erasure left alone is still checked: the blanked entry must hash to the seal the erasure recorded.
  const db = new DatabaseSync(env.rt.paths.dbPath);
  try {
    db.exec('DROP TRIGGER acrm_audit_op_upd');
    db.prepare("UPDATE audit_op SET ts = '2000-01-01T00:00:00.000Z' WHERE command = 'person update'").run();
    const report = verifyChain(db);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((p) => /not to the seal/.test(p.detail)), JSON.stringify(report.problems));
  } finally { db.close(); }
});

test('person erase needs an admin', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wrt', kind: 'x', role: 'writer' });
  const ada = (await env.ok('person add', { name: 'Ada' })).id;
  assert.equal(failure(await env.run('person erase', { id: ada }, { ...ATTEST, as: 'wrt' })).code, 'permission_denied');
  void join;
});
