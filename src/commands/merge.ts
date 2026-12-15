// Merging two records that are one: everything that points at the duplicate moves to the record kept, the kept record takes what it lacked,
// and the duplicate is deleted. One operation, so one `audit revert` undoes all of it.
import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { q } from '../core/triggers.ts';
import { chainUp, checkParent, companySpec } from './companies.ts';
import { checkCustom, referencesTo, requireRow, updateRow } from './entities.ts';
import { dropRepeatedLinks } from './stakeholders.ts';
import type { EntitySpec } from './entities.ts';
import { personSpec } from './people.ts';

type Row = Record<string, unknown>;

interface MergeRules {
  spec: EntitySpec;
  /** Columns the kept record takes from the duplicate only when its own is empty. */
  fill: string[];
  /** A contact point both records hold with different values: the duplicate's goes into the kept record's custom under this key, so it is not lost. */
  keepAlso: Record<string, string>;
  /** Flags where true on either record wins. */
  either: string[];
}

const PEOPLE: MergeRules = {
  spec: personSpec,
  fill: ['email', 'phone', 'title', 'company_id', 'tier_id'],
  keepAlso: { email: 'other_emails', phone: 'other_phones' },
  either: ['do_not_email', 'external'],
};
const COMPANIES: MergeRules = { spec: companySpec, fill: ['domain', 'parent_id'], keepAlso: { domain: 'other_domains' }, either: ['external'] };

const empty = (v: unknown): boolean => v === null || v === undefined || v === '';
const parse = <T>(text: unknown, fallback: T): T => { try { return JSON.parse(String(text)) as T; } catch { return fallback; } };

function merge(ctx: HandlerCtx, rules: MergeRules, keepId: string, fromId: string): Row {
  const { spec } = rules;
  if (keepId === fromId) throw new AcrmError('validation', `cannot merge ${keepId} into itself`, `give the duplicate's id with --from; \`acrm person duplicates\` lists people who may be one, \`acrm ${spec.name} list --q <name>\` finds others`);
  const keep = requireRow(ctx.db, spec.table, keepId);
  const from = requireRow(ctx.db, spec.table, fromId);

  // Everything that points at the duplicate now points at the record kept.
  const moved = referencesTo(ctx.db, spec.table, fromId);
  for (const ref of moved) {
    // A kept company under the duplicate moves up to the duplicate's own parent (it would otherwise be its own).
    const to = ref.table === spec.table && ref.id === keepId ? (from[ref.column] === keepId ? null : from[ref.column] ?? null) : keepId;
    ctx.db.prepare(`UPDATE ${q(ref.table)} SET ${q(ref.column)} = ?, updated_at = ? WHERE id = ?`).run(to as string | null, ctx.now, ref.id);
  }
  // A subsidiary of the duplicate that sits above the kept company would now be both above and below it: it loses its parent instead.
  const unparented: string[] = [];
  if (spec.table === 'companies') {
    for (const ref of moved) {
      if (ref.table !== 'companies' || ref.id === keepId) continue;
      if (chainUp(ctx.db, keepId).includes(ref.id)) {
        ctx.db.prepare('UPDATE companies SET parent_id = NULL, updated_at = ? WHERE id = ?').run(ctx.now, ref.id);
        unparented.push(ref.id);
      }
    }
  }
  // A link both records had (both on one deal, both related to the same person, or related to each other) would now repeat or point at itself.
  const dropped = dropRepeatedLinks(ctx, moved.map((m) => m.id));
  const current = requireRow(ctx.db, spec.table, keepId);

  const patch: Row = {};
  const filled: string[] = [];
  const conflicts: { field: string; kept: unknown; other: unknown }[] = [];
  const custom = parse<Row>(keep.custom, {});
  for (const [k, v] of Object.entries(parse<Row>(from.custom, {}))) {
    if (!Object.hasOwn(custom, k)) Object.defineProperty(custom, k, { value: v, enumerable: true, writable: true, configurable: true });
    else if (JSON.stringify(custom[k]) !== JSON.stringify(v)) conflicts.push({ field: `custom.${k}`, kept: custom[k], other: v });
  }
  for (const column of rules.fill) {
    if (empty(from[column]) || current[column] === from[column] || from[column] === keepId) continue;
    if (empty(current[column])) {
      if (column === 'parent_id') {
        try { checkParent(ctx.db, keepId, from[column]); } catch { conflicts.push({ field: column, kept: null, other: from[column] }); continue; }
      }
      patch[column] = from[column]; filled.push(column); continue;
    }
    const into = rules.keepAlso[column];
    if (into !== undefined) {
      const list = Array.isArray(custom[into]) ? [...(custom[into] as unknown[])] : [];
      if (!list.includes(from[column])) list.push(from[column]);
      custom[into] = list;
      filled.push(`custom.${into}`);
    } else conflicts.push({ field: column, kept: current[column], other: from[column] });
  }
  for (const column of rules.either) if (from[column] === 1 && keep[column] !== 1) { patch[column] = true; filled.push(column); }
  const tags = [...new Set([...parse<string[]>(keep.tags, []), ...parse<string[]>(from.tags, [])])];
  if (tags.length > parse<string[]>(keep.tags, []).length) { patch.tags = tags; filled.push('tags'); }
  if (JSON.stringify(custom) !== JSON.stringify(parse<Row>(keep.custom, {}))) { checkCustom(custom); patch.custom = custom; }

  // The duplicate goes before the kept record takes its unique values (an email, a domain), which it still holds until then.
  ctx.db.prepare(`DELETE FROM ${q(spec.table)} WHERE id = ?`).run(fromId);
  const row = updateRow(ctx, spec.table, keepId, patch);
  spec.afterWrite?.(ctx, row, keep);
  return {
    id: keepId, merged: fromId,
    moved: moved.filter((m) => !dropped.includes(m.id)).map((m) => ({ table: m.table, id: m.id, column: m.column })), dropped,
    filled: [...new Set(filled)], conflicts, ...(spec.table === 'companies' ? { unparented } : {}),
    record: spec.show ? spec.show(ctx.db, row) : row,
  };
}

function mergeCommand(rules: MergeRules): CommandDef {
  const { spec } = rules;
  const idArg = { type: 'string', minLength: 1, maxLength: 100 } as const;
  const kept = rules.fill.filter((c) => !c.endsWith('_id')).join(', ');
  return {
    name: `${spec.name} merge`, kind: 'write', role: 'writer', positional: ['id'],
    summary: `Merge a duplicate ${spec.name} (--from) into the one kept (id): every record that points at the duplicate moves to the kept one, the kept one takes the duplicate's ${kept} and links where its own are empty, gains its tags and custom keys, keeps a second ${Object.keys(rules.keepAlso).join(' or ')} in custom (${Object.values(rules.keepAlso).join(', ')})${rules.either.length ? `, and stays ${rules.either.join(' or ')} if either was` : ''}; then the duplicate is deleted. One operation: \`audit revert\` undoes it all`,
    args: {
      type: 'object', additionalProperties: false, required: ['id', 'from'],
      properties: { id: { ...idArg, description: `the ${spec.name} to keep` }, from: { ...idArg, description: `the duplicate ${spec.name}, which is deleted` } },
    },
    examples: [`acrm ${spec.name} merge ${spec.idPrefix}_<keep> --from ${spec.idPrefix}_<duplicate> --reason "same ${spec.name}" --as me`],
    handler: (ctx, args) => merge(ctx, rules, args.id, args.from),
  };
}

export const mergeCommands: CommandDef[] = [mergeCommand(PEOPLE), mergeCommand(COMPANIES)];
