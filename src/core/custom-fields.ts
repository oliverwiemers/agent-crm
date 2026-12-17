// Declared custom fields: a key on people, companies or deals with a type, so every agent writes it the same way. Undeclared keys stay free-form.
import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from './errors.ts';
import { stmt } from './stmt.ts';
import { cutText } from './validate.ts';

export const FIELD_ENTITIES = ['person', 'company', 'deal'] as const;
export const FIELD_TYPES = ['text', 'number', 'date', 'choice', 'boolean'] as const;
export type FieldEntity = (typeof FIELD_ENTITIES)[number];
export type FieldType = (typeof FIELD_TYPES)[number];
export const ENTITY_TABLE: Record<FieldEntity, string> = { person: 'people', company: 'companies', deal: 'deals' };

export interface DeclaredField { id: string; entity: FieldEntity; key: string; type: FieldType; choices: string[] | null; description: string | null }

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL = /^-?(?:\d+\.?\d*|\.\d+)$/;

/** The form a key is compared in to find a near miss: lower case, letters and digits only, so lead_source, leadSource and "Lead Source" are one key. */
export const keyForm = (key: string): string => key.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export function declaredFields(db: DatabaseSync, entity: string): DeclaredField[] {
  if (!(FIELD_ENTITIES as readonly string[]).includes(entity)) return [];
  const rows = stmt(db, 'SELECT id, entity, key, type, choices, description FROM custom_fields WHERE entity = ? ORDER BY key').all(entity) as unknown as
    { id: string; entity: FieldEntity; key: string; type: FieldType; choices: string | null; description: string | null }[];
  if (rows.length === 0) return [];
  return rows.map((r) => ({ ...r, choices: r.choices === null ? null : JSON.parse(r.choices) as string[] }));
}

/** What a value of this field looks like, for messages. */
export function expected(field: DeclaredField): string {
  switch (field.type) {
    case 'text': return 'text';
    case 'number': return 'a number';
    case 'date': return 'a date as YYYY-MM-DD';
    case 'boolean': return 'true or false';
    case 'choice': return `one of ${(field.choices ?? []).map((c) => JSON.stringify(c)).join(', ')}`;
  }
}

/** The value in its one stored form, or undefined when it does not fit the field. Numbers written as text become numbers, yes/no becomes a boolean, a choice takes its declared spelling. */
export function fitValue(field: DeclaredField, value: unknown): unknown {
  switch (field.type) {
    case 'text':
      if (typeof value === 'string') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      return undefined;
    case 'number': {
      if (typeof value === 'number') return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : undefined;
      if (typeof value !== 'string' || !DECIMAL.test(value.trim())) return undefined;
      const n = Number(value.trim());
      return Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n)) ? n : undefined;
    }
    case 'date': {
      if (typeof value !== 'string') return undefined;
      const m = DATE.exec(value.trim());
      if (!m) return undefined;
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      return d.toISOString().slice(0, 10) === value.trim() ? value.trim() : undefined;
    }
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string' && ['true', 'yes'].includes(value.trim().toLowerCase())) return true;
      if (typeof value === 'string' && ['false', 'no'].includes(value.trim().toLowerCase())) return false;
      return undefined;
    case 'choice': {
      if (typeof value !== 'string') return undefined;
      const wanted = value.trim().toLowerCase();
      return (field.choices ?? []).find((c) => c.toLowerCase() === wanted);
    }
  }
}

/**
 * The custom keys an add, update or filter gives, checked against the entity's declared fields: a declared key's value is put in its stored form
 * or refused, and an undeclared key that differs from a declared one only in case or punctuation is refused, naming the declared key.
 * Keys set to null (removed) pass unchecked.
 */
export function checkDeclared(db: DatabaseSync, entity: string, custom: Record<string, unknown>, what = 'custom'): Record<string, unknown> {
  const fields = declaredFields(db, entity);
  if (fields.length === 0) return custom;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(custom)) {
    const field = fields.find((f) => f.key === key);
    if (field === undefined) {
      const near = fields.find((f) => keyForm(f.key) === keyForm(key));
      if (near) {
        throw new AcrmError('validation', `${what} key "${cutText(key, 60)}" looks like the declared ${entity} field "${near.key}"`,
          `write it as {"${near.key}": ...}, so every ${entity} uses one key; \`acrm field list --entity ${entity}\` lists the declared fields`, { key, declared: near.key });
      }
    } else if (value !== null) {
      const fitted = fitValue(field, value);
      if (fitted === undefined) {
        throw new AcrmError('validation', `${what}.${key} is ${cutText(JSON.stringify(value), 60)}, and the declared ${entity} field ${key} takes ${expected(field)}`,
          `give ${key} as ${expected(field)}, or remove it with {"${key}": null}${field.description ? ` (${cutText(field.description, 120)})` : ''}`, { key, type: field.type, ...(field.choices ? { choices: field.choices } : {}) });
      }
      Object.defineProperty(out, key, { value: fitted, enumerable: true, writable: true, configurable: true });
      continue;
    }
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}
