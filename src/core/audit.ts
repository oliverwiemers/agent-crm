import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson, sha256Hex } from './json.ts';

export interface OpInput {
  id: string; ts: string; agentId: string | null; agentName: string | null; session: string | null;
  interface: 'cli' | 'mcp' | 'system'; command: string; args: unknown; reason: string | null; attestHuman: string | null;
  ok: boolean; errorCode: string | null; resultSummary: unknown; parentOp: string | null; evidence: unknown; schemaVersion: number;
}

interface ChangeRow { tbl: string; row_id: string; kind: string; before: string | null; after: string | null }
interface OpRow {
  seq: number; id: string; ts: string; agent_id: string | null; agent_name: string | null; session: string | null;
  interface: string; command: string; args: string | null; reason: string | null; attest_human: string | null;
  ok: number; error_code: string | null; result_summary: string | null; parent_op: string | null; evidence: string | null;
  schema_version: number; change_count: number; prev_hash: string | null; hash: string;
}

const parseJson = (text: string | null): unknown => (text === null ? null : JSON.parse(text));
const storeJson = (value: unknown): string | null => (value === null || value === undefined ? null : canonicalJson(value));

function chainHash(prevHash: string | null, op: OpRow, changes: ChangeRow[]): string {
  const body = canonicalJson({
    seq: op.seq, id: op.id, ts: op.ts, agent_id: op.agent_id, agent_name: op.agent_name, session: op.session,
    interface: op.interface, command: op.command, args: parseJson(op.args), reason: op.reason, attest_human: op.attest_human,
    ok: op.ok === 1, error_code: op.error_code, result_summary: parseJson(op.result_summary), parent_op: op.parent_op,
    evidence: parseJson(op.evidence), schema_version: op.schema_version,
    changes: changes.map((c) => ({ tbl: c.tbl, row_id: c.row_id, kind: c.kind, before: parseJson(c.before), after: parseJson(c.after) })),
  });
  return sha256Hex((prevHash ?? '') + '\n' + body);
}

const changesOf = (db: DatabaseSync, opId: string): ChangeRow[] =>
  db.prepare('SELECT tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id').all(opId) as unknown as ChangeRow[];

/** Writes the audit_op row for the changes captured under op.id. The caller holds BEGIN IMMEDIATE. */
export function appendOp(db: DatabaseSync, op: OpInput): { seq: number; hash: string; changeCount: number } {
  const last = db.prepare('SELECT seq, hash FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string } | undefined;
  const changes = changesOf(db, op.id);
  const row: OpRow = {
    seq: (last?.seq ?? 0) + 1, id: op.id, ts: op.ts, agent_id: op.agentId, agent_name: op.agentName, session: op.session,
    interface: op.interface, command: op.command, args: storeJson(op.args), reason: op.reason, attest_human: op.attestHuman,
    ok: op.ok ? 1 : 0, error_code: op.errorCode, result_summary: storeJson(op.resultSummary), parent_op: op.parentOp,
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

/** Recomputes the whole chain: gapless seq, prev links, hashes, change counts, and changes that belong to no op. */
export function verifyChain(db: DatabaseSync): VerifyReport {
  const problems: VerifyReport['problems'] = [];
  let expectedSeq = 1;
  let prevHash: string | null = null;
  let ops = 0;
  for (const op of db.prepare('SELECT * FROM audit_op ORDER BY seq').iterate() as Iterable<unknown> as Iterable<OpRow>) {
    ops++;
    if (op.seq !== expectedSeq) problems.push({ seq: op.seq, kind: 'seq_gap', detail: `expected seq ${expectedSeq}, found ${op.seq}` });
    expectedSeq = op.seq + 1;
    if (op.prev_hash !== prevHash) problems.push({ seq: op.seq, kind: 'prev_mismatch', detail: `prev_hash ${op.prev_hash} does not match the previous op's hash ${prevHash}` });
    // The hash covers ok only as `ok === 1`, so 0 and any other number would hash alike; ok is a flag and must be exactly 0 or 1.
    if (op.ok !== 0 && op.ok !== 1) problems.push({ seq: op.seq, kind: 'hash_mismatch', detail: `ok is ${String(op.ok)}, not 0 or 1` });
    const changes = changesOf(db, op.id);
    if (changes.length !== op.change_count) problems.push({ seq: op.seq, kind: 'change_count_mismatch', detail: `op records ${op.change_count} changes, found ${changes.length}` });
    let recomputed: string | null = null;
    try {
      recomputed = chainHash(op.prev_hash, op, changes);
    } catch (e) {
      problems.push({ seq: op.seq, kind: 'hash_mismatch', detail: `stored values are not valid JSON: ${(e as Error).message}` });
    }
    if (recomputed !== null && recomputed !== op.hash) problems.push({ seq: op.seq, kind: 'hash_mismatch', detail: `stored hash ${op.hash} differs from recomputed ${recomputed}` });
    prevHash = op.hash;
  }
  const orphans = db.prepare('SELECT c.id AS id, c.op_id AS op_id FROM audit_change c LEFT JOIN audit_op o ON o.id = c.op_id WHERE o.id IS NULL ORDER BY c.id').all() as { id: number; op_id: string }[];
  for (const o of orphans) problems.push({ seq: null, kind: 'orphan_change', detail: `audit_change ${o.id} belongs to unknown op ${o.op_id}` });
  const changes = (db.prepare('SELECT count(*) AS n FROM audit_change').get() as { n: number }).n;
  return { ok: problems.length === 0, ops, changes, head: prevHash, problems };
}
