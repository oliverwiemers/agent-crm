export type Schema = { type?: string | string[]; enum?: unknown[]; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; items?: Schema; minItems?: number; maxItems?: number; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; pattern?: string; format?: 'email' | 'date' | 'date-time'; default?: unknown; description?: string };

type Failure = { path: string; message: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function validDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function matchesFormat(format: string, s: string): boolean {
  if (format === 'email') return EMAIL.test(s);
  if (format === 'date') {
    const m = DATE.exec(s);
    return !!m && validDate(+m[1]!, +m[2]!, +m[3]!) && !Number.isNaN(Date.parse(s));
  }
  if (format === 'date-time') {
    const m = DATE_TIME.exec(s);
    return !!m && validDate(+m[1]!, +m[2]!, +m[3]!) && +m[4]! < 24 && +m[5]! < 60 && +m[6]! < 61 && !Number.isNaN(Date.parse(s));
  }
  return true;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function isType(v: unknown, t: string): boolean {
  switch (t) {
    case 'integer': return typeof v === 'number' && Number.isSafeInteger(v);
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'object': return typeof v === 'object' && v !== null && !Array.isArray(v);
    case 'array': return Array.isArray(v);
    case 'null': return v === null;
    default: return typeof v === t;
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function join(path: string, key: string | number): string {
  return path === '' ? String(key) : `${path}.${key}`;
}

/** Plain assignment would turn a `__proto__` key into a prototype change; this always makes an own property. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function walk(schema: Schema, value: unknown, path: string, errors: Failure[]): unknown {
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => isType(value, t))) {
      errors.push({ path, message: `expected ${types.join(' or ')}, got ${typeOf(value)}` });
      return value;
    }
  }
  if (schema.enum && !schema.enum.some((e) => sameValue(e, value))) {
    errors.push({ path, message: `must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}` });
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push({ path, message: `must be at least ${schema.minLength} characters` });
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push({ path, message: `must be at most ${schema.maxLength} characters` });
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push({ path, message: `must match pattern ${schema.pattern}` });
    if (schema.format !== undefined && !matchesFormat(schema.format, value)) errors.push({ path, message: `must be a valid ${schema.format}` });
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path, message: `must be at least ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path, message: `must be at most ${schema.maximum}` });
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path, message: `must have at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path, message: `must have at most ${schema.maxItems} items` });
  }
  if (Array.isArray(value) && schema.items) {
    const items = schema.items;
    return value.map((v, i) => walk(items, v, join(path, i), errors));
  }
  if (isType(value, 'object') && (schema.properties || schema.required || schema.additionalProperties === false)) {
    const input = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(input)) {
      const sub = Object.hasOwn(props, key) ? props[key] : undefined;
      if (sub) put(out, key, walk(sub, v, join(path, key), errors));
      else if (schema.additionalProperties === false) errors.push({ path: join(path, key), message: 'is not an allowed property' });
      else put(out, key, v);
    }
    for (const [key, sub] of Object.entries(props)) {
      if (!Object.hasOwn(input, key) && sub.default !== undefined) out[key] = structuredClone(sub.default);
    }
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(out, key)) errors.push({ path: join(path, key), message: 'is required' });
    }
    return out;
  }
  return value;
}

/** Minimal JSON-Schema validator. Applies defaults; never coerces types. */
export function validate(schema: Schema, value: unknown): { ok: true; value: unknown } | { ok: false; errors: { path: string; message: string }[] } {
  const errors: Failure[] = [];
  const result = walk(schema, value === undefined && schema.default !== undefined ? structuredClone(schema.default) : value, '', errors);
  return errors.length ? { ok: false, errors } : { ok: true, value: result };
}
