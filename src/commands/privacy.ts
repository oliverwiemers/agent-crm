// Privacy requests: `person export` gives everything the CRM holds about one person; `person erase` deletes the person and what is theirs,
// and blanks their data in the log so that `audit verify` still holds (see audit.ts and the log guards in triggers.ts).
import { closeSync, openSync, rmSync, writeSync } from 'node:fs';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import { fileStamp, newFileTarget } from '../core/outpath.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { cutText } from '../core/validate.ts';
import { STALE_SENDING_MS } from '../email/status.ts';
import { recomputeHashAt } from '../core/audit.ts';
import { insertRow, present, requireRow, tableForId } from './entities.ts';
import { presentPerson } from './people.ts';

type Row = Record<string, unknown>;

const ERASED = '[erased]';
const codeOf = (e: unknown): string => (e as { code?: string }).code ?? 'unknown error';
const rows = (db: DatabaseSync, sql: string, ...params: SQLInputValue[]): Row[] => (db.prepare(sql).all(...params) as Row[]).map((r) => ({ ...r }));
const ids = (db: DatabaseSync, sql: string, ...params: SQLInputValue[]): string[] => rows(db, sql, ...params).map((r) => String(r.id));

/** Everything that is the person's: the rows an erasure deletes, by table. Emails are theirs when linked to them or sent to or from their address. */
function theirs(db: DatabaseSync, person: Row): Record<string, string[]> {
  const id = String(person.id);
  const address = typeof person.email === 'string' ? person.email : null;
  const emails = ids(db, `SELECT id FROM emails WHERE person_id = ?${address === null ? '' : " OR from_addr = ? OR EXISTS (SELECT 1 FROM json_each(to_addrs) WHERE value = ?) OR EXISTS (SELECT 1 FROM json_each(cc_addrs) WHERE value = ?)"} ORDER BY id`,
    ...(address === null ? [id] : [id, address, address, address]));
  return {
    stakeholders: ids(db, 'SELECT id FROM stakeholders WHERE person_id = ? ORDER BY id', id),
    relations: ids(db, 'SELECT id FROM relations WHERE person_id = ? OR other_person_id = ? ORDER BY id', id, id),
    activities: ids(db, 'SELECT id FROM activities WHERE person_id = ? ORDER BY id', id),
    tasks: ids(db, 'SELECT id FROM tasks WHERE person_id = ? ORDER BY id', id),
    emails,
    people: [id],
  };
}

/** The columns of each erased table that hold what the person said or is, and what each becomes in the log: the rest (ids, links, times, flags) stays. */
const PERSONAL: Record<string, Record<string, string | null>> = {
  people: { name: ERASED, email: null, phone: null, title: null, custom: '{}', tags: '[]' },
  activities: { body: ERASED },
  tasks: { title: ERASED, body: null },
  emails: { to_addrs: '[]', cc_addrs: '[]', bcc_addrs: '[]', subject: ERASED, body_text: ERASED, body_html: null, from_addr: null, error: null, message_id_header: null, in_reply_to: null },
  stakeholders: { note: null },
  relations: { note: null },
};

function blankImage(table: string, image: string | null): string | null {
  if (image === null) return null;
  const parsed = JSON.parse(image) as Row;
  for (const [column, value] of Object.entries(PERSONAL[table] ?? {})) if (Object.hasOwn(parsed, column)) parsed[column] = value;
  return JSON.stringify(parsed);
}

/** The person's own words for themselves: name, email, phone and any other address or number kept for them, longest first. */
function personalStrings(person: Row): string[] {
  const out = new Set<string>();
  for (const v of [person.name, person.email, person.phone]) if (typeof v === 'string' && v.trim().length >= 3) out.add(v.trim());
  const custom = JSON.parse(String(person.custom ?? '{}')) as Row;
  for (const key of ['other_emails', 'other_phones']) for (const v of Array.isArray(custom[key]) ? custom[key] as unknown[] : []) if (typeof v === 'string' && v.trim().length >= 3) out.add(v.trim());
  return [...out].sort((a, b) => b.length - a.length);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Replaces every whole-word occurrence of the person's strings, ignoring case, in a text; the text itself when there is none. */
function scrubText(text: string, words: RegExp | null): string {
  return words === null ? text : text.replace(words, ERASED);
}
/** The same inside a JSON text: every string value (and key) has the person's strings replaced; null when nothing changed. */
function scrubJson(text: string | null, words: RegExp | null): string | null {
  if (text === null || words === null) return null;
  words.lastIndex = 0;
  if (!words.test(text)) return null;
  const walk = (v: unknown): unknown => typeof v === 'string' ? scrubText(v, words)
    : Array.isArray(v) ? v.map(walk) : typeof v === 'object' && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k, words), walk(x)])) : v;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return scrubText(text, words); }
  const out = JSON.stringify(walk(parsed));
  return out === text ? null : out;
}

/** Every string in a value blanked, but record ids (`per_...`, `com_...`) and the command names of batch entries: what an entry about the person said, whatever it was. */
function blankStrings(v: unknown, key = ''): unknown {
  if (typeof v === 'string') return key === 'command' || (/^[a-z]+_[0-9a-z]+$/.test(v) && tableForId(v) !== undefined) ? v : ERASED;
  if (Array.isArray(v)) return v.map((x) => blankStrings(x));
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, blankStrings(x, k)]));
  return v;
}

function exportPerson(db: DatabaseSync, person: Row): Row {
  const id = String(person.id);
  const mine = theirs(db, person);
  const all = (table: string, list: string[]): Row[] => list.map((rowId) => present(requireRow(db, table, rowId)));
  const history = rows(db, `SELECT c.id AS change, o.id AS op, o.ts, o.agent_name, o.command, c.tbl, c.row_id, c.kind, c."before" AS before, c."after" AS after
      FROM audit_change c JOIN audit_op o ON o.id = c.op_id WHERE (c.tbl, c.row_id) IN (SELECT 'people', ? UNION ALL SELECT 'emails', value FROM json_each(?) UNION ALL SELECT 'activities', value FROM json_each(?) UNION ALL SELECT 'tasks', value FROM json_each(?))
      ORDER BY o.seq, c.id`, id, JSON.stringify(mine.emails), JSON.stringify(mine.activities), JSON.stringify(mine.tasks))
    .map((r) => ({ ...r, before: r.before === null ? null : JSON.parse(String(r.before)), after: r.after === null ? null : JSON.parse(String(r.after)) }));
  const address = typeof person.email === 'string' ? person.email : null;
  return {
    person: presentPerson(db, present(person)),
    company: typeof person.company_id === 'string' ? present(requireRow(db, 'companies', person.company_id)) : null,
    deals: rows(db, 'SELECT * FROM deals WHERE person_id = ? ORDER BY created_at, id', id).map(present),
    stakeholder_of: all('stakeholders', mine.stakeholders!), relations: all('relations', mine.relations!),
    activities: all('activities', mine.activities!), tasks: all('tasks', mine.tasks!), emails: all('emails', mine.emails!),
    on_never_email_list: address !== null && db.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(address) !== undefined,
    history,
  };
}

const exportCommand: CommandDef = {
  name: 'person export', kind: 'read', role: 'reader', positional: ['id'],
  summary: 'Write everything the CRM holds about one person to a JSON file (file mode 0600), for a request to see their data: the person, their company, deals, deals they are a stakeholder of, relations, activities, tasks, emails (with bodies), whether they are on the never-email list, and the log\'s history of their records. Returns the path and the counts',
  args: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 100, description: 'the person (per_...)' },
      out: { type: 'string', minLength: 1, maxLength: 4096, description: 'an absolute path for the new file, in a directory that exists, outside the acrm program directory and not directly in the home directory; default <home>/exports/person-<time>.json' },
    },
  },
  examples: ['acrm person export per_<id> --as me'],
  handler(ctx, args) {
    const person = requireRow(ctx.db, 'people', args.id);
    const data = { exported_at: ctx.now, ...exportPerson(ctx.db, person) };
    const path = newFileTarget(ctx.rt, args.out, { dir: ctx.rt.paths.exportsDir, name: `person-${fileStamp(ctx.now)}.json` });
    let fd: number;
    try { fd = openSync(path, 'wx', 0o600); } catch (e) {
      if (codeOf(e) === 'EEXIST') throw new AcrmError('conflict', `${path} already exists`, 'choose a path that does not exist yet, or leave out --out');
      throw new AcrmError('validation', `${path} cannot be created (${codeOf(e)})`, 'give an absolute path in a directory that exists and that you can write to');
    }
    try { writeSync(fd, `${JSON.stringify(data, null, 2)}\n`); closeSync(fd); } catch (e) {
      try { closeSync(fd); } catch { /* already closed */ }
      rmSync(path, { force: true });
      throw new AcrmError('internal', `could not write ${cutText(path, 200)}: ${codeOf(e)}`, 'check the free space and the permissions of that directory');
    }
    const counts = Object.fromEntries(Object.entries(data).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as unknown as unknown[]).length]));
    return { path, id: args.id, counts };
  },
};

function erase(ctx: HandlerCtx, person: Row): Row {
  const db = ctx.db;
  const id = String(person.id);
  const mine = theirs(db, person);
  const cutoff = new Date(Date.parse(ctx.now) - STALE_SENDING_MS).toISOString();
  const sending = rows(db, `SELECT id FROM emails WHERE id IN (SELECT value FROM json_each(?)) AND status = 'sending' AND claimed_at >= ?`, JSON.stringify(mine.emails), cutoff);
  if (sending.length > 0) throw new AcrmError('conflict', `email ${String(sending[0]!.id)} to this person is being sent right now`, 'wait two minutes, then erase');

  // 1. Delete their rows (links from other records are cleared first), so this op's own entry records the deletes.
  const erased = new Set(Object.entries(mine).flatMap(([table, list]) => list.map((rowId) => `${table}\u0000${rowId}`)));
  const now = ctx.now;
  const unlinkedDeals = ids(db, 'SELECT id FROM deals WHERE person_id = ? ORDER BY id', id);
  db.prepare('UPDATE deals SET person_id = NULL, updated_at = ? WHERE person_id = ?').run(now, id);
  db.prepare('UPDATE activities SET email_id = NULL, updated_at = ? WHERE email_id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))').run(now, JSON.stringify(mine.emails), JSON.stringify(mine.activities));
  db.prepare('UPDATE tasks SET next_task_id = NULL, updated_at = ? WHERE next_task_id IN (SELECT value FROM json_each(?))').run(now, JSON.stringify(mine.tasks));
  for (const table of ['stakeholders', 'relations', 'activities', 'tasks', 'emails', 'people']) {
    for (const rowId of mine[table]!) db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(rowId);
  }

  // 2. Blank their data in the log: the images of every row that was theirs, and the person's strings wherever an entry's arguments, result,
  // reason or attested words hold them. Each blanked field of a sealed entry is listed first, which is what lets the guard allow it.
  const list = db.prepare('INSERT INTO audit_redaction(by_op, op_id, change_id, field, ts) VALUES (?, ?, ?, ?, ?)');
  let redactedChanges = 0;
  let redactedFields = 0;
  const touchedOps = new Set<string>();
  /** Sealed entries that wrote one of their rows: their arguments are about the person (a custom value, a tag, a note), so all of their words are blanked. */
  const theirOps = new Set<string>();
  const changeRows = rows(db, `SELECT id, op_id, tbl, row_id, "before" AS before, "after" AS after, EXISTS (SELECT 1 FROM audit_op o WHERE o.id = op_id) AS sealed
    FROM audit_change WHERE tbl IN ('people', 'activities', 'tasks', 'emails', 'stakeholders', 'relations') AND row_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
  JSON.stringify([...new Set(Object.values(mine).flat())]));
  // What they said or are, in every version the log holds: their name, email and phone, and each text of their records (a note's body, a task's
  // title, an email's subject and body). Those are blanked wherever an entry's arguments, result, reason or attested words hold them.
  const texts = new Set(personalStrings(person));
  for (const c of changeRows) {
    if (!erased.has(`${String(c.tbl)}\u0000${String(c.row_id)}`)) continue;
    for (const image of [c.before, c.after]) {
      if (typeof image !== 'string') continue;
      const parsed = JSON.parse(image) as Row;
      for (const column of Object.keys(PERSONAL[String(c.tbl)] ?? {})) {
        const v = parsed[column];
        if (typeof v !== 'string' || ['[]', '{}'].includes(v)) continue;
        if (column.endsWith('_addrs')) for (const a of JSON.parse(v) as string[]) texts.add(a);
        else if (column !== 'custom' && column !== 'tags' && v.trim().length >= 3) texts.add(v.trim());
      }
    }
  }
  const strings = [...texts].sort((a, b) => b.length - a.length);
  const words = strings.length === 0 ? null : new RegExp(`(?<![\\p{L}\\p{N}])(?:${strings.map(escapeRe).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  for (const c of changeRows) {
    if (!erased.has(`${String(c.tbl)}\u0000${String(c.row_id)}`)) continue;
    if (c.sealed === 1) theirOps.add(String(c.op_id));
    const before = blankImage(String(c.tbl), c.before as string | null);
    const after = blankImage(String(c.tbl), c.after as string | null);
    const fields = (['before', 'after'] as const).filter((f) => (f === 'before' ? before : after) !== c[f]);
    if (fields.length === 0) continue;
    if (c.sealed === 1) {
      for (const f of fields) list.run(ctx.opId, String(c.op_id), Number(c.id), f, now);
      redactedChanges += fields.length;
      touchedOps.add(String(c.op_id));
    }
    db.prepare('UPDATE audit_change SET "before" = ?, "after" = ? WHERE id = ?').run(before, after, Number(c.id));
  }
  const erasedIds = [...new Set(Object.values(mine).flat())];
  const mentions = (text: string): boolean => erasedIds.some((i) => text.includes(i)) || (words !== null && ((words.lastIndex = 0), words.test(text)));
  /** A batch blanks only its entries that name the person or their records; any other entry blanks all of its arguments. */
  const blankArgs = (command: string, text: string): string => {
    const parsed = JSON.parse(text) as Row;
    if (command === 'batch' && Array.isArray(parsed.commands)) {
      return JSON.stringify({ ...parsed, commands: (parsed.commands as unknown[]).map((e) => (mentions(JSON.stringify(e)) ? blankStrings(e) : e)) });
    }
    return JSON.stringify(blankStrings(parsed));
  };
  if (words !== null || theirOps.size > 0) {
    for (const op of db.prepare('SELECT id, command, args, result_summary, reason, attest_human FROM audit_op ORDER BY seq').all() as Row[]) {
      const patch: Row = {};
      const args = typeof op.args === 'string' && theirOps.has(String(op.id)) ? blankArgs(String(op.command), op.args) : op.args as string | null;
      const scrubbedArgs = scrubJson(args, words) ?? args;
      if (scrubbedArgs !== op.args) patch.args = scrubbedArgs;
      const summary = scrubJson(op.result_summary as string | null, words);
      if (summary !== null) patch.result_summary = summary;
      for (const f of ['reason', 'attest_human'] as const) { if (typeof op[f] === 'string') { const v = scrubText(op[f], words); if (v !== op[f]) patch[f] = v; } }
      const fields = Object.keys(patch);
      if (fields.length === 0) continue;
      for (const f of fields) list.run(ctx.opId, String(op.id), null, f, now);
      redactedFields += fields.length;
      db.prepare(`UPDATE audit_op SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`).run(...fields.map((f) => patch[f] as string), String(op.id));
    }
  }

  // 3. What is kept outside the log: reads that named them, and stored answers of repeated calls.
  const accessParams = [id, ...strings].map((s) => `%${s.replace(/[\\%_]/g, '')}%`);
  const accessWhere = accessParams.map(() => '(args LIKE ? OR result_summary LIKE ?)').join(' OR ');
  const accessRemoved = Number(db.prepare(`DELETE FROM access_log WHERE ${accessWhere}`).run(...accessParams.flatMap((p) => [p, p])).changes);
  // A stored answer is blanked, not dropped: the key stays claimed, so a late retry of the same call replays the blanked answer instead of running again.
  const idemParams = [...erasedIds, ...strings].map((s) => `%${s.replace(/[\\%_]/g, '')}%`);
  let idempotencyBlanked = 0;
  for (const r of rows(db, `SELECT key, envelope FROM idempotency WHERE envelope IS NOT NULL AND (${idemParams.map(() => 'envelope LIKE ?').join(' OR ')})`, ...idemParams)) {
    const stored = String(r.envelope);
    const envelope = JSON.parse(stored) as Row;
    const about = (envelope.data as Row | undefined)?.id;
    const blanked = typeof about === 'string' && erasedIds.includes(about) ? JSON.stringify({ ...envelope, data: blankStrings(envelope.data) }) : stored;
    const next = scrubJson(blanked, words) ?? blanked;
    if (next === stored) continue;
    db.prepare('UPDATE idempotency SET envelope = ? WHERE key = ?').run(next, String(r.key));
    idempotencyBlanked++;
  }

  // 4. Seal each blanked entry: its hash as it now stands, kept in this erasure's own (hashed) entry, so `audit verify` checks every field the erasure did not blank.
  const blankedOps = new Set([...touchedOps, ...rows(db, 'SELECT DISTINCT op_id FROM audit_redaction WHERE by_op = ?', ctx.opId).map((r) => String(r.op_id))]);
  const seals: Record<string, string> = {};
  for (const r of rows(db, 'SELECT id, seq FROM audit_op WHERE id IN (SELECT value FROM json_each(?)) ORDER BY seq', JSON.stringify([...blankedOps]))) {
    const hash = recomputeHashAt(db, Number(r.seq)).hash;
    if (hash === null) throw new AcrmError('internal', `log entry ${String(r.id)} cannot be hashed after blanking`, 'run `acrm audit verify` and report the problem it shows');
    seals[String(r.id)] = hash;
  }

  const record = insertRow(ctx, 'erasures', { person_id: id, redacted_changes: redactedChanges, redacted_fields: redactedFields, seals: JSON.stringify(seals) });
  const address = typeof person.email === 'string' ? person.email : null;
  return {
    id: record.id, person_id: id,
    deleted: Object.fromEntries(Object.entries(mine).map(([table, list]) => [table, list.length])),
    unlinked_deals: unlinkedDeals,
    log: { entries_blanked: blankedOps.size, images_blanked: redactedChanges, fields_blanked: redactedFields },
    access_log_removed: accessRemoved, stored_answers_blanked: idempotencyBlanked,
    on_never_email_list: address !== null && db.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(address) !== undefined,
    note: 'Backups made before now still hold the person; delete or replace them if the request covers them. Text in other records that names the person (a company note, a deal title) is not changed: search for the name to find it. The address stays on the never-email list if it was there, so they are not emailed again.',
  };
}

const eraseCommand: CommandDef = {
  name: 'person erase', kind: 'write', role: 'admin', sensitive: true, requiresReason: true, revertible: false, positional: ['id'],
  summary: 'Erase a person for a deletion request, with the person\'s approval: deletes them and what is theirs (their activities, tasks, emails, stakeholder and relation links; deals stay, unlinked), and blanks their data in the log (the images of those rows, and their name, email and phone in other entries), so `audit verify` still holds and reports the blanked entries. Cannot be undone. The --reason and --attest-human words are kept: do not name the person in them. Run `person export` first if they asked for a copy',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 100, description: 'the person to erase (per_...)' } } },
  examples: ['acrm person erase per_<id> --reason "deletion request of 2026-03-01" --attest-human "<the person\'s words>" --as me'],
  handler: (ctx, args) => erase(ctx, requireRow(ctx.db, 'people', args.id)),
};

export const privacyCommands: CommandDef[] = [exportCommand, eraseCommand];
