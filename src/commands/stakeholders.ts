// People on a deal with their role (stakeholders), and links between people (relations). Both are plain link rows: a person or deal
// delete with --force removes the links that point at it, and a merge moves them to the record kept, dropping any it would duplicate.
import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { crudCommands } from './entities.ts';
import type { EntitySpec } from './entities.ts';

type Row = Record<string, unknown>;

export const STAKEHOLDER_ROLES = ['decision_maker', 'champion', 'buyer', 'signer', 'influencer', 'user', 'blocker', 'other'];
/** A relation reads "person_id <kind> other_person_id": Ada reports_to Bob. */
export const RELATION_KINDS = ['reports_to', 'introduced_by', 'works_with', 'knows', 'family', 'other'];
/** Kinds that read the same both ways: Ada works_with Bob is Bob works_with Ada. */
const SYMMETRIC = new Set(['works_with', 'knows', 'family']);

const name = (db: DatabaseSync, table: string, id: unknown): string | null =>
  (db.prepare(`SELECT ${table === 'deals' ? 'title' : 'name'} AS n FROM ${table} WHERE id = ?`).get(String(id)) as { n: string } | undefined)?.n ?? null;

export const stakeholderSpec: EntitySpec = {
  name: 'stakeholder', table: 'stakeholders', idPrefix: 'stk', searchField: 'note',
  addExample: '--deal-id deal_<id> --person-id per_<id> --role champion --note "pushes for it internally"',
  fields: [
    { name: 'role', type: 'string', enum: STAKEHOLDER_ROLES, filter: true, description: `the person's part in the deal: ${STAKEHOLDER_ROLES.join(', ')}; other by default, with a note saying what` },
    { name: 'note', type: 'string', maxLength: 2000, nullable: true, description: 'what to remember about their part, such as "signs above 50k"' },
    { name: 'deal_id', type: 'string', ref: 'deals', required: true, filter: true, maxLength: 100, description: 'the deal (deal_...)' },
    { name: 'person_id', type: 'string', ref: 'people', required: true, filter: true, maxLength: 100, description: 'the person on it (per_...)' },
  ],
  beforeWrite(ctx, existing, values) {
    const deal = values.deal_id ?? existing?.deal_id;
    const person = values.person_id ?? existing?.person_id;
    const hit = ctx.db.prepare('SELECT id FROM stakeholders WHERE deal_id = ? AND person_id = ? AND id IS NOT ?').get(String(deal), String(person), (existing?.id as string | undefined) ?? null) as { id: string } | undefined;
    if (hit) {
      throw new AcrmError('conflict', `the person ${String(person)} is already on the deal ${String(deal)} (${hit.id})`,
        `change their role with \`acrm stakeholder update ${hit.id} --role <role>\``, { id: hit.id });
    }
    return existing === undefined && values.role === undefined ? { ...values, role: 'other' } : values;
  },
  show(db, row) {
    return { ...row, person_name: name(db, 'people', row.person_id), deal_title: name(db, 'deals', row.deal_id) };
  },
};

export const relationSpec: EntitySpec = {
  name: 'relation', table: 'relations', idPrefix: 'rel', searchField: 'note',
  addExample: '--person-id per_<id> --kind reports_to --other-person-id per_<id>',
  fields: [
    { name: 'kind', type: 'string', enum: RELATION_KINDS, required: true, filter: true, description: 'how the person stands to the other: person reports_to other, person introduced_by other; works_with, knows and family read the same both ways' },
    { name: 'note', type: 'string', maxLength: 2000, nullable: true, description: 'what to remember about it, such as "met at the 2025 conference"' },
    { name: 'person_id', type: 'string', ref: 'people', required: true, filter: true, maxLength: 100, description: 'the person the relation is about (per_...)' },
    { name: 'other_person_id', type: 'string', ref: 'people', required: true, filter: true, maxLength: 100, description: 'the other person (per_...)' },
  ],
  extraFilters: {
    involving: {
      schema: { type: 'string', maxLength: 100, description: 'only relations with this person on either side (per_...)' },
      clause: (_ctx, id: string) => ({ sql: '(person_id = ? OR other_person_id = ?)', params: [id, id] }),
    },
  },
  beforeWrite(ctx, existing, values) {
    const kind = String(values.kind ?? existing?.kind);
    const person = String(values.person_id ?? existing?.person_id);
    const other = String(values.other_person_id ?? existing?.other_person_id);
    if (person === other) throw new AcrmError('validation', 'a person cannot be related to themselves', 'give two different people as person_id and other_person_id');
    const self = (existing?.id as string | undefined) ?? null;
    const hit = (SYMMETRIC.has(kind)
      ? ctx.db.prepare('SELECT id FROM relations WHERE kind = ? AND ((person_id = ? AND other_person_id = ?) OR (person_id = ? AND other_person_id = ?)) AND id IS NOT ?').get(kind, person, other, other, person, self)
      : ctx.db.prepare('SELECT id FROM relations WHERE kind = ? AND person_id = ? AND other_person_id = ? AND id IS NOT ?').get(kind, person, other, self)) as { id: string } | undefined;
    if (hit) throw new AcrmError('conflict', `this relation already exists (${hit.id})`, `see it with \`acrm relation get ${hit.id}\``, { id: hit.id });
    return values;
  },
  show(db, row) {
    return { ...row, person_name: name(db, 'people', row.person_id), other_person_name: name(db, 'people', row.other_person_id) };
  },
};

/**
 * After a merge moved link rows (`moved`, ids of any table) from the duplicate to the kept record: removes each moved stakeholder or relation that now
 * repeats a link the kept record already had, or relates a person to themselves. Returns the ids removed.
 */
export function dropRepeatedLinks(ctx: HandlerCtx, moved: string[]): string[] {
  const gone: string[] = [];
  for (const id of moved) {
    if (id.startsWith('stk_')) {
      const s = ctx.db.prepare('SELECT deal_id, person_id FROM stakeholders WHERE id = ?').get(id) as { deal_id: string; person_id: string } | undefined;
      if (s && ctx.db.prepare('SELECT 1 FROM stakeholders WHERE deal_id = ? AND person_id = ? AND id != ?').get(s.deal_id, s.person_id, id)) gone.push(id);
    } else if (id.startsWith('rel_')) {
      const r = ctx.db.prepare('SELECT kind, person_id, other_person_id FROM relations WHERE id = ?').get(id) as { kind: string; person_id: string; other_person_id: string } | undefined;
      if (!r) continue;
      const repeat = r.person_id === r.other_person_id || ctx.db.prepare(`SELECT 1 FROM relations WHERE kind = ? AND id != ? AND ((person_id = ? AND other_person_id = ?)${SYMMETRIC.has(r.kind) ? ' OR (person_id = ? AND other_person_id = ?)' : ''})`)
        .get(r.kind, id, r.person_id, r.other_person_id, ...(SYMMETRIC.has(r.kind) ? [r.other_person_id, r.person_id] : []));
      if (repeat) gone.push(id);
    } else continue;
    if (gone[gone.length - 1] === id) ctx.db.prepare(`DELETE FROM ${id.startsWith('stk_') ? 'stakeholders' : 'relations'} WHERE id = ?`).run(id);
  }
  return gone;
}

/** The stakeholders of a deal or the deals of a person, and a person's relations both ways, for `context`. */
export function linksFor(db: DatabaseSync, table: string, id: string, cap: number): Row {
  const capped = (sql: string, ...params: string[]): Row => {
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM (${sql})`).get(...params) as { n: number }).n;
    const items = (db.prepare(`${sql} LIMIT ?`).all(...params, cap) as Row[]).map((r) => ({ ...r }));
    return { items, total, truncated: total > items.length };
  };
  if (table === 'deals') {
    return { stakeholders: capped('SELECT s.id, s.person_id, p.name AS person_name, s.role, s.note FROM stakeholders s JOIN people p ON p.id = s.person_id WHERE s.deal_id = ? ORDER BY s.created_at, s.id', id) };
  }
  if (table === 'people') {
    return {
      stakeholder_of: capped('SELECT s.id, s.deal_id, d.title AS deal_title, d.stage, s.role, s.note FROM stakeholders s JOIN deals d ON d.id = s.deal_id WHERE s.person_id = ? ORDER BY s.created_at DESC, s.id DESC', id),
      relations: capped(`SELECT r.id, r.kind, CASE WHEN r.person_id = ? THEN 'out' ELSE 'in' END AS direction,
          CASE WHEN r.person_id = ? THEN r.other_person_id ELSE r.person_id END AS with_person_id,
          (SELECT name FROM people WHERE id = CASE WHEN r.person_id = ? THEN r.other_person_id ELSE r.person_id END) AS with_name, r.note
        FROM relations r WHERE r.person_id = ? OR r.other_person_id = ? ORDER BY r.created_at, r.id`, id, id, id, id, id),
    };
  }
  return {};
}

export const stakeholderCommands: CommandDef[] = crudCommands(stakeholderSpec).map((c) => c.name === 'stakeholder list'
  ? { ...c, summary: 'List the people on deals with their roles, newest first, 50 per page; filter by deal_id, person_id or role. `context deal_<id>` shows them with the deal', examples: ['acrm stakeholder list --deal-id deal_<id> --as me'] }
  : c);
export const relationCommands: CommandDef[] = crudCommands(relationSpec).map((c) => c.name === 'relation list'
  ? { ...c, summary: 'List relations between people (person reports_to, introduced_by, works_with, knows or family of the other), newest first, 50 per page; --involving per_<id> gives one person\'s relations both ways', examples: ['acrm relation list --involving per_<id> --as me'] }
  : c);
