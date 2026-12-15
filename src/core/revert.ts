import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { redactionsOf } from './audit.ts';
import { line } from './hint.ts';
import { canonicalJson } from './json.ts';
import { deleteRow, insertImage, updateImage } from './replay.ts';
import { q } from './triggers.ts';

interface ChangeRow { tbl: string; row_id: string; kind: string; before: string | null; after: string | null }
type Image = Record<string, SQLInputValue>;

/**
 * Applies the inverse of one logged operation, in reverse order, if every row it touched still equals the op's after image.
 * The caller holds an active op, so the inverse changes are captured like any other write.
 */
export function revertOp(db: DatabaseSync, opId: string, opts: { schemaVersion: number; revertible(command: string): boolean }): { reverted: number; rows: { tbl: string; row_id: string }[] } {
  const op = db.prepare('SELECT command, ok, schema_version FROM audit_op WHERE id = ?').get(opId) as { command: string; ok: number; schema_version: number } | undefined;
  if (op === undefined) throw new AcrmError('not_found', `no operation ${opId}`, 'list operations with `acrm audit log`');
  const changes = db.prepare('SELECT tbl, row_id, kind, "before" AS before, "after" AS after FROM audit_change WHERE op_id = ? ORDER BY id').all(opId) as unknown as ChangeRow[];
  if (op.ok !== 1 && changes.length > 0) {
    // A failed final stage of a staged command (a send the provider refused) still recorded what happened.
    throw new AcrmError('not_revertible', `operation ${opId} recorded the outcome of a failed "${op.command}", and that record cannot be undone`,
      'what happened outside stays as it happened; if the record is wrong, correct it with the command that owns it');
  }
  if (op.ok !== 1) throw new AcrmError('not_revertible', `operation ${opId} failed, so it changed nothing`, 'only successful operations can be reverted');
  const erasedBy = redactionsOf(db).byOp.get(opId);
  if (erasedBy !== undefined) {
    throw new AcrmError('not_revertible', `operation ${opId} touched a person who was erased (${[...erasedBy].join(', ')}), so its log entry no longer holds what it changed`, 'make the change you want with the ordinary commands');
  }
  if (changes.length === 0) throw new AcrmError('not_revertible', `operation ${opId} changed no rows`, 'there is nothing to revert');
  const suppressed = changes.find((c) => c.tbl === 'suppressions' && c.kind === 'insert');
  if (suppressed) {
    throw new AcrmError('not_revertible', `operation ${opId} put ${suppressed.row_id} on the never-email list, so it cannot be reverted`,
      `this operation put ${suppressed.row_id} on the never-email list; lifting it takes \`${line('suppression remove', suppressed.row_id)}\` with the person's approval`);
  }
  if (!opts.revertible(op.command)) throw new AcrmError('not_revertible', `${op.command} cannot be reverted`, 'operations with outside effects, such as email sends, stay as they happened');
  if (op.schema_version !== opts.schemaVersion) {
    throw new AcrmError('schema_changed', `operation ${opId} ran under schema version ${op.schema_version}, the database is at ${opts.schemaVersion}`, 'an operation made under an older schema cannot be reverted; make the opposite change by hand');
  }

  // The row's state after the op is the after image of its last change.
  const finalAfter = new Map<string, { tbl: string; row_id: string; after: string | null }>();
  for (const c of changes) finalAfter.set(`${c.tbl}\u0000${c.row_id}`, { tbl: c.tbl, row_id: c.row_id, after: c.after });
  const rows = [...finalAfter.values()].map(({ tbl, row_id }) => ({ tbl, row_id }));
  const conflicts = [...finalAfter.values()].filter((f) => {
    const current = db.prepare(`SELECT * FROM ${q(f.tbl)} WHERE id = ?`).get(f.row_id);
    const expected = f.after === null ? null : (JSON.parse(f.after) as unknown);
    return (current === undefined ? null : canonicalJson({ ...current })) !== (expected === null ? null : canonicalJson(expected));
  }).map(({ tbl, row_id }) => ({ tbl, row_id }));
  if (conflicts.length > 0) {
    throw new AcrmError('conflict', `${conflicts.length} row(s) changed after operation ${opId}`, 'revert the later operations that touched these rows first', { rows: conflicts });
  }

  // The caller holds the op's transaction, and a refusal thrown here rolls it back with whatever was half applied.
  let current: ChangeRow | undefined;
  try {
    for (const c of [...changes].reverse()) {
      current = c;
      if (c.kind === 'insert') deleteRow(db, c.tbl, c.row_id);
      else if (c.kind === 'update') updateImage(db, c.tbl, c.row_id, JSON.parse(c.before!) as Image);
      else insertImage(db, c.tbl, JSON.parse(c.before!) as Image);
    }
  } catch (e) {
    if (current !== undefined && e instanceof Error && /constraint/i.test(e.message)) {
      const unique = /UNIQUE constraint failed: (.+)$/.exec(e.message);
      if (unique && current.before !== null) {
        // The row being put back holds a value that a later row has taken: name the value, so the agent can find that row.
        const image = JSON.parse(current.before) as Image;
        const taken = Object.fromEntries(unique[1]!.split(', ').map((qualified) => qualified.slice(qualified.indexOf('.') + 1)).map((col) => [col, image[col] ?? null]));
        const shown = Object.entries(taken).map(([col, value]) => `${col} ${JSON.stringify(value)}`).join(' and ');
        throw new AcrmError('conflict', `cannot revert ${opId}: ${current.tbl} ${current.row_id} would need ${shown}, which another ${current.tbl} row now has`,
          `another row in ${current.tbl} took ${shown} after this operation; change that value on the other row (or remove the row), then revert again`, { rows: [{ tbl: current.tbl, row_id: current.row_id }], taken });
      }
      throw new AcrmError('conflict', `cannot revert ${opId}: ${current.tbl} ${current.row_id} is blocked by a later row (${e.message})`,
        'remove or re-point the records that reference this row, or revert the later operation that added them first', { rows: [{ tbl: current.tbl, row_id: current.row_id }] });
    }
    throw e;
  }
  return { reverted: changes.length, rows };
}
