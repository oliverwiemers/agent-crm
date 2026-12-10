import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { getPolicy } from '../../src/commands/policy.ts';
import { approvalCode } from '../../src/commands/email.ts';
import { verifyChain } from '../../src/core/audit.ts';
import { canonicalJson } from '../../src/core/json.ts';
import { diffAudited, replayInto } from '../../src/core/replay.ts';
import { auditedTables } from '../../src/core/triggers.ts';
import type { Envelope, Globals, SendResult } from '../../src/core/types.ts';
import { effectiveStatus } from '../../src/email/status.ts';
import { addAccount, fakeMail, makeEnv, withOp } from '../helpers.ts';
import type { TestEnv } from '../helpers.ts';
import { RUNS } from './arbitraries.ts';

// ---- the model and the generator ----

type Fault = 'sent' | 'failed' | 'failed_reauth' | 'unknown' | 'throw' | 'hang';
interface Spec { command: string; args: Record<string, unknown>; globals?: Globals; approval?: 'none' | 'valid' | 'valid_no_attest' | 'stale' | 'garbage' }
type Step = (m: Model) => Spec;

interface EmailInfo { id: string; status: string; stored: string; code: string; stale: string | undefined }
interface Model { emails: EmailInfo[]; suppressed: string[]; people: { id: string; email: string | null }[]; ops: { id: string; command: string }[] }

const CLEAN = Array.from({ length: 10 }, (_, i) => `c${i}@x.example`);
const PEOPLE = ['p0@x.example', 'p1@x.example'];
const DNE = 'dne@x.example';
const SUPPRESSED = 's0@x.example';
/** People whose do_not_email flag, address and existence the sequence plays with; their addresses are never used as ordinary recipients unless the flag put them on the list. */
const FLAGS = ['f0@x.example', 'f1@x.example', 'f2@x.example', 'f3@x.example', DNE];
const SUBJECTS = ['Hello', 'Quote for Q3', 'Follow up', 'Grüße 🎉 Zoë'];
const BODIES = ['Hi there', 'Thanks for your time.\nBest', 'Zoë: see you at 3'];
const ATTESTED: Globals = { attestHuman: 'the owner said yes' };
const REASON = 'property test';
const SEND_FAULTS: Fault[] = ['sent', 'sent', 'sent', 'sent', 'sent', 'sent', 'sent', 'sent', 'sent', 'sent', 'failed', 'failed', 'failed', 'failed_reauth', 'unknown', 'unknown', 'unknown', 'throw', 'throw', 'hang', 'hang'];

const nat = fc.nat(1000);
const at = <T>(xs: T[], n: number): T => xs[n % xs.length]!;
const strip = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Mostly addresses that are fine to email; about one draft in nine carries one that must be blocked. */
function recipients(n: number, m: number, bad: number): { to: string[]; cc?: string[]; bcc?: string[] } {
  const pool = [...CLEAN, ...PEOPLE];
  const to = [at(pool, n)];
  if (m % 3 === 0) to.push(at(pool, n + m + 1));
  const out: { to: string[]; cc?: string[]; bcc?: string[] } = { to };
  if (m % 5 === 0) out.cc = [at(pool, m + 3)];
  if (m % 7 === 0) out.bcc = [at(pool, m + 7), at(pool, m + 8), at(pool, m + 9)];
  if (bad % 9 === 0) {
    const field = at(['to', 'cc', 'bcc'] as const, bad);
    out[field] = [...(out[field] ?? []), at([DNE, SUPPRESSED, ...FLAGS], bad >> 2)];
  }
  return out;
}

const editable = (m: Model): EmailInfo[] => m.emails.filter((e) => e.stored === 'draft' || e.stored === 'failed');

const draftStep = fc.record({ n: nat, m: nat, bad: nat, s: nat, b: nat }).map((r): Step => () => ({
  command: 'email draft', args: { ...recipients(r.n, r.m, r.bad), subject: at(SUBJECTS, r.s), body_text: at(BODIES, r.b) },
}));
const updateStep = fc.record({ i: nat, s: nat, b: nat, kind: nat }).map((r): Step => (m) => {
  const target = editable(m);
  if (target.length === 0) return draftStep2(r.s, r.b);
  const patch = at([{ subject: at(SUBJECTS, r.s) }, { body_text: at(BODIES, r.b) }, { body_html: `<p>${at(BODIES, r.b)}</p>` }, { cc: [at(CLEAN, r.s)] }, { body_html: null }], r.kind);
  return { command: 'email update', args: { id: at(target, r.i).id, ...patch } };
});
const deleteStep = fc.record({ i: nat, s: nat, b: nat }).map((r): Step => (m) => {
  const target = editable(m);
  return target.length === 0 ? draftStep2(r.s, r.b) : { command: 'email delete', args: { id: at(target, r.i).id } };
});
const recordStep = fc.record({ n: nat, s: nat, b: nat }).map((r): Step => () => ({
  command: 'email record', args: { to: [at([...CLEAN, ...PEOPLE], r.n)], subject: at(SUBJECTS, r.s), body_text: at(BODIES, r.b) },
}));
function draftStep2(s: number, b: number): Spec {
  return { command: 'email draft', args: { to: [at(CLEAN, s + b)], subject: at(SUBJECTS, s), body_text: at(BODIES, b) } };
}

const sendStep = fc.record({ i: nat, any: nat, approval: nat, as: nat }).map((r): Step => (m) => {
  const pool = r.any % 12 === 0 ? m.emails : editable(m);
  if (pool.length === 0) return draftStep2(r.i, r.any);
  const target = at(pool, r.i);
  const kind = at(['valid', 'valid', 'valid', 'valid', 'valid', 'valid', 'none', 'none', 'valid_no_attest', 'stale', 'stale', 'garbage'] as const, r.approval);
  const code = kind === 'stale' ? (target.stale ?? 'DEADBEEF') : kind === 'garbage' ? 'DEADBEEF' : target.code;
  const globals: Globals = { reason: REASON, ...(r.as % 10 < 3 ? { as: 'wrt' } : {}), ...(kind === 'valid_no_attest' ? {} : ATTESTED) };
  return { command: 'email send', args: strip({ id: target.id, approval_code: kind === 'none' ? undefined : code }), globals, approval: kind === 'stale' && target.stale === undefined ? 'garbage' : kind };
});
const resolveStep = fc.record({ i: nat, outcome: fc.boolean(), s: nat, b: nat }).map((r): Step => (m) => {
  const target = m.emails.filter((e) => e.status === 'unknown');
  if (target.length === 0) return draftStep2(r.s, r.b);
  return { command: 'email resolve', args: { id: at(target, r.i).id, outcome: r.outcome ? 'sent' : 'failed' }, globals: { reason: REASON, ...ATTESTED } };
});
const crashStep = fc.record({ i: nat, s: nat, b: nat }).map((r): Step => (m) => {
  const target = m.emails.filter((e) => e.stored === 'draft');
  return target.length === 0 ? draftStep2(r.s, r.b) : { command: 'test.crash', args: { id: at(target, r.i).id } };
});
const advanceStep = fc.constantFrom(130_000, 130_000, 25 * 3_600_000).map((ms): Step => () => ({ command: 'test.advance', args: { ms } }));
const reconnectStep = fc.constant<Step>(() => ({ command: 'test.reconnect', args: {} }));
const suppressAddStep = nat.map((n): Step => () => ({ command: 'suppression add', args: { address: at([...CLEAN, ...PEOPLE], n) }, globals: { reason: 'property test' } }));
const suppressRemoveStep = fc.record({ i: nat, n: nat }).map((r): Step => (m) => (m.suppressed.length === 0
  ? { command: 'suppression add', args: { address: at(CLEAN, r.n) } }
  : { command: 'suppression remove', args: { address: at(m.suppressed, r.i) }, globals: { reason: REASON, ...(r.n % 4 === 0 ? {} : ATTESTED) } }));
const flaggable = (m: Model): { id: string; email: string | null }[] => m.people.filter((p) => p.email !== null && FLAGS.includes(p.email));
const freeFlag = (m: Model, n: number): string | undefined => {
  const taken = new Set(m.people.map((p) => p.email));
  const free = FLAGS.filter((f) => !taken.has(f));
  return free.length === 0 ? undefined : at(free, n);
};
const personFlagStep = fc.record({ i: nat, on: fc.boolean(), s: nat, b: nat }).map((r): Step => (m) => {
  const target = flaggable(m);
  return target.length === 0 ? draftStep2(r.s, r.b) : { command: 'person update', args: { id: at(target, r.i).id, do_not_email: r.on } };
});
const personEmailStep = fc.record({ i: nat, j: nat, s: nat, b: nat }).map((r): Step => (m) => {
  const target = flaggable(m);
  const email = freeFlag(m, r.j);
  return target.length === 0 || email === undefined ? draftStep2(r.s, r.b) : { command: 'person update', args: { id: at(target, r.i).id, email } };
});
const personDeleteStep = fc.record({ i: nat, force: fc.boolean(), s: nat, b: nat }).map((r): Step => (m) => {
  const target = flaggable(m);
  return target.length === 0 ? draftStep2(r.s, r.b) : { command: 'person delete', args: { id: at(target, r.i).id, force: r.force } };
});
const personAddFlaggedStep = fc.record({ j: nat, on: fc.boolean(), s: nat, b: nat }).map((r): Step => (m) => {
  const email = freeFlag(m, r.j);
  return email === undefined ? draftStep2(r.s, r.b) : { command: 'person add', args: { name: 'Flagged', email, do_not_email: r.on } };
});
const policyStep = fc.constantFrom<[string, unknown]>(
  ['email.send_mode', 'auto'], ['email.send_mode', 'auto'], ['email.send_mode', 'auto'], ['email.send_mode', 'ask'], ['email.send_mode', 'ask'], ['email.send_mode', 'ask'], ['email.send_mode', 'off'],
  ['email.daily_cap', 2], ['email.daily_cap', 3], ['email.daily_cap', 25], ['email.max_recipients', 2], ['email.max_recipients', 2], ['email.max_recipients', 3], ['email.max_recipients', 5],
).map((v): Step => () => ({ command: 'policy set', args: { key: v[0], value: v[1] }, globals: { reason: REASON, ...ATTESTED } }));
const agentModeStep = fc.constantFrom('auto', 'ask', 'off', 'inherit', 'inherit').map((mode): Step => () => ({ command: 'agent update', args: { name: 'wrt', email_send: mode }, globals: ATTESTED }));
const REVERT_KINDS = ['email update', 'email update', 'email update', 'email delete', 'email delete', 'email delete', 'email record', 'email record', 'email draft', 'email draft', 'suppression add', 'suppression remove', 'email send', 'person update', 'person update', 'person update', 'person add', 'person delete'];
const revertStep = fc.record({ i: nat, s: nat, b: nat }).map((r): Step => (m) => {
  // Mostly the newest operation of one kind, which is the one a revert can still undo; sometimes an older one, which usually conflicts.
  const ofKind = m.ops.filter((o) => o.command === at(REVERT_KINDS, r.i));
  const pool = ofKind.length > 0 ? ofKind : m.ops;
  if (pool.length === 0) return draftStep2(r.s, r.b);
  const back = (r.i >> 4) % 6 === 0 ? (r.i >> 8) % pool.length : 0;
  return { command: 'audit revert', args: { op: pool[pool.length - 1 - back]!.id }, globals: { reason: 'undo that' } };
});
const readStep = fc.constantFrom<Step>(() => ({ command: 'email list', args: {} }), () => ({ command: 'email list', args: { status: 'unknown' } }));

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 7, arbitrary: draftStep }, { weight: 3, arbitrary: updateStep }, { weight: 2, arbitrary: deleteStep }, { weight: 2, arbitrary: recordStep },
  { weight: 18, arbitrary: sendStep }, { weight: 3, arbitrary: resolveStep }, { weight: 2, arbitrary: crashStep }, { weight: 3, arbitrary: advanceStep },
  { weight: 3, arbitrary: reconnectStep }, { weight: 2, arbitrary: suppressAddStep }, { weight: 2, arbitrary: suppressRemoveStep }, { weight: 3, arbitrary: personFlagStep }, { weight: 2, arbitrary: personEmailStep }, { weight: 2, arbitrary: personDeleteStep }, { weight: 2, arbitrary: personAddFlaggedStep },
  { weight: 5, arbitrary: policyStep }, { weight: 2, arbitrary: agentModeStep }, { weight: 8, arbitrary: revertStep }, { weight: 1, arbitrary: readStep },
);
const MAX_STEPS = 50;
const FAULTS = 40;
const sequenceArb = fc.record({
  steps: fc.array(stepArb, { minLength: 12, maxLength: MAX_STEPS, size: 'max' }),
  faults: fc.array(fc.constantFrom(...SEND_FAULTS), { minLength: FAULTS, maxLength: FAULTS }),
});
type Sequence = { steps: Step[]; faults: Fault[] };

const faultResult = (fault: Fault, n: number): SendResult | Error | 'hang' => {
  switch (fault) {
    case 'sent': return { kind: 'sent', providerMessageId: `pm_${n}`, threadId: `th_${n}` };
    case 'failed': return { kind: 'failed', message: 'rejected', reauth: false };
    case 'failed_reauth': return { kind: 'failed', message: 'invalid_grant', reauth: true };
    case 'unknown': return { kind: 'unknown', message: 'connection reset' };
    case 'throw': return new Error('socket hang up');
    case 'hang': return 'hang';
  }
};

// ---- the run, with the invariants checked at the moment each one can be seen ----

interface Stats {
  calls: number; ok: number; gatewayCalls: number; faults: Record<Fault, number>;
  sendOk: number; blocks: Record<string, number>;
  revertOk: Record<string, number>; revertRefused: Record<string, number>; revertsRestoring: number; events: Record<string, number>;
}
const emptyStats = (): Stats => ({
  calls: 0, ok: 0, gatewayCalls: 0, faults: { sent: 0, failed: 0, failed_reauth: 0, unknown: 0, throw: 0, hang: 0 }, sendOk: 0, blocks: {}, revertOk: {}, revertRefused: {}, revertsRestoring: 0, events: {},
});
const bump = (counts: Record<string, number>, key: string): void => { counts[key] = (counts[key] ?? 0) + 1; };

interface Outcome { stats: Stats; i7: string[]; i8: string[]; i9: string[]; i19: string[]; revert: string[]; state: string[]; chain: string[]; transcript: string }

const REVERTIBLE_COMMANDS = ['email draft', 'email update', 'email delete', 'email record', 'suppression add', 'suppression remove', 'email send', 'person add', 'person update', 'person delete'];

function snapshot(db: DatabaseSync): string {
  const out: Record<string, unknown[]> = {};
  for (const table of auditedTables(db)) {
    const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => `quote("${c.name}") AS "${c.name}"`);
    out[table] = db.prepare(`SELECT ${columns.join(', ')} FROM "${table}" ORDER BY id`).all().map((r) => ({ ...r }));
  }
  return canonicalJson(out);
}

/** After a successful revert, every row the target op touched is as it was before the op first touched it. */
function revertRestored(db: DatabaseSync, target: string): string | null {
  const changes = db.prepare('SELECT tbl, row_id, "before" AS before FROM audit_change WHERE op_id = ? ORDER BY id').all(target) as { tbl: string; row_id: string; before: string | null }[];
  const first = new Map<string, { tbl: string; row_id: string; before: string | null }>();
  for (const c of changes) if (!first.has(`${c.tbl}/${c.row_id}`)) first.set(`${c.tbl}/${c.row_id}`, c);
  for (const c of first.values()) {
    const now = db.prepare(`SELECT * FROM "${c.tbl}" WHERE id = ?`).get(c.row_id);
    const expected = c.before === null ? null : canonicalJson(JSON.parse(c.before));
    if ((now === undefined ? null : canonicalJson({ ...now })) !== expected) return `${c.tbl} ${c.row_id} is not as before ${target}`;
  }
  return null;
}

async function runSequence(seq: Sequence): Promise<Outcome> {
  const out: Outcome = { stats: emptyStats(), i7: [], i8: [], i9: [], i19: [], revert: [], state: [], chain: [], transcript: '' };
  const accepted = new Set<string>();
  const ambiguous = new Set<string>();
  // `supplied`: the approval code the call in progress carries. The audit log keeps that argument redacted, so the check reads it here.
  const holder: { env?: TestEnv; supplied?: string } = {};
  const script = seq.faults.map((f, n) => faultResult(f, n));
  const lines: string[] = [];

  const mail = fakeMail(script, {
    onDeliver(account, msg) {
      const callIndex = mail.calls.length - 1;
      const fault = seq.faults[callIndex] ?? 'sent';
      out.stats.gatewayCalls++;
      out.stats.faults[fault]++;
      const id = msg.messageId.slice(1, msg.messageId.indexOf('.'));
      const attempt = Number(/\.(\d+)@/.exec(msg.messageId)![1]);
      const probe = holder.env!.openRaw(); // a separate connection: it sees only what is committed
      try {
        const db = probe.raw;
        // I7: an email the provider took is never offered again, and one whose outcome is unknown only after a person resolved it as failed.
        if (accepted.has(id)) out.i7.push(`call ${callIndex}: ${id} was offered again after the provider accepted it`);
        if (ambiguous.has(id)) out.i7.push(`call ${callIndex}: ${id} was offered again while its outcome was unknown`);
        if (fault === 'sent') accepted.add(id);
        if (fault === 'unknown' || fault === 'throw' || fault === 'hang') ambiguous.add(id);

        // I8: the email is committed as sending, and a committed op of `email send` set it.
        const row = db.prepare('SELECT * FROM emails WHERE id = ?').get(id) as Record<string, unknown> | undefined;
        if (!row) { out.i8.push(`call ${callIndex}: no committed row for ${id}`); return; }
        if (row.status !== 'sending' || row.attempt_count !== attempt || row.message_id_header !== msg.messageId || typeof row.claimed_at !== 'string') {
          out.i8.push(`call ${callIndex}: ${id} is ${String(row.status)} attempt ${String(row.attempt_count)}, not a committed sending claim for attempt ${attempt}`);
        }
        const claim = db.prepare(`SELECT o.id, o.ok, o.command, o.agent_name, o.args, o.attest_human FROM audit_change c JOIN audit_op o ON o.id = c.op_id
          WHERE c.tbl = 'emails' AND c.row_id = ? AND json_extract(c."after", '$.status') = 'sending' AND json_extract(c."after", '$.attempt_count') = ?`).get(id, attempt) as
          { id: string; ok: number; command: string; agent_name: string; args: string; attest_human: string | null } | undefined;
        if (!claim || claim.ok !== 1 || claim.command !== 'email send') out.i8.push(`call ${callIndex}: no committed email send op set ${id} to sending`);

        // I9: nothing the policy forbids reaches the gateway.
        const to = JSON.parse(String(row.to_addrs)) as string[];
        const all = [...new Set([...to, ...(JSON.parse(String(row.cc_addrs)) as string[]), ...(JSON.parse(String(row.bcc_addrs)) as string[])])];
        for (const a of all) {
          if (db.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(a)) out.i9.push(`call ${callIndex}: ${a} is suppressed`);
          if (db.prepare('SELECT 1 FROM people WHERE email = ? AND do_not_email = 1').get(a)) out.i9.push(`call ${callIndex}: ${a} is do_not_email`);
        }
        const max = getPolicy<number>(db, 'email.max_recipients');
        if (all.length > max) out.i9.push(`call ${callIndex}: ${all.length} recipients over ${max}`);
        const cap = getPolicy<number>(db, 'email.daily_cap');
        const since = new Date(Date.parse(holder.env!.clock.now()) - 86_400_000).toISOString();
        const inWindow = (db.prepare("SELECT COUNT(*) AS n FROM emails WHERE self_reported = 0 AND claimed_at > ? AND status IN ('sending', 'sent', 'unknown')").get(since) as { n: number }).n;
        if (inWindow > cap) out.i9.push(`call ${callIndex}: ${inWindow} sends in 24 h over the cap of ${cap}`);
        if (claim) {
          const agent = db.prepare('SELECT email_send FROM agents WHERE name = ?').get(claim.agent_name) as { email_send: string | null };
          const mode = agent.email_send ?? getPolicy<string>(db, 'email.send_mode');
          if (mode === 'off') out.i9.push(`call ${callIndex}: sent while the mode was off`);
          if (mode === 'ask') {
            const expected = approvalCode({ id, account_id: row.account_id, to, cc: JSON.parse(String(row.cc_addrs)), bcc: JSON.parse(String(row.bcc_addrs)), subject: row.subject, body_text: row.body_text, body_html: row.body_html }, account.address);
            const given = String(holder.supplied ?? '').toUpperCase();
            if (given !== expected) out.i9.push(`call ${callIndex}: ask mode sent with code "${given}", the exact content has ${expected}`);
            if (!claim.attest_human) out.i9.push(`call ${callIndex}: ask mode sent without an attestation`);
          }
        }
        const status = (db.prepare('SELECT status FROM email_accounts WHERE id = ?').get(String(row.account_id)) as { status: string } | undefined)?.status;
        if (status !== 'connected' || account.status !== 'connected') out.i9.push(`call ${callIndex}: the account is ${String(status)}`);
      } finally { probe.close(); }
    },
  });

  const env = makeEnv({ overrides: { mail }, env: { ACRM_SEND_TIMEOUT_MS: '5' } });
  holder.env = env;
  const db = env.openRaw();
  try {
    const acct = await addAccount(env);
    await env.ok('agent register', { name: 'wrt', kind: 'claude-code', role: 'writer' });
    await env.ok('policy set', { key: 'email.send_mode', value: 'auto' }, { reason: 'setup', attestHuman: 'setup' });
    for (const email of PEOPLE) await env.ok('person add', { name: email.slice(0, 2), email });
    await env.ok('person add', { name: 'Dee', email: DNE, do_not_email: true });
    await env.ok('suppression add', { address: SUPPRESSED }, { reason: 'seed' });

    const codes = new Map<string, string>();
    const stale = new Map<string, string>();
    const model: Model = { emails: [], suppressed: [], people: [], ops: [] };
    const refresh = (): void => {
      const now = env.clock.now();
      model.emails = (db.raw.prepare('SELECT * FROM emails ORDER BY id').all() as Record<string, unknown>[]).map((r) => {
        const code = approvalCode({ id: r.id, account_id: r.account_id, to: JSON.parse(String(r.to_addrs)), cc: JSON.parse(String(r.cc_addrs)), bcc: JSON.parse(String(r.bcc_addrs)), subject: r.subject, body_text: r.body_text, body_html: r.body_html }, (db.raw.prepare('SELECT address FROM email_accounts WHERE id = ?').get(String(r.account_id)) as { address: string } | undefined)?.address ?? null);
        const id = String(r.id);
        const before = codes.get(id);
        if (before !== undefined && before !== code) stale.set(id, before);
        codes.set(id, code);
        return { id, status: effectiveStatus(r, now), stored: String(r.status), code, stale: stale.get(id) };
      });
      model.suppressed = (db.raw.prepare('SELECT id FROM suppressions ORDER BY id').all() as { id: string }[]).map((r) => r.id);
      model.people = (db.raw.prepare('SELECT id, email FROM people ORDER BY id').all() as { id: string; email: string | null }[]);
    };
    // I19: an address that was ever suppressed stays suppressed until a successful attested `suppression remove` takes it out.
    const everSuppressed = new Set<string>();
    const checkSuppressions = (index: number): void => {
      for (const a of everSuppressed) if (!model.suppressed.includes(a)) out.i19.push(`step ${index}: ${a} left the suppression list without an attested suppression remove`);
      for (const a of model.suppressed) everSuppressed.add(a);
    };
    refresh();
    checkSuppressions(-1);

    for (const [index, step] of seq.steps.entries()) {
      env.clock.advance(1000);
      const spec = step(model);
      let envelope: Envelope;
      let sendPrecondition: string[] = [];
      if (spec.command === 'test.crash') {
        const id = spec.args.id as string;
        const attempts = (db.raw.prepare('SELECT attempt_count AS n FROM emails WHERE id = ?').get(id) as { n: number }).n + 1;
        withOp(env.rt, db, () => db.raw.prepare("UPDATE emails SET status = 'sending', claimed_at = ?, attempt_count = ?, message_id_header = ?, updated_at = ? WHERE id = ?")
          .run(env.clock.now(), attempts, `<${id}.${attempts}@example.com>`, env.clock.now(), id));
        envelope = { ok: true, data: null };
      } else if (spec.command === 'test.advance') {
        env.clock.advance(spec.args.ms as number);
        envelope = { ok: true, data: null };
      } else if (spec.command === 'test.reconnect') {
        withOp(env.rt, db, () => db.raw.prepare("UPDATE email_accounts SET status = 'connected', updated_at = ? WHERE id = ? AND status <> 'connected'").run(env.clock.now(), acct));
        envelope = { ok: true, data: null };
      } else {
        let before = '';
        let target = '';
        let suppresses = false;
        if (spec.command === 'audit revert') {
          before = snapshot(db.raw); target = spec.args.op as string;
          suppresses = db.raw.prepare("SELECT 1 FROM audit_change WHERE op_id = ? AND tbl = 'suppressions' AND kind = 'insert'").get(target) !== undefined;
        }
        if (spec.command === 'email send') {
          const row = db.raw.prepare('SELECT to_addrs, cc_addrs, bcc_addrs FROM emails WHERE id = ?').get(spec.args.id as string) as Record<string, string> | undefined;
          const all = row ? [...JSON.parse(row.to_addrs), ...JSON.parse(row.cc_addrs), ...JSON.parse(row.bcc_addrs)] as string[] : [];
          sendPrecondition = all.filter((a) => db.raw.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(a) || db.raw.prepare('SELECT 1 FROM people WHERE email = ? AND do_not_email = 1').get(a));
        }
        const callsBefore = mail.calls.length;
        holder.supplied = typeof spec.args.approval_code === 'string' ? spec.args.approval_code : undefined;
        envelope = await env.run(spec.command, spec.args, spec.globals ?? {});
        out.stats.calls++;
        const codeOf = envelope.ok ? 'ok' : envelope.error.code;
        lines.push(`${index}: ${spec.command} ${JSON.stringify(spec.args).slice(0, 160)} ${JSON.stringify(spec.globals ?? {})} -> ${codeOf}${envelope.ok ? '' : ` ${JSON.stringify((envelope.error.details as { reason?: string } | undefined)?.reason ?? '')}`}${spec.approval ? ` [approval ${spec.approval}]` : ''}`);
        if (envelope.ok) out.stats.ok++;

        if (spec.command === 'email send') {
          if (envelope.ok) {
            out.stats.sendOk++;
            if (sendPrecondition.length > 0) out.i9.push(`a send to ${sendPrecondition.join(', ')} succeeded`);
          } else if (envelope.error.code === 'policy_blocked') bump(out.stats.blocks, String((envelope.error.details as { reason: string }).reason));
          else if (envelope.error.code === 'approval_required') bump(out.stats.blocks, spec.approval === 'none' ? 'approval_missing' : 'approval_stale');
          else if (envelope.error.code === 'attestation_required') bump(out.stats.blocks, 'attestation_missing');
          else if (envelope.error.code === 'provider_error') bump(out.stats.blocks, 'provider_error');
          else bump(out.stats.blocks, envelope.error.code);
          if (!envelope.ok && envelope.error.code !== 'provider_error' && mail.calls.length !== callsBefore) out.i9.push(`a refused send (${envelope.error.code}) still reached the gateway`);
        }
        const event = (name: string): void => bump(out.stats.events, name);
        if (envelope.ok && spec.command === 'person update' && spec.args.do_not_email === true) event('flag_set');
        if (envelope.ok && spec.command === 'person update' && spec.args.do_not_email === false) event('flag_cleared');
        if (envelope.ok && spec.command === 'person update' && spec.args.email !== undefined) event('flagged_address_changed');
        if (envelope.ok && spec.command === 'person add' && spec.args.do_not_email === true) event('flagged_person_added');
        if (envelope.ok && spec.command === 'person delete') event(spec.args.force ? 'flagged_person_deleted_force' : 'flagged_person_deleted');
        if (spec.command === 'suppression remove') {
          if (envelope.ok) {
            event('suppression_removed');
            const address = spec.args.address as string;
            // Only an attested remove excuses an address leaving the list; an unattested success would show up as an I19 violation.
            if (spec.globals?.attestHuman) everSuppressed.delete(address);
            if (db.raw.prepare('SELECT 1 FROM people WHERE email = ? AND do_not_email = 1').get(address)) out.i19.push(`after suppression remove, a person with ${address} is still do_not_email`);
          } else if (envelope.error.code === 'attestation_required') event('suppression_remove_unattested');
        }
        if (spec.command === 'email resolve' && envelope.ok && spec.args.outcome === 'failed') ambiguous.delete(spec.args.id as string);
        if (envelope.ok && REVERTIBLE_COMMANDS.includes(spec.command)) model.ops.push({ id: envelope.op!, command: spec.command });
        if (spec.command === 'audit revert') {
          const command = model.ops.find((o) => o.id === target)?.command ?? 'other';
          if (suppresses && envelope.ok) out.revert.push(`revert of ${target} put an address on the list and was allowed`);
          if (suppresses && !envelope.ok && envelope.error.code === 'not_revertible') event('revert_refused_suppresses');
          if (envelope.ok) {
            bump(out.stats.revertOk, command);
            const problem = revertRestored(db.raw, target);
            if (problem) out.revert.push(`revert of ${target} (${command}): ${problem}`);
            else out.stats.revertsRestoring++;
          } else {
            bump(out.stats.revertRefused, command);
            if (snapshot(db.raw) !== before) out.revert.push(`refused revert of ${target} (${command}, ${envelope.error.code}) changed the state`);
          }
        }
      }
      refresh();
      checkSuppressions(index);
    }

    // The state any command sequence must leave behind.
    for (const e of db.raw.prepare('SELECT * FROM emails').all() as Record<string, unknown>[]) {
      if (!['draft', 'sending', 'sent', 'failed', 'unknown'].includes(String(e.status))) out.state.push(`${String(e.id)} has status ${String(e.status)}`);
      if (e.status === 'sent' && typeof e.sent_at !== 'string') out.state.push(`${String(e.id)} is sent without sent_at`);
      if (e.status === 'sending' && typeof e.claimed_at !== 'string') out.state.push(`${String(e.id)} is sending without claimed_at`);
      if (e.status === 'draft' && (e.attempt_count as number) > 0 && e.claimed_at === null) out.state.push(`${String(e.id)} has attempts but no claim`);
      const acts = (db.raw.prepare('SELECT COUNT(*) AS n FROM activities WHERE email_id = ?').get(e.id as string) as { n: number }).n;
      if (acts > 1) out.state.push(`${String(e.id)} has ${acts} activities`);
      if (acts > 0 && e.status !== 'sent') out.state.push(`${String(e.id)} has an activity but is ${String(e.status)}`);
    }
    const chain = verifyChain(db.raw);
    out.chain.push(...chain.problems.map(String));
    const target = new DatabaseSync(':memory:');
    try {
      replayInto(db.raw, target);
      out.chain.push(...diffAudited(db.raw, target).map(String));
    } finally { target.close(); }
    out.transcript = lines.join('\n');
    return out;
  } finally {
    db.close();
    env.dispose();
  }
}

const describe = (o: Outcome, problems: string[]): string => `${problems.join('\n')}\nsequence:\n${o.transcript}`;

async function check(pick: (o: Outcome) => string[], runs = RUNS): Promise<void> {
  await fc.assert(fc.asyncProperty(sequenceArb, async (seq) => {
    const o = await runSequence(seq);
    const problems = pick(o);
    assert.deepEqual(problems, [], describe(o, problems));
  }), { numRuns: runs });
}

// ---- properties ----

// Each property runs half the usual number of sequences: all four instruments watch every run, and the explore test below pins what a run sees.
const RUNS_EACH = Math.max(4, Math.ceil(RUNS / 2));

test('I7: the gateway accepts each email id at most once', async () => {
  await check((o) => o.i7, RUNS_EACH);
});

test('I8: every gateway call is preceded by a committed op that set the email to sending', async () => {
  await check((o) => o.i8, RUNS_EACH);
});

test('I9: no gateway call violates suppression, do_not_email, limits, mode off, or ask without the code for the exact content', async () => {
  await check((o) => o.i9, RUNS_EACH);
});

test('I19: a suppression leaves the list only through suppression remove with an attestation', async () => {
  await check((o) => o.i19, RUNS_EACH);
});

test('every revert of an email or suppression op restores the earlier state or is refused and changes nothing', async () => {
  await check((o) => o.revert, RUNS_EACH);
});

test('chain verifies and replay matches after any email action sequence, and the email rows stay coherent', async () => {
  await check((o) => [...o.chain, ...o.state], RUNS_EACH);
});

// ---- the generator reaches what it claims to ----

const SEED = 20261209;
const SEQUENCES = 50;

test('the generator explores: gateway calls of every kind, every kind of block, and reverts that restore or are refused', async () => {
  const total = emptyStats();
  const add = (into: Record<string, number>, from: Record<string, number>): void => { for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v; };
  const sequences = fc.sample(sequenceArb, { numRuns: SEQUENCES, seed: SEED });
  for (const seq of sequences) {
    const o = await runSequence(seq);
    for (const problems of [o.i7, o.i8, o.i9, o.i19, o.revert, o.state, o.chain]) assert.deepEqual(problems, [], describe(o, problems));
    const s = o.stats;
    total.calls += s.calls; total.ok += s.ok; total.gatewayCalls += s.gatewayCalls; total.sendOk += s.sendOk; total.revertsRestoring += s.revertsRestoring;
    add(total.faults, s.faults); add(total.blocks, s.blocks); add(total.revertOk, s.revertOk); add(total.revertRefused, s.revertRefused); add(total.events, s.events);
  }
  const note = JSON.stringify(total);
  if (process.env.ACRM_EXPLORE_STATS === '1') console.log(`email explore stats: ${note}`);
  // Measured at this seed (50 sequences): 1348 calls, 1042 ok (77%), 164 gateway calls (79 sent, 25 failed, 8 failed with reauth, 29 unknown, 11 thrown, 12 hung),
  // blocks: mode off 28, suppressed 18 (a do_not_email person's address is on the list, so that block is now reported as suppressed), too many recipients 6, daily cap 16,
  // approval missing 8, approval stale 7, no attestation 1, not connected 27; reverts that succeeded: draft 30, delete 5, record 10, update 5, person add 5, update 7, delete 5 (67 checked as restoring);
  // refused (state unchanged): draft 23, update 16, delete 1, record 3, suppression add 10, suppression remove 7, send 8, person update 16, person add 2, person delete 1.
  // I19 events: flag set 20, flag cleared 22, flagged address changed 40, flagged person added 18, flagged person deleted 18 plain and 21 forced, suppression removed 35 and refused unattested 6,
  // reverts refused because the op had put an address on the list 23. The floors leave margin.
  assert.ok(total.ok / total.calls > 0.6, `ok rate ${total.ok}/${total.calls}: ${note}`);
  assert.ok(total.gatewayCalls >= 100, `gateway calls: ${note}`);
  assert.ok(total.sendOk >= 50, `sends that succeeded: ${note}`);
  for (const [fault, floor] of Object.entries({ sent: 50, failed: 8, failed_reauth: 4, unknown: 12, throw: 4, hang: 5 })) assert.ok(total.faults[fault as Fault] >= floor, `${fault} outcomes: ${note}`);
  for (const [block, floor] of Object.entries({ suppressed: 8, too_many_recipients: 2, daily_cap: 6, mode_off: 12, approval_missing: 3, approval_stale: 3, attestation_missing: 1, not_connected: 12 })) {
    assert.ok((total.blocks[block] ?? 0) >= floor, `${block} blocks: ${note}`);
  }
  for (const [kind, floor] of Object.entries({ 'email draft': 15, 'email update': 2, 'email delete': 2, 'email record': 5, 'person add': 2, 'person update': 3, 'person delete': 2 })) assert.ok((total.revertOk[kind] ?? 0) >= floor, `successful reverts of ${kind}: ${note}`);
  for (const [kind, floor] of Object.entries({ 'email draft': 8, 'email update': 8, 'suppression add': 4, 'suppression remove': 3, 'email send': 4, 'person update': 8, 'person add': 1 })) assert.ok((total.revertRefused[kind] ?? 0) >= floor, `refused reverts of ${kind}: ${note}`);
  for (const [event, floor] of Object.entries({
    flag_set: 10, flag_cleared: 10, flagged_address_changed: 20, flagged_person_added: 8, flagged_person_deleted: 8, flagged_person_deleted_force: 10,
    suppression_removed: 15, suppression_remove_unattested: 3, revert_refused_suppresses: 12,
  })) assert.ok((total.events[event] ?? 0) >= floor, `${event} events: ${note}`);
  assert.ok(total.revertsRestoring >= 35, `reverts verified as restoring: ${note}`);
});
