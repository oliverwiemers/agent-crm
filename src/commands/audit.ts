import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { anchorPathProblem, checkAnchorFile, syncAnchorFile } from '../core/anchor-file.ts';
import type { AnchorFileReport } from '../core/anchor-file.ts';
import { anchorHashAt, verifyChain } from '../core/audit.ts';
import { AcrmError } from '../core/errors.ts';
import { canonicalJson } from '../core/json.ts';
import type { CommandDef } from '../core/registry.ts';
import { diffAudited, replayInto } from '../core/replay.ts';
import { revertOp } from '../core/revert.ts';
import type { Schema } from '../core/validate.ts';
import { cutText, validate } from '../core/validate.ts';
import { commandLine } from '../core/hint.ts';
import { isAbsolute } from 'node:path';
import { getPolicy } from './policy.ts';
import { DAY_MS } from '../core/clock.ts';

type Row = Record<string, any>;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: DAY_MS } as const;
const RELATIVE = /^(\d{1,4})([mhd])$/;
const TIME_HINT = 'give an ISO-8601 time such as 2026-03-01T09:00:00Z, or a span back from now such as 30m, 24h or 7d';

const parseJson = (text: string | null): unknown => (text === null ? null : JSON.parse(text));
const opArg: Schema = { type: 'string', minLength: 1, maxLength: 100, description: 'an operation id, op_<id>, from `acrm audit log`' };

/** A time bound as an ISO instant. Relative spans count back from the command's own clock. */
function boundOf(name: string, value: string, now: string): string {
  const rel = RELATIVE.exec(value);
  if (rel) return new Date(Date.parse(now) - Number(rel[1]) * UNIT_MS[rel[2] as keyof typeof UNIT_MS]).toISOString();
  if (!validate({ type: 'string', format: 'date-time' }, value).ok) {
    throw new AcrmError('validation', `${name} "${cutText(value, 100)}" is not a real time`, TIME_HINT);
  }
  return new Date(Date.parse(value)).toISOString();
}

/** Columns that differ between the two images, as {before, after}. Insert and delete list every column. */
function diffOf(kind: string, before: string | null, after: string | null): Record<string, { before: unknown; after: unknown }> {
  const b = (parseJson(before) ?? {}) as Row;
  const a = (parseJson(after) ?? {}) as Row;
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  for (const col of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const was = col in b ? b[col] : null;
    const now = col in a ? a[col] : null;
    if (kind !== 'update' || canonicalJson(was) !== canonicalJson(now)) diff[col] = { before: was, after: now };
  }
  return diff;
}

interface Cursor { ts: string; src: 'o' | 'r'; n: number }
// Within one timestamp, ops come before reads, and higher seq or id first.
const rank = (src: 'o' | 'r'): number => (src === 'o' ? 1 : 0);

function decodeCursor(text: string): Cursor {
  try {
    const v = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as Cursor;
    if (typeof v.ts === 'string' && (v.src === 'o' || v.src === 'r') && Number.isSafeInteger(v.n)) return v;
  } catch { /* falls through to the error */ }
  throw new AcrmError('validation', 'the cursor is not valid', 'pass the next_cursor value from the previous audit log result unchanged');
}

interface LogItem { ts: string; src: 'o' | 'r'; n: number; item: Row }

/** A field of a text line. Control characters, odd whitespace and runs of spaces become underscores, so the line stays one line and the two-space separators stay unambiguous. */
const token = (text: string | null): string => (text === null || text === '' ? '-' : text.replace(/[\p{Cc}\p{Cf}\p{Z}]/gu, (c) => (c === ' ' ? c : '_')).replace(/ {2,}/g, '_'));

const logLine = (i: Row): string =>
  `${i.ts}  ${token(i.agent)}  ${token(i.command)}  ${i.ok ? 'ok' : token(i.error_code)}  ${i.change_count ?? 0} changes  ${JSON.stringify(i.reason ?? '')}`;

const log: CommandDef = {
  name: 'audit log', kind: 'read', role: 'reader',
  summary: 'List what agents did, newest first: one item per operation with who, when, which command, whether it worked, why, and how many rows it changed. Filter by agent, time, command, record id or failures',
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      agent: { type: 'string', maxLength: 100, description: 'only this agent, by name or id' },
      since: { type: 'string', maxLength: 40, description: 'only at or after this time: ISO-8601, or a span back from now such as 30m, 24h, 7d' },
      until: { type: 'string', maxLength: 40, description: 'only at or before this time, same forms as since' },
      command: { type: 'string', maxLength: 100, description: 'only commands starting with this, such as "deal" or "deal update"' },
      entity: { type: 'string', maxLength: 100, description: 'only operations that changed this record id (for reads, whose arguments mention it)' },
      failed_only: { type: 'boolean', description: 'only failed and refused calls' },
      include_reads: { type: 'boolean', description: 'also list reads from the access log, marked read: true' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `page size, default ${DEFAULT_LIMIT}` },
      cursor: { type: 'string', maxLength: 500, description: 'next_cursor from the previous page' },
      format: { type: 'string', enum: ['json', 'text'], default: 'json', description: 'text adds data.text, one line per item' },
    },
  },
  examples: [
    'acrm audit log --agent wendy --since 24h --command deal --as me',
    'acrm audit log --entity deal_<id> --as me',
    'acrm audit log --failed-only --since 7d --format text --as me',
    'acrm audit log --include-reads --agent wendy --since 1h --as me',
  ],
  handler(ctx, args) {
    const limit: number = args.limit ?? DEFAULT_LIMIT;
    const cursor = args.cursor === undefined ? null : decodeCursor(args.cursor);
    const where = { o: [] as string[], r: [] as string[] };
    const params = { o: [] as SQLInputValue[], r: [] as SQLInputValue[] };
    const both = (sql: string, ...values: SQLInputValue[]): void => { for (const s of ['o', 'r'] as const) { where[s].push(sql); params[s].push(...values); } };
    if (args.agent !== undefined) both('(agent_name = ? OR agent_id = ?)', args.agent, args.agent);
    if (args.since !== undefined) both('ts >= ?', boundOf('since', args.since, ctx.now));
    if (args.until !== undefined) both('ts <= ?', boundOf('until', args.until, ctx.now));
    if (args.command !== undefined) both('substr(command, 1, ?) = ?', Array.from(args.command as string).length, args.command);
    if (args.entity !== undefined) {
      where.o.push('EXISTS (SELECT 1 FROM audit_change c WHERE c.op_id = audit_op.id AND c.row_id = ?)');
      params.o.push(args.entity);
      where.r.push('instr(args, ?) > 0');
      params.r.push(args.entity);
    }
    if (args.failed_only) where.o.push('ok = 0');
    if (cursor) {
      const c = cursor;
      // Ops sort before reads at the same ts, so a read cursor has already passed every op at its ts.
      where.o.push(c.src === 'o' ? '(ts < ? OR (ts = ? AND seq < ?))' : 'ts < ?');
      params.o.push(...(c.src === 'o' ? [c.ts, c.ts, c.n] : [c.ts]));
      where.r.push(c.src === 'r' ? '(ts < ? OR (ts = ? AND id < ?))' : 'ts <= ?');
      params.r.push(...(c.src === 'r' ? [c.ts, c.ts, c.n] : [c.ts]));
    }
    const clause = (s: 'o' | 'r'): string => (where[s].length ? ` WHERE ${where[s].join(' AND ')}` : '');

    const found: LogItem[] = (ctx.db.prepare(
      `SELECT seq, id, ts, agent_name, command, ok, error_code, reason, attest_human, parent_op, change_count, result_summary FROM audit_op${clause('o')} ORDER BY ts DESC, seq DESC LIMIT ?`,
    ).all(...params.o, limit + 1) as Row[]).map((r) => ({
      ts: r.ts, src: 'o', n: r.seq,
      item: {
        op: r.id, seq: r.seq, ts: r.ts, agent: r.agent_name, command: r.command, ok: r.ok === 1, error_code: r.error_code, reason: r.reason,
        attest_human: r.attest_human, parent_op: r.parent_op, change_count: r.change_count, summary: parseJson(r.result_summary),
      },
    }));
    if (args.include_reads && !args.failed_only) {
      for (const r of ctx.db.prepare(
        `SELECT id, ts, agent_name, command, result_summary FROM access_log${clause('r')} ORDER BY ts DESC, id DESC LIMIT ?`,
      ).all(...params.r, limit + 1) as Row[]) {
        found.push({ ts: r.ts, src: 'r', n: r.id, item: { read: true, ts: r.ts, agent: r.agent_name, command: r.command, ok: true, summary: parseJson(r.result_summary) } });
      }
    }
    found.sort((a, b) => (a.ts === b.ts ? (a.src === b.src ? b.n - a.n : rank(b.src) - rank(a.src)) : a.ts < b.ts ? 1 : -1));
    const page = found.slice(0, limit);
    const last = page[page.length - 1];
    const data: Row = {
      items: page.map((p) => p.item),
      next_cursor: found.length > limit && last ? Buffer.from(JSON.stringify({ ts: last.ts, src: last.src, n: last.n })).toString('base64url') : null,
    };
    if (args.format === 'text') data.text = page.map((p) => logLine(p.item)).join('\n');
    return data;
  },
};

const changesOf = (ctx: { db: DatabaseSync }, opId: string): Row[] =>
  (ctx.db.prepare('SELECT tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id').all(opId) as Row[])
    .map((c) => ({ tbl: c.tbl, row_id: c.row_id, kind: c.kind, diff: diffOf(c.kind, c.before, c.after) }));

const show: CommandDef = {
  name: 'audit show', kind: 'read', role: 'reader', positional: ['op'],
  summary: 'Show one operation in full (who, command, stored arguments, reason, result, hashes) with every row it changed and, per row, only the columns that differ',
  args: { type: 'object', required: ['op'], additionalProperties: false, properties: { op: opArg } },
  examples: ['acrm audit show op_<id> --as me'],
  handler(ctx, args) {
    const r = ctx.db.prepare('SELECT * FROM audit_op WHERE id = ?').get(args.op) as Row | undefined;
    if (!r) throw new AcrmError('not_found', `no operation ${cutText(String(args.op), 100)}`, 'list operations with `acrm audit log`');
    return {
      op: r.id, seq: r.seq, ts: r.ts, agent_id: r.agent_id, agent: r.agent_name, session: r.session, interface: r.interface, command: r.command,
      args: parseJson(r.args), reason: r.reason, attest_human: r.attest_human, ok: r.ok === 1, error_code: r.error_code,
      result_summary: parseJson(r.result_summary), parent_op: r.parent_op, evidence: parseJson(r.evidence), schema_version: r.schema_version,
      change_count: r.change_count, prev_hash: r.prev_hash, hash: r.hash, changes: changesOf(ctx, r.id),
    };
  },
};

const history: CommandDef = {
  name: 'audit history', kind: 'read', role: 'reader', positional: ['id'],
  summary: 'Show every change ever made to one record, oldest first: which agent, when, which command, why, and what changed',
  args: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string', minLength: 1, maxLength: 100, description: 'a record id such as deal_<id>' } } },
  examples: ['acrm audit history deal_<id> --as me', 'acrm audit history per_<id> --as me'],
  handler(ctx, args) {
    const rows = ctx.db.prepare(
      `SELECT o.id AS op, o.seq, o.ts, o.agent_name, o.command, o.reason, c.tbl, c.kind, c."before" AS before, c."after" AS after
       FROM audit_change c JOIN audit_op o ON o.id = c.op_id WHERE c.row_id = ? ORDER BY o.seq, c.id`,
    ).all(args.id) as Row[];
    if (rows.length === 0) throw new AcrmError('not_found', `no change to a record ${cutText(String(args.id), 100)} is logged`, 'check the id; `acrm audit log --entity <id>` also searches by id');
    return {
      items: rows.map((r) => ({ op: r.op, seq: r.seq, ts: r.ts, agent: r.agent_name, command: r.command, reason: r.reason, tbl: r.tbl, kind: r.kind, diff: diffOf(r.kind, r.before, r.after) })),
    };
  },
};

const verify: CommandDef = {
  name: 'audit verify', kind: 'read', role: 'reader',
  summary: 'Check the log has not been tampered with: recompute the hash chain, then rebuild the data from the log alone in a scratch database and compare it with the live data. ok is true only if both pass. '
    + 'With anchor_seq and anchor_hash (the seq and hash that `audit head` gave earlier, kept somewhere the agents cannot write) it also checks that operation is still there with the same recomputed hash, which catches a log cut short at the end or rewritten whole. '
    + 'When the policy audit.anchor_path is set, a passing verify also adds a line to that anchor file (anchor_file). With check_file, a copy of an anchor file kept elsewhere is read and compared with the log (check_file); it is never written',
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      anchor_seq: { type: 'integer', minimum: 1, description: 'the seq from an earlier `audit head`; give it with anchor_hash' },
      anchor_hash: { type: 'string', minLength: 1, maxLength: 200, description: 'the hash from the same `audit head`; give it with anchor_seq' },
      check_file: { type: 'string', minLength: 1, maxLength: 4096, description: 'an absolute path to a copy of an anchor file; it is only read, never written' },
    },
  },
  examples: ['acrm audit verify --as me', 'acrm audit verify --anchor-seq 120 --anchor-hash <hash> --as me', 'acrm audit verify --check-file /Volumes/usb/anchor.txt --as me'],
  handler(ctx, args) {
    if ((args.anchor_seq === undefined) !== (args.anchor_hash === undefined)) {
      throw new AcrmError('validation', 'anchor_seq and anchor_hash go together', 'give both anchor_seq and anchor_hash, the seq and the hash that `acrm audit head` printed, or neither');
    }
    if (args.check_file !== undefined && !isAbsolute(args.check_file)) {
      throw new AcrmError('validation', 'check_file must be an absolute path', 'give the full path of the copy, such as /Volumes/usb/anchor.txt');
    }
    const report = verifyChain(ctx.db);
    const target = new DatabaseSync(':memory:');
    target.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
    let replay: { ok: boolean; differences: string[] };
    try {
      replayInto(ctx.db, target);
      const differences = diffAudited(ctx.db, target);
      replay = { ok: differences.length === 0, differences };
    } catch (e) {
      replay = { ok: false, differences: [`the log could not be replayed: ${e instanceof Error ? e.message : String(e)}`] };
    } finally {
      target.close();
    }
    const { ok: chainOk, ...rest } = report;
    let anchor: { seq: number; ok: boolean; found_hash: string | null; detail: string } | undefined;
    if (args.anchor_seq !== undefined) {
      const at = anchorHashAt(ctx.db, args.anchor_seq);
      const matches = at.hash !== null && at.hash === args.anchor_hash;
      anchor = {
        seq: args.anchor_seq, ok: chainOk && matches, found_hash: at.hash,
        detail: !at.found ? ((at.last ?? 0) >= args.anchor_seq
          ? `the anchored operation at seq ${args.anchor_seq} is missing from the log: the log goes on to seq ${at.last} but has no operation at that seq`
          : `the log has been cut short: it ends at seq ${at.last ?? 0}, before the anchor at seq ${args.anchor_seq}`)
          : at.hash === null ? `the operation at seq ${args.anchor_seq} cannot be hashed from its stored values`
            : !matches ? `the operation at seq ${args.anchor_seq} has recomputed hash ${at.hash}, not the anchor hash: the log was rewritten or altered`
              : !chainOk ? `the operation at seq ${args.anchor_seq} matches the anchor, but the chain has problems (see problems)`
                : `the operation at seq ${args.anchor_seq} is there and its recomputed hash equals the anchor, and the chain verifies`,
      };
    }
    const checkFile = args.check_file === undefined ? undefined : { path: args.check_file as string, ...checkAnchorFile(ctx.db, args.check_file) };
    const passed = chainOk && replay.ok && (anchor?.ok ?? true) && (checkFile?.ok ?? true);
    let anchorFile: AnchorFileReport | undefined;
    const anchorPath = getPolicy<string | null>(ctx.db, 'audit.anchor_path');
    if (anchorPath !== null) {
      const problem = anchorPathProblem(ctx.rt, anchorPath);
      const top = ctx.db.prepare('SELECT max(seq) AS seq FROM audit_op').get() as { seq: number | null };
      const hash = top.seq === null ? null : anchorHashAt(ctx.db, top.seq).hash;
      anchorFile = problem !== null
        ? { path: anchorPath, ok: false, checkpoints: 0, appended: false, detail: `${problem}; set the policy audit.anchor_path to another path, and nothing was written` }
        : syncAnchorFile(ctx.db, anchorPath, { passed: passed && hash !== null, head: { seq: top.seq ?? 0, hash: hash ?? '' }, now: ctx.now });
    }
    return {
      ok: passed && (anchorFile?.ok ?? true), chain_ok: chainOk, ...rest, replay, ...(anchor ? { anchor } : {}),
      ...(anchorFile ? { anchor_file: anchorFile } : {}),
      ...(checkFile ? { check_file: { path: checkFile.path, ok: checkFile.ok, checkpoints: checkFile.checkpoints, detail: checkFile.detail } } : {}),
    };
  },
};

const head: CommandDef = {
  name: 'audit head', kind: 'read', role: 'reader',
  summary: 'Show the newest operation in the chain (seq, hash, ts) and db_id, the first 16 characters of the hash of operation 1, which names this database and never changes. Keep seq and hash somewhere the agents cannot write (an anchor): later `acrm audit verify --anchor-seq <seq> --anchor-hash <hash>` recomputes the chain and proves nothing up to that operation was cut off or rewritten',
  args: { type: 'object', additionalProperties: false },
  examples: ['acrm audit head --as me', 'acrm audit verify --anchor-seq <seq> --anchor-hash <hash> --as me'],
  handler(ctx) {
    const r = ctx.db.prepare('SELECT seq, hash, ts FROM audit_op ORDER BY seq DESC LIMIT 1').get() as Row | undefined;
    if (!r) throw new AcrmError('internal', 'the audit log is empty', 'the database is damaged; run `acrm doctor`');
    const first = ctx.db.prepare('SELECT hash FROM audit_op WHERE seq = 1').get() as { hash: string } | undefined;
    return { seq: r.seq, hash: r.hash, ts: r.ts, db_id: first === undefined ? null : first.hash.slice(0, 16) };
  },
};

const revert: CommandDef = {
  name: 'audit revert', kind: 'write', role: 'admin', requiresReason: true, batchable: false, positional: ['op'],
  summary: 'Undo one operation by applying its inverse as a new operation. Refused for: operations that needed a human attestation (policy set, agent update), agent register, email sends and other outside effects, any operation that put an address on the never-email list, failed operations, and any whose rows a later operation changed',
  args: { type: 'object', required: ['op'], additionalProperties: false, properties: { op: opArg } },
  examples: ['acrm audit revert op_<id> --reason "deleted by mistake" --as me'],
  handler(ctx, args) {
    const target = ctx.db.prepare('SELECT command, ok FROM audit_op WHERE id = ?').get(args.op) as { command: string; ok: number } | undefined;
    const def = target === undefined ? undefined : ctx.registry.get(target.command);
    if (target?.ok === 1 && def !== undefined && (def.sensitive || def.revertible === false)) {
      throw new AcrmError('not_revertible', `${def.name} cannot be reverted`,
        def.sensitive
          ? `${def.name} needed a human attestation, and a revert would bypass it; make the opposite change with the original command, \`${commandLine(def, '...')}\`, with the person's approval`
          : def.notRevertibleHint ?? `operations of ${def.name} stay as they happened; make the opposite change with a new command`);
    }
    const { reverted, rows } = revertOp(ctx.db, args.op, {
      schemaVersion: ctx.schemaVersion,
      // Sensitive and revertible: false commands were refused above (revertOp refuses failed operations before it asks).
      revertible: (command) => {
        const def = ctx.registry.get(command);
        return def !== undefined && def.kind === 'write' && def.bootstrap !== true;
      },
    });
    return { reverted, rows, reverts: args.op };
  },
};

export const auditCommands: CommandDef[] = [log, show, history, verify, head, revert];
