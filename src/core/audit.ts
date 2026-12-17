import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from './json.ts';
import { stmt } from './stmt.ts';
import { isWellFormed, wellFormed } from './validate.ts';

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
const text = <T extends string | null>(value: T): T => (value === null || isWellFormed(value) ? value : wellFormed(value) as T);
const storeJson = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const s = canonicalJson(value);
  return isWellFormed(s) ? s : wellFormed(s);
};

function canonVal(v: unknown, field: string): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError(`canonicalJson: non-finite number at ${field}`);
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return canonicalJson(v);
}

/**
 * The hash commits to the stored values exactly, not to a reading of them: every column as stored (JSON columns as their text,
 * `ok` as its number) and the op's changes in id order, each with its id. Re-serialising JSON, turning NULL into '' or 0 into -1
 * all change the hash.
 */
export function chainHash(prevHash: string | null, op: OpRow, changes: ChangeRow[]): string {
  const h = createHash('sha256');
  h.update((prevHash ?? '') + '\n{"agent_id":' + canonVal(op.agent_id, '$.agent_id')
    + ',"agent_name":' + canonVal(op.agent_name, '$.agent_name')
    + ',"args":' + canonVal(op.args, '$.args')
    + ',"attest_human":' + canonVal(op.attest_human, '$.attest_human')
    + ',"change_count":' + canonVal(op.change_count, '$.change_count')
    + ',"changes":[');
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i]!;
    h.update((i > 0 ? ',{"after":' : '{"after":') + canonVal(c.after, '$.changes.after')
      + ',"before":' + canonVal(c.before, '$.changes.before')
      + ',"id":' + canonVal(c.id, '$.changes.id')
      + ',"kind":' + canonVal(c.kind, '$.changes.kind')
      + ',"row_id":' + canonVal(c.row_id, '$.changes.row_id')
      + ',"tbl":' + canonVal(c.tbl, '$.changes.tbl') + '}');
  }
  h.update('],"command":' + canonVal(op.command, '$.command')
    + ',"error_code":' + canonVal(op.error_code, '$.error_code')
    + ',"evidence":' + canonVal(op.evidence, '$.evidence')
    + ',"id":' + canonVal(op.id, '$.id')
    + ',"interface":' + canonVal(op.interface, '$.interface')
    + ',"ok":' + canonVal(op.ok, '$.ok')
    + ',"parent_op":' + canonVal(op.parent_op, '$.parent_op')
    + ',"reason":' + canonVal(op.reason, '$.reason')
    + ',"result_summary":' + canonVal(op.result_summary, '$.result_summary')
    + ',"schema_version":' + canonVal(op.schema_version, '$.schema_version')
    + ',"seq":' + canonVal(op.seq, '$.seq')
    + ',"session":' + canonVal(op.session, '$.session')
    + ',"ts":' + canonVal(op.ts, '$.ts') + '}');
  return h.digest('hex');
}

const changesOf = (db: DatabaseSync, opId: string): ChangeRow[] => {
  const rows = stmt(db, 'SELECT id, tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id').all(opId) as unknown as ChangeRow[];
  const out = new Array<ChangeRow>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const c = rows[i]!;
    out[i] = { id: c.id, tbl: text(c.tbl), row_id: text(c.row_id), kind: text(c.kind), before: text(c.before), after: text(c.after) };
  }
  return out;
};

/**
 * Writes the audit_op row for the changes captured under op.id. The caller holds BEGIN IMMEDIATE. Every text value is made
 * well-formed before it is hashed, so the hash is over exactly what SQLite stores, whatever text reaches this point.
 * (The changes are read back from SQLite, which wrote them, so they are already as stored.)
 */
export function appendOp(db: DatabaseSync, op: OpInput): { seq: number; hash: string; changeCount: number } {
  const last = stmt(db, 'SELECT seq, hash FROM audit_op ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string } | undefined;
  const changes = changesOf(db, op.id);
  const row: OpRow = {
    seq: (last?.seq ?? 0) + 1, id: text(op.id), ts: text(op.ts), agent_id: text(op.agentId), agent_name: text(op.agentName), session: text(op.session),
    interface: op.interface, command: text(op.command), args: storeJson(op.args), reason: text(op.reason), attest_human: text(op.attestHuman),
    ok: op.ok ? 1 : 0, error_code: text(op.errorCode), result_summary: storeJson(op.resultSummary), parent_op: text(op.parentOp),
    evidence: storeJson(op.evidence), schema_version: op.schemaVersion, change_count: changes.length,
    prev_hash: last?.hash ?? null, hash: '',
  };
  row.hash = chainHash(row.prev_hash, row, changes);
  stmt(db, `INSERT INTO audit_op(seq, id, ts, agent_id, agent_name, session, interface, command, args, reason, attest_human, ok, error_code,
      result_summary, parent_op, evidence, schema_version, change_count, prev_hash, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.seq, row.id, row.ts, row.agent_id, row.agent_name, row.session, row.interface, row.command, row.args, row.reason,
    row.attest_human, row.ok, row.error_code, row.result_summary, row.parent_op, row.evidence, row.schema_version,
    row.change_count, row.prev_hash, row.hash);
  return { seq: row.seq, hash: row.hash, changeCount: changes.length };
}

export interface VerifyReport {
  /** redacted_ops: entries an erasure (`person erase`) blanked; each is checked against the hash its latest erasure recorded for it (its seal), and its stored hash still links the chain. */
  ok: boolean; ops: number; changes: number; head: string | null; redacted_ops: number;
  problems: { seq: number | null; kind: 'hash_mismatch' | 'prev_mismatch' | 'seq_gap' | 'orphan_change' | 'change_count_mismatch'; detail: string }[];
}

type Raw = Record<string, unknown>;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** A row read with big integers: safe integers become numbers (so hashes stay as they were), the rest are reported by column name. */
function narrow(row: Raw): { row: Raw; unsafe: string[] } {
  const out: Raw = {};
  const unsafe: string[] = [];
  for (const k in row) {
    const v = row[k];
    if (typeof v === 'bigint') {
      if (v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT) out[k] = Number(v);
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
  const erasures = redactionsOf(db);
  let redactedOps = 0;

  // Load all audit_change rows in one ordered pass instead of N+1 queries per op.
  const allChangesStmt = db.prepare('SELECT op_id, id, tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change ORDER BY id');
  allChangesStmt.setReadBigInts(true);
  const changesByOp = new Map<unknown, { rows: ChangeRow[]; unsafe: string[]; rawIds: unknown[] }>();
  const allChanges = allChangesStmt.all() as unknown as Raw[];
  let totalChanges = allChanges.length;
  for (let i = 0; i < allChanges.length; i++) {
    const raw = allChanges[i]!;
    const rawOpId = raw.op_id;
    const rawId = raw.id;
    const unsafe: string[] = [];
    const narrowVal = (k: string, v: unknown): unknown => {
      if (typeof v === 'bigint') {
        if (v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT) return Number(v);
        unsafe.push(`${k} = ${v}`);
      }
      return v;
    };
    const change: ChangeRow = {
      id: narrowVal('id', rawId) as number,
      tbl: narrowVal('tbl', raw.tbl) as string,
      row_id: narrowVal('row_id', raw.row_id) as string,
      kind: narrowVal('kind', raw.kind) as string,
      before: narrowVal('before', raw.before) as string | null,
      after: narrowVal('after', raw.after) as string | null,
    };
    let bucket = changesByOp.get(rawOpId);
    if (bucket === undefined) {
      bucket = { rows: [], unsafe: [], rawIds: [] };
      changesByOp.set(rawOpId, bucket);
    }
    bucket.rows.push(change);
    bucket.rawIds.push(rawId);
    if (unsafe.length > 0) bucket.unsafe.push(`change ${unsafe.join(', ')}`);
  }

  const seenOpIds = new Set<unknown>();
  const opsStmt = db.prepare('SELECT * FROM audit_op ORDER BY seq');
  opsStmt.setReadBigInts(true);
  const allOps = opsStmt.all() as unknown as Raw[];
  for (let i = 0; i < allOps.length; i++) {
    const raw = allOps[i]!;
    ops++;
    const { row, unsafe } = narrow(raw);
    const op = row as unknown as OpRow;
    seenOpIds.add(raw.id);
    const label = `audit_op seq=${String(raw.seq)}`;
    const seqIsSafe = typeof op.seq === 'number';
    const bucket = changesByOp.get(raw.id);
    const changes = bucket ? bucket.rows : [];
    if (bucket && bucket.unsafe.length > 0) unsafe.push(...bucket.unsafe);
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
    const erasedBy = erasures.byOp.get(op.id);
    if (erasedBy !== undefined) {
      // Blanked by an erasure: the stored hash still links the chain, each erasure must be a later, successful person erase, and the
      // entry as it stands must hash to the seal the latest of them recorded in its own (hashed) entry.
      redactedOps++;
      let latest: { seq: number; seal: string | undefined } | null = null;
      for (const by of erasedBy) {
        const e = erasures.erasers.get(by);
        if (e === undefined || e.command !== 'person erase' || e.ok !== 1 || !(typeof op.seq === 'number' && e.seq > op.seq)) {
          problems.push({ seq: at, kind: 'hash_mismatch', detail: `${label}: marked as erased by ${by}, which is not a later successful person erase` });
        } else if (latest === null || e.seq > latest.seq) latest = { seq: e.seq, seal: erasures.seals.get(by)?.[op.id] };
      }
      if (latest !== null && unsafe.length === 0) {
        let recomputed: string | null = null;
        try { recomputed = chainHash(op.prev_hash, op, changes); } catch { /* reported below */ }
        if (latest.seal === undefined || recomputed !== latest.seal) {
          problems.push({ seq: at, kind: 'hash_mismatch', detail: `${label}: blanked entry hashes to ${String(recomputed)}, not to the seal its erasure recorded (${String(latest.seal)})` });
        }
      }
    } else if (unsafe.length === 0) {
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

  // Any change whose op_id never appeared in audit_op is an orphan (reported in id order).
  const orphans: { id: unknown; op_id: unknown }[] = [];
  for (const [opId, bucket] of changesByOp) {
    if (seenOpIds.has(opId)) continue;
    for (let i = 0; i < bucket.rawIds.length; i++) orphans.push({ id: bucket.rawIds[i], op_id: opId });
  }
  if (orphans.length > 1) {
    orphans.sort((a, b) => (typeof a.id === 'bigint' && typeof b.id === 'bigint' ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : String(a.id) < String(b.id) ? -1 : 1));
  }
  for (const o of orphans) problems.push({ seq: null, kind: 'orphan_change', detail: `audit_change ${String(o.id)} belongs to unknown op ${String(o.op_id)}` });

  // Each erasure recorded, in its own hashed entry, how many log fields it blanked; the list must hold exactly that many.
  for (const [by, listed] of erasures.countBy) {
    const recorded = erasures.records.get(by) ?? null;
    if (recorded === null || recorded.redacted_changes + recorded.redacted_fields !== listed) {
      problems.push({ seq: erasures.erasers.get(by)?.seq ?? null, kind: 'hash_mismatch', detail: `the erasure ${by} lists ${listed} blanked fields, and its own entry records ${recorded === null ? 'none' : recorded.redacted_changes + recorded.redacted_fields}` });
    }
  }
  return { ok: problems.length === 0, ops, changes: totalChanges, head: prevHash, redacted_ops: redactedOps, problems };
}

interface Redactions {
  byOp: Map<string, Set<string>>; countBy: Map<string, number>; erasers: Map<string, { seq: number; command: string; ok: number }>;
  /** per erasure, what its own hashed entry recorded: the counts, and the seal of each entry it blanked */
  records: Map<string, { redacted_changes: number; redacted_fields: number }>; seals: Map<string, Record<string, string>>;
}

/** What erasures blanked: per op, the erasures that blanked it; per erasure, how many fields, its own op and what its entry recorded. Empty before migration 012. */
export function redactionsOf(db: DatabaseSync): Redactions {
  const byOp = new Map<string, Set<string>>();
  const countBy = new Map<string, number>();
  const erasers = new Map<string, { seq: number; command: string; ok: number }>();
  const records = new Map<string, { redacted_changes: number; redacted_fields: number }>();
  const seals = new Map<string, Record<string, string>>();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_redaction'").get() === undefined) return { byOp, countBy, erasers, records, seals };
  for (const r of db.prepare('SELECT op_id, by_op FROM audit_redaction').all() as { op_id: string; by_op: string }[]) {
    if (!byOp.has(r.op_id)) byOp.set(r.op_id, new Set());
    byOp.get(r.op_id)!.add(r.by_op);
    countBy.set(r.by_op, (countBy.get(r.by_op) ?? 0) + 1);
  }
  for (const by of countBy.keys()) {
    const e = db.prepare('SELECT seq, command, ok FROM audit_op WHERE id = ?').get(by) as { seq: number; command: string; ok: number } | undefined;
    if (e !== undefined) erasers.set(by, { ...e });
    const image = db.prepare("SELECT \"after\" AS after FROM audit_change WHERE op_id = ? AND tbl = 'erasures' AND kind = 'insert'").get(by) as { after: string | null } | undefined;
    try {
      const after = JSON.parse(image?.after ?? 'null') as { redacted_changes: number; redacted_fields: number; seals: unknown } | null;
      if (after === null) continue;
      records.set(by, { redacted_changes: after.redacted_changes, redacted_fields: after.redacted_fields });
      const parsed = typeof after.seals === 'string' ? JSON.parse(after.seals) as unknown : after.seals;
      if (typeof parsed === 'object' && parsed !== null) seals.set(by, parsed as Record<string, string>);
    } catch { /* an unreadable entry records nothing: its erasure's counts and seals then fail to match */ }
  }
  return { byOp, countBy, erasers, records, seals };
}

/**
 * The hash an anchor taken at `seq` holds: the recomputed hash, or, for an entry an erasure has blanked since, its stored hash, which
 * `audit verify` ties to the chain through the seal the erasure recorded and the next entry's link. Trust it only when the chain verifies.
 */
export function anchorHashAt(db: DatabaseSync, seq: number): { found: boolean; hash: string | null; last: number | null } {
  const at = recomputeHashAt(db, seq);
  if (!at.found || db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_redaction'").get() === undefined) return at;
  const blanked = db.prepare('SELECT o.hash AS hash FROM audit_op o WHERE o.seq = ? AND EXISTS (SELECT 1 FROM audit_redaction r WHERE r.op_id = o.id)').get(seq) as { hash: string } | undefined;
  return blanked === undefined ? at : { ...at, hash: blanked.hash };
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
