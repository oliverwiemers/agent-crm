// Declared custom fields: `field add|list|update|delete`. A declaration names a custom key of people, companies or deals and its type, so every
// agent writes that key the same way; the values stay in each record's `custom`, and undeclared keys still work.
import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import type { Schema } from '../core/validate.ts';
import { cutText } from '../core/validate.ts';
import { declaredFields, ENTITY_TABLE, expected, FIELD_ENTITIES, FIELD_TYPES, fitValue, keyForm } from '../core/custom-fields.ts';
import type { DeclaredField, FieldEntity } from '../core/custom-fields.ts';
import { deleteRow, insertRow, present, updateRow } from './entities.ts';

type Row = Record<string, unknown>;

const KEY_PATTERN = '^[a-z][a-z0-9_]{0,62}$';
const MAX_FIELDS_PER_ENTITY = 100;
const MAX_CHOICES = 100;
const MAX_CHOICE_CHARS = 100;
const MAX_LISTED = 20;

const entityArg: Schema = { type: 'string', enum: [...FIELD_ENTITIES], description: 'whose custom field: person, company or deal' };
const keyArg: Schema = { type: 'string', pattern: KEY_PATTERN, description: 'the custom key: lower-case letters, digits and underscores, starting with a letter, such as lead_source' };
const choicesArg: Schema = {
  type: 'array', items: { type: 'string', minLength: 1, maxLength: MAX_CHOICE_CHARS }, maxItems: MAX_CHOICES,
  description: `the allowed values of a choice field, at most ${MAX_CHOICES}; a value is matched without regard to case and stored as spelled here; repeat the flag for several`,
};
const descriptionArg: Schema = { type: ['string', 'null'], maxLength: 500, description: 'what the field holds, shown by `field list` and in the hint when a value does not fit' };

function fieldByKey(db: DatabaseSync, entity: FieldEntity, key: string): DeclaredField {
  const field = declaredFields(db, entity).find((f) => f.key === key);
  if (!field) throw new AcrmError('not_found', `no ${entity} field "${cutText(key, 60)}" is declared`, `run \`acrm field list --entity ${entity}\` to see the declared fields`);
  return field;
}

function checkChoices(type: string, choices: string[] | undefined): string[] | null {
  if (type !== 'choice') {
    if (choices !== undefined) throw new AcrmError('validation', `choices belong to a choice field, and this one is ${type}`, 'leave out --choices, or declare the field with --type choice');
    return null;
  }
  if (choices === undefined || choices.length === 0) throw new AcrmError('validation', 'a choice field needs its choices', 'give them with --choices, once per value, such as --choices referral --choices web');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of choices) {
    const value = c.trim();
    if (value === '' || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw new AcrmError('validation', `the choice ${JSON.stringify(cutText(c, 40))} is empty or holds a control character`, 'give each choice as one line of text');
    if (seen.has(value.toLowerCase())) throw new AcrmError('validation', `the choice "${cutText(value, 40)}" is given twice`, 'choices are matched without regard to case, so give each once');
    seen.add(value.toLowerCase());
    out.push(value);
  }
  return out;
}

/**
 * How the records already hold this key: how many have it, the ids of those whose value does not fit (at most 20), and the other keys that differ
 * from it only in case or punctuation, with how many records hold each. A value that fits but is not in its stored form (a number written as
 * text) is listed as not fitting, so it can be rewritten.
 */
function existing(db: DatabaseSync, field: DeclaredField): Row {
  const rows = db.prepare(`SELECT id, custom FROM ${ENTITY_TABLE[field.entity]} ORDER BY id`).all() as { id: string; custom: string }[];
  let records = 0;
  const notFitting: string[] = [];
  let notFittingTotal = 0;
  const similar = new Map<string, number>();
  for (const r of rows) {
    const custom = JSON.parse(r.custom) as Row;
    for (const [key, value] of Object.entries(custom)) {
      if (key === field.key) {
        records += 1;
        const fitted = fitValue(field, value);
        if (fitted === undefined || JSON.stringify(fitted) !== JSON.stringify(value)) {
          notFittingTotal += 1;
          if (notFitting.length < MAX_LISTED) notFitting.push(r.id);
        }
      } else if (keyForm(key) === keyForm(field.key)) {
        similar.set(key, (similar.get(key) ?? 0) + 1);
      }
    }
  }
  return {
    records, not_fitting: { items: notFitting, total: notFittingTotal, truncated: notFittingTotal > notFitting.length },
    similar_keys: [...similar].map(([key, n]) => ({ key, records: n })).sort((a, b) => b.records - a.records || a.key.localeCompare(b.key)),
  };
}

const shownField = (row: Row): Row => { const { id, entity, key, type, choices, description, created_at, updated_at } = present(row); return { id, entity, key, type, choices, description, created_at, updated_at }; };

const add: CommandDef = {
  name: 'field add', kind: 'write', role: 'writer',
  summary: `Declare a custom field of people, companies or deals with its type (text, number, date as YYYY-MM-DD, choice, boolean), so every agent writes that key the same way: a value that does not fit is refused, and a key that differs only in case or punctuation (leadSource for lead_source) is refused, naming the declared key. Undeclared keys still work. Returns the field and how records already hold the key: records, not_fitting (ids to fix) and similar_keys. At most ${MAX_FIELDS_PER_ENTITY} per entity`,
  args: {
    type: 'object', additionalProperties: false, required: ['entity', 'key', 'type'],
    properties: {
      entity: entityArg, key: keyArg,
      type: { type: 'string', enum: [...FIELD_TYPES], description: 'text; number (text such as "12" becomes 12); date (YYYY-MM-DD); choice (one of --choices); boolean (yes and no become true and false)' },
      choices: choicesArg, description: descriptionArg,
    },
  },
  examples: ['acrm field add --entity person --key lead_source --type choice --choices referral --choices web --choices event --description "how we met them" --as me'],
  handler(ctx, args) {
    const entity = args.entity as FieldEntity;
    const fields = declaredFields(ctx.db, entity);
    const same = fields.find((f) => keyForm(f.key) === keyForm(args.key as string));
    if (same) {
      throw new AcrmError('conflict', `the ${entity} field "${same.key}" is already declared (${same.id})`,
        same.key === args.key ? `change it with \`acrm field update --entity ${entity} --key ${same.key}\` (plus --choices or --description), or delete it and declare it again to change its type` : `use the key ${same.key}, which differs from ${String(args.key)} only in case or punctuation`, { id: same.id, key: same.key });
    }
    if (fields.length >= MAX_FIELDS_PER_ENTITY) throw new AcrmError('validation', `${entity} has ${fields.length} declared fields, the most allowed`, `delete one with \`acrm field delete --entity ${entity} --key <key>\` first`);
    const choices = checkChoices(args.type as string, args.choices as string[] | undefined);
    const row = insertRow(ctx, 'custom_fields', { entity, key: args.key, type: args.type, choices, description: args.description ?? null });
    const field = declaredFields(ctx.db, entity).find((f) => f.id === row.id)!;
    return { ...shownField(row), existing: existing(ctx.db, field) };
  },
};

const list: CommandDef = {
  name: 'field list', kind: 'read', role: 'reader',
  summary: 'List the declared custom fields, by entity and key, with each one\'s type, choices and description. A key not listed is free-form',
  args: { type: 'object', additionalProperties: false, properties: { entity: { ...entityArg, description: 'only the fields of person, company or deal' } } },
  examples: ['acrm field list --entity person --as me'],
  handler(ctx, args) {
    const rows = ctx.db.prepare(`SELECT * FROM custom_fields ${args.entity === undefined ? '' : 'WHERE entity = ?'} ORDER BY entity, key`).all(...(args.entity === undefined ? [] : [args.entity as string])) as Row[];
    return { items: rows.map((r) => ({ ...shownField(r), takes: expected({ ...(present(r) as unknown as DeclaredField) }) })) };
  },
};

const update: CommandDef = {
  name: 'field update', kind: 'write', role: 'writer',
  summary: 'Change the choices or the description of a declared custom field, found by entity and key. The type cannot change: delete the field and declare it again. Returns the field and how records hold the key, as `field add` does',
  args: {
    type: 'object', additionalProperties: false, required: ['entity', 'key'],
    properties: { entity: entityArg, key: { ...keyArg, description: 'the declared key, from `field list`' }, choices: { ...choicesArg, description: `${String(choicesArg.description)}; replaces the list` }, description: descriptionArg },
  },
  examples: ['acrm field update --entity person --key lead_source --choices referral --choices web --choices event --choices partner --as me'],
  handler(ctx, args) {
    const field = fieldByKey(ctx.db, args.entity as FieldEntity, args.key as string);
    const patch: Row = {};
    if (args.choices !== undefined) patch.choices = checkChoices(field.type, args.choices as string[]);
    if (args.description !== undefined) patch.description = args.description;
    if (Object.keys(patch).length === 0) throw new AcrmError('validation', 'nothing to change', 'give --choices or --description');
    const row = updateRow(ctx, 'custom_fields', field.id, patch);
    return { ...shownField(row), existing: existing(ctx.db, declaredFields(ctx.db, field.entity).find((f) => f.id === field.id)!) };
  },
};

const del: CommandDef = {
  name: 'field delete', kind: 'write', role: 'writer',
  summary: 'Delete the declaration of a custom field, found by entity and key. The records keep their values; the key is free-form again (`audit revert` brings the declaration back)',
  args: { type: 'object', additionalProperties: false, required: ['entity', 'key'], properties: { entity: entityArg, key: { ...keyArg, description: 'the declared key, from `field list`' } } },
  examples: ['acrm field delete --entity person --key lead_source --as me'],
  handler(ctx, args) {
    const field = fieldByKey(ctx.db, args.entity as FieldEntity, args.key as string);
    deleteRow(ctx, 'custom_fields', field.id, false);
    return { id: field.id, entity: field.entity, key: field.key, deleted: true };
  },
};

export const fieldCommands: CommandDef[] = [add, list, update, del];
