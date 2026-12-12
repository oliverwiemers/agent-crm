import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRegistry } from '../src/commands/index.ts';
import { Registry } from '../src/core/registry.ts';
import type { CommandDef } from '../src/core/registry.ts';
import type { Envelope } from '../src/core/types.ts';
import { makeEnv, rawConnection } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type Row = Record<string, any>;
const failure = (e: Envelope) => {
  assert.equal(e.ok, false, JSON.stringify(e));
  return (e as Extract<Envelope, { ok: false }>).error;
};
const HOUR = 3_600_000;

/** tester (admin) and wendy (writer) both write; wendy also makes one failed call. Returns the ids the tests need. */
async function busy(env: TestEnv) {
  await env.ok('agent register', { name: 'wendy', kind: 'claude-code' });
  const ada = await env.ok('person add', { name: 'Ada', email: 'ada@example.com' }, { reason: 'met at the conference' });
  env.clock.advance(2 * HOUR);
  const acme = await env.ok('company add', { name: 'Acme', domain: 'acme.example' }, { as: 'wendy', reason: 'new account' });
  env.clock.advance(HOUR);
  const bad = await env.run('person add', { name: '' }, { as: 'wendy' });
  failure(bad);
  env.clock.advance(HOUR);
  const deal = await env.ok('deal add', { title: 'Pilot', amount: 1000, company_id: acme.id }, { reason: 'first quote' });
  return { ada, acme, deal, badOp: bad.op! };
}

test('audit log filters: agent, since relative, command prefix, entity, failed_only', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { acme, badOp } = await busy(env);

  const all = await env.ok('audit log', { limit: 500 });
  assert.equal(all.next_cursor, null);
  const seqs = all.items.map((i: Row) => i.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => b - a), 'newest first');
  assert.ok(all.items.some((i: Row) => i.command === 'system.migrate'), 'migration steps are in the log');

  const wendy = await env.ok('audit log', { agent: 'wendy' });
  assert.ok(wendy.items.length >= 2);
  assert.ok(wendy.items.every((i: Row) => i.agent === 'wendy'));

  // now is +4h: 90m back reaches the failed call at +3h and the deal add, not the company add at +2h
  const recent = await env.ok('audit log', { since: '90m' });
  assert.deepEqual(recent.items.map((i: Row) => i.command), ['deal add', 'person add']);
  const day = await env.ok('audit log', { since: '24h', agent: 'wendy', command: 'person' });
  assert.deepEqual(day.items.map((i: Row) => i.command), ['person add']);
  assert.equal(day.items[0].ok, false);
  assert.equal(day.items[0].op, badOp);
  assert.equal(day.items[0].error_code, 'validation');

  const until = await env.ok('audit log', { agent: 'tester', command: 'person add', until: '2026-01-01T01:00:00Z' });
  assert.equal(until.items.length, 1);
  assert.equal(until.items[0].reason, 'met at the conference');

  const prefix = await env.ok('audit log', { command: 'company' });
  assert.deepEqual(prefix.items.map((i: Row) => i.command), ['company add']);
  const none = await env.ok('audit log', { command: 'ompany' });
  assert.deepEqual(none.items, []);

  const entity = await env.ok('audit log', { entity: acme.id });
  assert.deepEqual(entity.items.map((i: Row) => i.command), ['company add']);
  assert.equal(entity.items[0].change_count, 1);

  const failed = await env.ok('audit log', { failed_only: true });
  assert.ok(failed.items.length >= 1);
  assert.ok(failed.items.every((i: Row) => i.ok === false && i.error_code !== null));

  const page1 = await env.ok('audit log', { limit: 3 });
  assert.equal(page1.items.length, 3);
  assert.notEqual(page1.next_cursor, null);
  const page2 = await env.ok('audit log', { limit: 500, cursor: page1.next_cursor });
  assert.deepEqual([...page1.items, ...page2.items].map((i: Row) => i.seq), all.items.map((i: Row) => i.seq));

  assert.equal(failure(await env.run('audit log', { since: 'yesterday' })).code, 'validation');
  assert.equal(failure(await env.run('audit log', { since: '2026-02-30T00:00:00Z' })).code, 'validation');
  assert.equal(failure(await env.run('audit log', { cursor: 'nope' })).code, 'validation');
});

test('include_reads merges access_log by time and marks reads', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await busy(env);
  env.clock.advance(1000);
  await env.ok('person list', {}, { as: 'wendy' });
  env.clock.advance(1000);
  await env.ok('company add', { name: 'Zed' });

  const without = await env.ok('audit log', { limit: 500 });
  assert.ok(without.items.every((i: Row) => i.read === undefined));
  const merged = await env.ok('audit log', { include_reads: true, limit: 500 });
  const reads = merged.items.filter((i: Row) => i.read === true);
  assert.ok(reads.length >= 1);
  const listRead = reads.find((i: Row) => i.command === 'person list');
  assert.ok(listRead);
  assert.equal(listRead.agent, 'wendy');
  assert.equal(listRead.op, undefined);
  const stamps = merged.items.map((i: Row) => i.ts);
  assert.deepEqual(stamps, [...stamps].sort().reverse(), 'merged newest first');
  const at = merged.items.indexOf(listRead);
  const around = merged.items.filter((i: Row) => i.command !== 'audit log');
  const pos = around.indexOf(listRead);
  assert.equal(around[pos - 1].command, 'company add');
  assert.equal(around[pos + 1].command, 'deal add');
  assert.ok(at >= 0);

  const onlyWendy = await env.ok('audit log', { include_reads: true, agent: 'wendy', limit: 500 });
  assert.ok(onlyWendy.items.every((i: Row) => i.agent === 'wendy'));
  const failedOnly = await env.ok('audit log', { include_reads: true, failed_only: true });
  assert.ok(failedOnly.items.every((i: Row) => i.read === undefined));
  // my own audit log calls are reads logged at the current time, so page over a fixed past window
  const window = { include_reads: true, until: '2026-01-01T04:00:01.999Z' };
  const whole = await env.ok('audit log', { ...window, limit: 500 });
  for (const size of [1, 2, 3]) {
    const seen: Row[] = [];
    let next: string | null = null;
    do {
      const page: Row = await env.ok('audit log', { ...window, limit: size, ...(next ? { cursor: next } : {}) });
      seen.push(...page.items);
      next = page.next_cursor;
    } while (next);
    assert.deepEqual(seen, whole.items, `page size ${size}`);
  }
});

test('format text has one line per item in the pinned shape', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await busy(env);
  await env.ok('person list');
  const out = await env.ok('audit log', { format: 'text', include_reads: true, limit: 500 });
  const lines: string[] = out.text.split('\n');
  assert.equal(lines.length, out.items.length);
  for (const line of lines) assert.match(line, /^\d{4}-\d\d-\d\dT[\d:.]+Z {2}\S+ {2}[a-z. ]+ {2}(ok|[a-z_]+) {2}\d+ changes {2}".*"$/, line);
  assert.ok(lines.some((l) => l.endsWith('  validation  0 changes  ""') && l.includes('  wendy  person add  ')));
  assert.ok(lines.some((l) => l.includes('  tester  person add  ok  1 changes  "met at the conference"')));
  assert.equal((await env.ok('audit log')).text, undefined);
});

test('audit show diff lists only changed columns for an update', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const p = await env.ok('person add', { name: 'Ada', email: 'ada@example.com', title: 'Dr' });
  env.clock.advance(1000);
  const upd = await env.run('person update', { id: p.id, title: 'Prof' }, { reason: 'promoted' });
  assert.ok(upd.ok);
  const shown = await env.ok('audit show', { op: upd.op });
  assert.equal(shown.op, upd.op);
  assert.equal(shown.command, 'person update');
  assert.equal(shown.reason, 'promoted');
  assert.equal(shown.agent, 'tester');
  assert.deepEqual(shown.args, { id: p.id, title: 'Prof' });
  assert.equal(shown.change_count, 1);
  assert.equal(shown.changes.length, 1);
  const [c] = shown.changes;
  assert.deepEqual([c.tbl, c.row_id, c.kind], ['people', p.id, 'update']);
  assert.deepEqual(Object.keys(c.diff).sort(), ['title', 'updated_at']);
  assert.deepEqual(c.diff.title, { before: 'Dr', after: 'Prof' });

  const added = await env.ok('audit show', { op: (await env.ok('audit history', { id: p.id })).items[0].op });
  assert.equal(added.changes[0].kind, 'insert');
  assert.equal(added.changes[0].diff.name.after, 'Ada');
  assert.equal(added.changes[0].diff.name.before, null);
  assert.ok(Object.keys(added.changes[0].diff).length > 5);

  assert.equal(failure(await env.run('audit show', { op: 'op_missing' })).code, 'not_found');
});

test('audit history shows who changed a deal amount and why', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { deal } = await busy(env);
  env.clock.advance(HOUR);
  await env.ok('deal update', { id: deal.id, amount: 1500 }, { as: 'wendy', reason: 'customer asked for more seats' });
  env.clock.advance(HOUR);
  await env.ok('deal update', { id: deal.id, amount: 1200 }, { reason: 'discount approved' });

  const h = await env.ok('audit history', { id: deal.id });
  assert.deepEqual(h.items.map((i: Row) => i.agent), ['tester', 'wendy', 'tester']);
  assert.deepEqual(h.items.map((i: Row) => i.reason), ['first quote', 'customer asked for more seats', 'discount approved']);
  assert.deepEqual(h.items.map((i: Row) => i.command), ['deal add', 'deal update', 'deal update']);
  assert.deepEqual(h.items.map((i: Row) => i.diff.amount?.after), [1000, 1500, 1200]);
  assert.deepEqual(h.items[2].diff.amount, { before: 1500, after: 1200 });
  const stamps = h.items.map((i: Row) => i.ts);
  assert.deepEqual(stamps, [...stamps].sort());
  assert.equal(failure(await env.run('audit history', { id: 'deal_nothere' })).code, 'not_found');
});

test('audit head returns the newest seq, hash and ts', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const before = await env.ok('audit head');
  await env.ok('company add', { name: 'Acme' });
  const after = await env.ok('audit head');
  assert.equal(after.seq, before.seq + 1);
  assert.match(after.hash, /^[0-9a-f]{64}$/);
  assert.notEqual(after.hash, before.hash);
  const db = env.openRaw();
  try {
    const first = db.raw.prepare('SELECT hash FROM audit_op WHERE seq = 1').get() as Row;
    assert.deepEqual({ ...(db.raw.prepare('SELECT seq, hash, ts FROM audit_op ORDER BY seq DESC LIMIT 1').get() as Row), db_id: first.hash.slice(0, 16) }, after);
  } finally { db.close(); }
});

test('audit verify reports ok with replay ok on a busy database, and ok:false after tampering', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const { acme, deal } = await busy(env);
  await env.ok('deal update', { id: deal.id, amount: 5 });
  await env.ok('company delete', { id: acme.id, force: true });
  const good = await env.ok('audit verify');
  assert.equal(good.ok, true);
  assert.deepEqual(good.problems, []);
  assert.deepEqual(good.replay, { ok: true, differences: [] });
  assert.ok(good.ops > 5 && good.changes > 5);
  assert.equal(good.head, (await env.ok('audit head')).hash);

  const tamper = rawConnection(env.rt);
  try {
    // a live row edited behind the pipeline's back: the chain is intact, the replay differs
    const triggers = tamper.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'deals'").all() as { name: string }[];
    for (const { name } of triggers) tamper.exec(`DROP TRIGGER "${name}"`);
    tamper.prepare('UPDATE deals SET amount = 999999 WHERE id = ?').run(deal.id);
    const live = await env.ok('audit verify');
    assert.equal(live.ok, false);
    assert.equal(live.chain_ok, true);
    assert.equal(live.replay.ok, false);
    assert.ok(live.replay.differences.some((d: string) => d.startsWith(`deals ${deal.id}: differs`)), JSON.stringify(live.replay));

    // the log itself edited
    for (const name of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) tamper.exec(`DROP TRIGGER acrm_${name}`);
    tamper.exec("UPDATE audit_op SET reason = 'rewritten' WHERE seq = 3");
    const bad = await env.ok('audit verify');
    assert.equal(bad.ok, false);
    assert.equal(bad.chain_ok, false);
    assert.equal(bad.problems[0].kind, 'hash_mismatch');
    assert.equal(bad.problems[0].seq, 3);

    // unreadable change images must be reported, not crash the command
    tamper.exec("UPDATE audit_change SET \"after\" = 'not json' WHERE id = (SELECT max(id) FROM audit_change)");
    const broken = await env.ok('audit verify');
    assert.equal(broken.ok, false);
    assert.equal(broken.replay.ok, false);
    assert.equal(broken.replay.differences.length, 1);
  } finally { tamper.close(); }
});

test('audit revert undoes a force delete; needs admin and a reason; refuses a staged command with not_revertible', async (t) => {
  const staged: CommandDef = {
    name: 'fake send', summary: 'staged fake', kind: 'staged', role: 'writer', args: { type: 'object', additionalProperties: false },
    stages: {
      begin: (ctx) => { ctx.db.prepare('INSERT INTO companies(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('com_staged', 'Staged', ctx.now, ctx.now); return {}; },
      effect: async () => null,
      end: () => ({ ok: true, data: {} }),
    },
  };
  const env = makeEnv({ registry: new Registry([...buildRegistry().list(), staged]) });
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'claude-code' });
  const acme = await env.ok('company add', { name: 'Acme', domain: 'acme.example' });
  const ada = await env.ok('person add', { name: 'Ada', company_id: acme.id });
  const del = await env.run('company delete', { id: acme.id, force: true }, { reason: 'duplicate' });
  assert.ok(del.ok);
  assert.equal((await env.ok('person get', { id: ada.id })).company_id, null);
  assert.equal(failure(await env.run('company get', { id: acme.id })).code, 'not_found');

  assert.equal(failure(await env.run('audit revert', { op: del.op }, { as: 'wendy', reason: 'oops' })).code, 'permission_denied');
  assert.equal(failure(await env.run('audit revert', { op: del.op })).code, 'reason_required');

  const done = await env.run('audit revert', { op: del.op }, { reason: 'deleted by mistake' });
  assert.ok(done.ok, JSON.stringify(done));
  const data = done.ok ? (done.data as Row) : {};
  assert.equal(data.reverts, del.op);
  assert.ok(data.reverted >= 2);
  assert.ok(data.rows.some((r: Row) => r.tbl === 'companies' && r.row_id === acme.id));
  assert.equal((await env.ok('company get', { id: acme.id })).name, 'Acme');
  assert.equal((await env.ok('person get', { id: ada.id })).company_id, acme.id);

  // the revert is itself an op, and cannot be applied twice
  const again = failure(await env.run('audit revert', { op: del.op }, { reason: 'again' }));
  assert.equal(again.code, 'conflict');
  assert.ok((again.details as { rows: unknown[] }).rows.length > 0);
  assert.equal(failure(await env.run('audit revert', { op: 'op_missing' }, { reason: 'x' })).code, 'not_found');

  const sent = await env.run('fake send');
  assert.ok(sent.ok, JSON.stringify(sent));
  const log = await env.ok('audit log', { command: 'fake send' });
  const first = log.items.find((i: Row) => i.parent_op === null);
  assert.ok(first);
  const refused = failure(await env.run('audit revert', { op: first.op }, { reason: 'try' }));
  assert.equal(refused.code, 'not_revertible');
  assert.equal((await env.ok('company get', { id: 'com_staged' })).name, 'Staged');

  const setupOp = (await env.ok('audit log', { command: 'system.migrate', limit: 1 })).items[0];
  assert.equal(failure(await env.run('audit revert', { op: setupOp.op }, { reason: 'try' })).code, 'not_revertible');
});

test('reverting writes a new op and leaves earlier ops untouched', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const acme = await env.ok('company add', { name: 'Acme' });
  const upd = await env.run('company update', { id: acme.id, name: 'Acme Inc' });
  assert.ok(upd.ok);
  const hashes = (): Row[] => {
    const db = env.openRaw();
    try { return db.raw.prepare('SELECT seq, id, hash FROM audit_op ORDER BY seq').all().map((r) => ({ ...r })) as Row[]; } finally { db.close(); }
  };
  const before = hashes();
  const head = await env.ok('audit head');
  const rev = await env.run('audit revert', { op: upd.op }, { reason: 'wrong name' });
  assert.ok(rev.ok);
  const after = hashes();
  assert.equal(after.length, before.length + 1);
  assert.deepEqual(after.slice(0, before.length), before);
  const newHead = await env.ok('audit head');
  assert.notEqual(newHead.hash, head.hash);
  assert.equal(newHead.seq, head.seq + 1);
  assert.equal(after.at(-1)!.id, rev.op);
  assert.equal((await env.ok('company get', { id: acme.id })).name, 'Acme');
  const shown = await env.ok('audit show', { op: rev.op });
  assert.equal(shown.command, 'audit revert');
  assert.equal(shown.reason, 'wrong name');
  assert.deepEqual(shown.args, { op: upd.op });
  assert.equal((await env.ok('audit verify')).ok, true);
});

test('every audit command documents itself with a summary and examples', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const names = ['audit log', 'audit show', 'audit history', 'audit verify', 'audit head', 'audit revert'];
  for (const name of names) {
    const def = env.registry.get(name)!;
    assert.ok(def, name);
    assert.ok(def.summary.length > 20, name);
    assert.ok((def.examples ?? []).length >= 1, name);
  }
  assert.ok(env.registry.get('audit log')!.examples!.some((e) => /--agent/.test(e) && /--since 24h/.test(e)));
  assert.ok(env.registry.get('audit history')!.examples!.length >= 1);
  const help = await env.ok('help', { command: 'audit log' });
  assert.ok(help.examples.length >= 2);
});

test('sensitive and agent-registering operations cannot be reverted', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const reg = await env.run('agent register', { name: 'wendy', kind: 'claude-code' });
  const upd = await env.run('agent update', { name: 'wendy', role: 'reader' }, { attestHuman: 'the person said so' });
  const pol = await env.run('policy set', { key: 'email.daily_cap', value: 99 }, { reason: 'raise', attestHuman: 'the person said so' });
  for (const e of [reg, upd, pol]) assert.ok(e.ok, JSON.stringify(e));
  const snap = async () => JSON.stringify([await env.ok('agent list'), await env.ok('policy get', { key: 'email.daily_cap' }), (await env.ok('audit head')).seq]);
  const before = await snap();
  for (const e of [reg, upd, pol]) {
    const err = failure(await env.run('audit revert', { op: e.op! }, { reason: 'undo' }));
    assert.equal(err.code, 'not_revertible');
    assert.match(err.hint, /original command/);
    assert.match(err.hint, /approval/);
  }
  const after = JSON.parse(await snap());
  // only the three refused reverts were added to the log; agents and policy are unchanged
  assert.deepEqual([JSON.parse(before)[0], JSON.parse(before)[1]], [after[0], after[1]]);
  const co = await env.run('company add', { name: 'Acme' });
  assert.ok(co.ok);
  assert.ok((await env.run('audit revert', { op: co.op! }, { reason: 'undo' })).ok);
  const help = await env.ok('help', { command: 'audit revert' });
  assert.match(JSON.stringify(help), /sensitive|attest/);
  assert.match(JSON.stringify(help), /agent register/);
});

test('history and log --entity include a later revert of that row', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const acme = await env.ok('company add', { name: 'Acme' });
  env.clock.advance(1000);
  const upd = await env.run('company update', { id: acme.id, name: 'Acme Inc' });
  env.clock.advance(1000);
  const rev = await env.run('audit revert', { op: upd.op! }, { reason: 'undo' });
  assert.ok(rev.ok);
  const h = await env.ok('audit history', { id: acme.id });
  assert.deepEqual(h.items.map((i: Row) => i.command), ['company add', 'company update', 'audit revert']);
  assert.equal(h.items[2].op, rev.op);
  const l = await env.ok('audit log', { entity: acme.id });
  assert.deepEqual(l.items.map((i: Row) => i.command), ['audit revert', 'company update', 'company add']);
});

test('include_reads paging is exact when an op and reads share one millisecond', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await env.ok('agent register', { name: 'wendy', kind: 'claude-code' });
  const as = { as: 'wendy' };
  await env.ok('company add', { name: 'A' }, as);
  await env.ok('person list', {}, as);
  await env.ok('company add', { name: 'B' }, as);
  await env.ok('person list', {}, as);
  await env.ok('company list', {}, as);
  const window = { include_reads: true, agent: 'wendy' };
  const whole = await env.ok('audit log', { ...window, limit: 500 });
  assert.equal(whole.items.filter((i: Row) => i.read).length, 3);
  assert.equal(whole.items.filter((i: Row) => i.op).length, 2);
  assert.equal(new Set([...whole.items.map((i: Row) => i.ts), '2026-01-01T00:00:00.000Z']).size, 1);
  const seen: Row[] = [];
  let next: string | null = null;
  do {
    const page: Row = await env.ok('audit log', { ...window, limit: 1, ...(next ? { cursor: next } : {}) });
    seen.push(...page.items);
    next = page.next_cursor;
  } while (next);
  assert.deepEqual(seen, whole.items);
});

test('text format keeps one line per item whatever the stored command contains', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const bad = await env.run('evil\ncommand x\ty', {});
  assert.equal(failure(bad).code, 'usage');
  const out = await env.ok('audit log', { format: 'text', limit: 500 });
  const lines: string[] = out.text.split('\n');
  assert.equal(lines.length, out.items.length);
  const line = lines.find((l) => l.includes('evil'))!;
  assert.ok(line);
  assert.match(line, /^\S+  tester  evil_command x_y  usage  0 changes  ""$/);
  assert.ok(!/[\x00-\x1f\x7f]/.test(out.text.replace(/\n/g, '')));
});

test('audit verify answers with a report, not an error, when a stored integer is outside the safe range', async (t) => {
  for (const [table, column, where] of [['audit_op', 'seq', 'seq = 3'], ['audit_change', 'id', 'id = 3'], ['audit_op', 'ok', 'seq = 3'], ['audit_op', 'change_count', 'seq = 3']] as const) {
    for (const value of ['9223372036854775807', '-9223372036854775808', '9007199254740993']) {
      const env = makeEnv();
      t.after(env.dispose);
      await busy(env);
      const tamper = rawConnection(env.rt);
      try {
        for (const name of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) tamper.exec(`DROP TRIGGER acrm_${name}`);
        tamper.exec(`UPDATE ${table} SET ${column} = ${value} WHERE ${where}`);
        const verify = await env.run('audit verify');
        assert.ok(verify.ok, `${table}.${column} = ${value}: ${JSON.stringify(verify)}`);
        const data = verify.data as { ok: boolean; chain_ok: boolean; problems: { detail: string }[]; replay: { ok: boolean } };
        assert.equal(data.ok, false);
        assert.equal(data.chain_ok, false);
        const named = table === 'audit_op' ? /audit_op seq=/ : /change .*id = /;
        assert.ok(data.problems.some((p) => named.test(p.detail) && p.detail.includes('outside the safe range')), JSON.stringify(data.problems));
      } finally { tamper.close(); }
    }
  }
});

test('reverting a suppression add is not_revertible with a hint about suppression remove, not about agent registration', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const added = await env.run('suppression add', { address: 'gone@x.test' });
  assert.ok(added.ok);
  const err = failure(await env.run('audit revert', { op: added.op! }, { reason: 'undo' }));
  assert.equal(err.code, 'not_revertible');
  assert.match(err.hint, /never-email list/);
  assert.match(err.hint, /suppression remove gone@x\.test/);
  assert.match(err.hint, /approval/);
  assert.doesNotMatch(err.hint, /agent/);
  assert.equal((await env.ok('suppression list')).items.length, 1);
});

const DROP_AUDIT_TRIGGERS = (db: ReturnType<typeof rawConnection>): void => {
  for (const name of ['audit_op_upd', 'audit_op_del', 'audit_change_upd', 'audit_change_del']) db.exec(`DROP TRIGGER acrm_${name}`);
};

test('audit verify with the anchor from audit head is ok, and stays ok after more operations', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await busy(env);
  const anchor = await env.ok('audit head');
  const first = await env.ok('audit verify', { anchor_seq: anchor.seq, anchor_hash: anchor.hash });
  assert.equal(first.ok, true);
  assert.deepEqual(first.anchor, { seq: anchor.seq, ok: true, found_hash: anchor.hash, detail: first.anchor.detail });
  assert.equal(typeof first.anchor.detail, 'string');
  await env.ok('company add', { name: 'Later' });
  await env.ok('company add', { name: 'Later 2' });
  const later = await env.ok('audit verify', { anchor_seq: anchor.seq, anchor_hash: anchor.hash });
  assert.equal(later.ok, true);
  assert.equal(later.anchor.ok, true);
  assert.equal(later.anchor.found_hash, anchor.hash);
  // without an anchor the result has none
  assert.equal((await env.ok('audit verify')).anchor, undefined);
  // a wrong hash, and a seq that exists but whose hash is another's
  const wrong = await env.ok('audit verify', { anchor_seq: anchor.seq, anchor_hash: 'f'.repeat(64) });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.anchor.ok, false);
  assert.equal(wrong.anchor.found_hash, anchor.hash);
  assert.equal(wrong.chain_ok, true);
});

test('audit verify reports a failed anchor after the tail of the log is removed', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await busy(env);
  await env.ok('company add', { name: 'Tail 1' });
  await env.ok('company add', { name: 'Tail 2' });
  const anchor = await env.ok('audit head');
  const tamper = rawConnection(env.rt);
  try {
    DROP_AUDIT_TRIGGERS(tamper);
    const keep = anchor.seq - 2;
    tamper.prepare('DELETE FROM audit_change WHERE op_id IN (SELECT id FROM audit_op WHERE seq > ?)').run(keep);
    tamper.prepare('DELETE FROM audit_op WHERE seq > ?').run(keep);
  } finally { tamper.close(); }
  const plain = await env.ok('audit verify');
  assert.equal(plain.chain_ok, true, 'the cut itself is invisible without an anchor');
  const cut = await env.ok('audit verify', { anchor_seq: anchor.seq, anchor_hash: anchor.hash });
  assert.equal(cut.ok, false);
  assert.equal(cut.anchor.ok, false);
  assert.equal(cut.anchor.found_hash, null);
  assert.match(cut.anchor.detail, /cut short/);
});

test('audit verify reports a failed anchor when the anchored op was altered and its stored hash text left as it was', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await busy(env);
  const anchor = await env.ok('audit head');
  const tamper = rawConnection(env.rt);
  try {
    DROP_AUDIT_TRIGGERS(tamper);
    tamper.prepare("UPDATE audit_op SET reason = 'rewritten' WHERE seq = ?").run(anchor.seq);
    // the stored text still equals the anchor: only a recomputation shows the change
    assert.equal((tamper.prepare('SELECT hash FROM audit_op WHERE seq = ?').get(anchor.seq) as { hash: string }).hash, anchor.hash);
  } finally { tamper.close(); }
  const r = await env.ok('audit verify', { anchor_seq: anchor.seq, anchor_hash: anchor.hash });
  assert.equal(r.ok, false);
  assert.equal(r.chain_ok, false);
  assert.equal(r.anchor.ok, false);
  assert.match(r.anchor.found_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(r.anchor.found_hash, anchor.hash);
  assert.match(r.anchor.detail, /recomputed/);
});

test('audit verify with only one of anchor_seq and anchor_hash is validation', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  const head = await env.ok('audit head');
  for (const args of [{ anchor_seq: head.seq }, { anchor_hash: head.hash }]) {
    const e = failure(await env.run('audit verify', args));
    assert.equal(e.code, 'validation');
    assert.match(e.hint, /anchor_seq/);
  }
  assert.equal(failure(await env.run('audit verify', { anchor_seq: 0, anchor_hash: head.hash })).code, 'validation');
  assert.equal(failure(await env.run('audit verify', { anchor_seq: 1.5, anchor_hash: head.hash })).code, 'validation');
  // the documentation shows the pair going from head to verify
  for (const name of ['audit head', 'audit verify']) {
    const help = await env.ok('help', { command: name.split(' ')[0], verb: name.split(' ')[1] });
    assert.match(`${help.summary} ${help.examples.join(' ')}`, /anchor/, name);
  }
});

test('audit verify says the anchored operation is missing when it was removed from the middle of the log', async (t) => {
  const env = makeEnv();
  t.after(env.dispose);
  await busy(env);
  for (let i = 0; i < 4; i++) await env.ok('company add', { name: `Mid ${i}` });
  const anchor = await env.ok('audit head');
  const middle = anchor.seq - 2;
  const tamper = rawConnection(env.rt);
  try {
    DROP_AUDIT_TRIGGERS(tamper);
    tamper.prepare('DELETE FROM audit_change WHERE op_id IN (SELECT id FROM audit_op WHERE seq = ?)').run(middle);
    tamper.prepare('DELETE FROM audit_op WHERE seq = ?').run(middle);
  } finally { tamper.close(); }
  const gone = await env.ok('audit verify', { anchor_seq: middle, anchor_hash: 'a'.repeat(64) });
  assert.equal(gone.ok, false);
  assert.equal(gone.anchor.ok, false);
  assert.equal(gone.anchor.found_hash, null);
  assert.match(gone.anchor.detail, /anchored operation .*missing from the log/);
  assert.doesNotMatch(gone.anchor.detail, /cut short|ends at/);
});
