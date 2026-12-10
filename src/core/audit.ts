import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson, sha256Hex } from './json.ts';
import { wellFormed } from './validate.ts';

export interface OpInput {
  id: string; ts: string; agentId: string | null; agentName: string | null; session: string | null;
  interface: 'cli' | 'mcp' | 'system'; command: string; args: unknown; reason: string | null; attestHuman: string | null;
  ok: boolean; errorCode: string | null; resultSummary: unknown; parentOp: string | null; evidence: unknown; schemaVersion: number;
}

export interface ChangeRow { id: number; tbl: string; row_id: string; kind: string; before: string | null; after: string | null }
export interface OpRow {
  seq: number; id: string; ts: string; agent_id: string | null; agent_name: string | null; session: string | null;
  interface: string; command: string; args: string | null; reason: string | null; attest_human: string | null;
  ok: number; error_code: string | null; result_summary: string | null; parent_op: string | null; evidence: string | null;
  schema_version: number; change_count: number; prev_hash: string | null; hash: string;
}

/** Text as SQLite will store it: a lone surrogate becomes U+FFFD there, so the hash must be taken over the same text. */
const text = <T extends string | null>(value: T): T => (value === null ? value : wellFormed(value) as T);
const storeJson = (value: unknown): string | null => (value === null || value === undefined ? null : wellFormed(canonicalJson(value)));

/**
 * The hash commits to the stored values exactly, not to a reading of them: every column as stored (JSON columns as their text,
 * `ok` as its number) and the op's changes in id order, each with its id. Re-serialising JSON, turning NULL into '' or 0 into -1
 * all change the hash.
 */
export function chainHash(prevHash: string | null, op: OpRow, changes: ChangeRow[]): string {
  const body = canonicalJson({
    seq: op.seq, id: op.id, ts: op.ts, agent_id: op.agent_id, agent_name: op.agent_name, session: op.session,
    interface: op.interface, command: op.command, args: op.args, reason: op.reason, attest_human: op.attest_human,
    ok: op.ok, error_code: op.error_code, result_summary: op.result_summary, parent_op: op.parent_op,
    evidence: op.evidence, schema_version: op.schema_version, change_count: op.change_count,
    changes: changes.map((c) => ({ id: c.id, tbl: c.tbl, row_id: c.row_id, kind: c.kind, before: c.before, after: c.after })),
  });
  return sha256Hex((prevHash ?? '') + '\n' + body);
}

const changesOf = (db: DatabaseSync, opId: string): ChangeRow[] =>
  (db.prepare('SELECT id, tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id').all(opId) as unknown as ChangeRow[])
    .map((c) => ({ ...c, tbl: text(c.tbl), row_id: text(c.row_id), kind: text(c.kind), before: text(c.before), after: text(c.after) }));

/**
 * Writes the audit_op row for the changes captured under op.id. The caller holds BEGIN IMMEDIATE. Every text value is made
 * well-formed before it is hashed, so the hash is over exactly what SQLite stores, whatever text reaches this point.
 * (The changes are read back from SQLite, which wrote them, so they are already as stored.)
 */
export function appendOp(db: DatabaseSync, op: OpInput): { seq: number; hash: string; changeCount: number } {
  const last = db.prepare('SELECT seq, hash FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string } | undefined;
  const changes = changesOf(db, op.id);
  const row: OpRow = {
    seq: (last?.seq ?? 0) + 1, id: text(op.id), ts: text(op.ts), agent_id: text(op.agentId), agent_name: text(op.agentName), session: text(op.session),
    interface: op.interface, command: text(op.command), args: storeJson(op.args), reason: text(op.reason), attest_human: text(op.attestHuman),
    ok: op.ok ? 1 : 0, error_code: text(op.errorCode), result_summary: storeJson(op.resultSummary), parent_op: text(op.parentOp),
    evidence: storeJson(op.evidence), schema_version: op.schemaVersion, change_count: changes.length,
    prev_hash: last?.hash ?? null, hash: '',
  };
  row.hash = chainHash(row.prev_hash, row, changes);
  db.prepare(`INSERT INTO audit_op(seq, id, ts, agent_id, agent_name, session, interface, command, args, reason, attest_human, ok, error_code,
      result_summary, parent_op, evidence, schema_version, change_count, prev_hash, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.seq, row.id, row.ts, row.agent_id, row.agent_name, row.session, row.interface, row.command, row.args, row.reason,
    row.attest_human, row.ok, row.error_code, row.result_summary, row.parent_op, row.evidence, row.schema_version,
    row.change_count, row.prev_hash, row.hash);
  return { seq: row.seq, hash: row.hash, changeCount: changes.length };
}

export interface VerifyReport {
  ok: boolean; ops: number; changes: number; head: string | null;
  problems: { seq: number | null; kind: 'hash_mismatch' | 'prev_mismatch' | 'seq_gap' | 'orphan_change' | 'change_count_mismatch'; detail: string }[];
}

type Raw = Record<string, unknown>;

/** A row read with big integers: safe integers become numbers (so hashes stay as they were), the rest are reported by column name. */
function narrow(row: Raw): { row: Raw; unsafe: string[] } {
  const out: Raw = {};
  const unsafe: string[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'bigint') {
      if (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)) out[k] = Number(v);
      else { out[k] = v; unsafe.push(`${k} = ${v}`); }
    } else out[k] = v;
  }
  return { row: out, unsafe };
}

/** Recomputes the whole chain: gapless seq, prev links, hashes, change counts, and changes that belong to no op. Never throws on what is stored. */
export function verifyChain(db: DatabaseSync): VerifyReport {
  const problems: VerifyReport['problems'] = [];
  let expectedSeq = 1;
  let prevHash: string | null = null;
  let ops = 0;
  const opsStmt = db.prepare('SELECT * FROM audit_op ORDER BY seq');
  opsStmt.setReadBigInts(true);
  const changesStmt = db.prepare('SELECT id, tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id');
  changesStmt.setReadBigInts(true);
  for (const raw of opsStmt.iterate() as Iterable<unknown> as Iterable<Raw>) {
    ops++;
    const { row, unsafe } = narrow(raw);
    const op = row as unknown as OpRow;
    const label = `audit_op seq=${String(raw.seq)}`;
    const seqIsSafe = typeof op.seq === 'number';
    const changeRows = (changesStmt.all(op.id) as Raw[]).map(narrow);
    const changes = changeRows.map((c) => c.row) as unknown as ChangeRow[];
    for (const c of changeRows) if (c.unsafe.length > 0) unsafe.push(`change ${c.unsafe.join(', ')}`);
    if (unsafe.length > 0) {
      problems.push({ seq: seqIsSafe ? op.seq : null, kind: 'hash_mismatch', detail: `${label}: stored integer outside the safe range (${unsafe.join('; ')})` });
    }
    if (seqIsSafe) {
      if (op.seq !== expectedSeq) problems.push({ seq: op.seq, kind: 'seq_gap', detail: `expected seq ${expectedSeq}, found ${op.seq}` });
      expectedSeq = op.seq + 1;
    }
    const at = seqIsSafe ? op.seq : null;
    if (op.prev_hash !== prevHash) problems.push({ seq: at, kind: 'prev_mismatch', detail: `${label}: prev_hash ${op.prev_hash} does not match the previous op's hash ${prevHash}` });
    if (changes.length !== op.change_count) problems.push({ seq: at, kind: 'change_count_mismatch', detail: `${label}: op records ${String(op.change_count)} changes, found ${changes.length}` });
    if (unsafe.length === 0) {
      let recomputed: string | null = null;
      try {
        recomputed = chainHash(op.prev_hash, op, changes);
      } catch (e) {
        problems.push({ seq: at, kind: 'hash_mismatch', detail: `${label}: the stored values cannot be hashed: ${(e as Error).message}` });
      }
      if (recomputed !== null && recomputed !== op.hash) problems.push({ seq: at, kind: 'hash_mismatch', detail: `${label}: stored hash ${op.hash} differs from recomputed ${recomputed}` });
    }
    prevHash = op.hash;
  }
  const orphanStmt = db.prepare('SELECT c.id AS id, c.op_id AS op_id FROM audit_change c LEFT JOIN audit_op o ON o.id = c.op_id WHERE o.id IS NULL ORDER BY c.id');
  orphanStmt.setReadBigInts(true);
  for (const o of orphanStmt.all() as { id: bigint; op_id: string }[]) problems.push({ seq: null, kind: 'orphan_change', detail: `audit_change ${String(o.id)} belongs to unknown op ${o.op_id}` });
  const changes = (db.prepare('SELECT count(*) AS n FROM audit_change').get() as { n: number }).n;
  return { ok: problems.length === 0, ops, changes, head: prevHash, problems };
}

/**
 * The hash of the op at `seq`, recomputed from the values stored in its row and its changes (not read from the stored `hash` column).
 * `found` is false when the log has no such op; `hash` is null when the stored values cannot be hashed.
 */
export function recomputeHashAt(db: DatabaseSync, seq: number): { found: boolean; hash: string | null; last: number | null } {
  const last = (db.prepare('SELECT max(seq) AS last FROM audit_op').get() as { last: number | null }).last;
  const stmt = db.prepare('SELECT * FROM audit_op WHERE seq = ?');
  stmt.setReadBigInts(true);
  const raw = stmt.get(seq) as Raw | undefined;
  if (raw === undefined) return { found: false, hash: null, last };
  const { row, unsafe } = narrow(raw);
  const changesStmt = db.prepare('SELECT id, tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id');
  changesStmt.setReadBigInts(true);
  const changeRows = (changesStmt.all((row as unknown as OpRow).id) as Raw[]).map(narrow);
  if (unsafe.length > 0 || changeRows.some((c) => c.unsafe.length > 0)) return { found: true, hash: null, last };
  try {
    return { found: true, hash: chainHash((row as unknown as OpRow).prev_hash, row as unknown as OpRow, changeRows.map((c) => c.row) as unknown as ChangeRow[]), last };
  } catch {
    return { found: true, hash: null, last };
  }
}
