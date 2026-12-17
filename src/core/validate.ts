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

const patternCache = new Map<string, RegExp>();
function cachedPattern(pattern: string): RegExp {
  let re = patternCache.get(pattern);
  if (re === undefined) {
    re = new RegExp(pattern);
    if (patternCache.size < 256) patternCache.set(pattern, re);
  }
  return re;
}

function cloneDefault(v: unknown): unknown {
  return v === null || typeof v !== 'object' ? v : structuredClone(v);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function join(path: string, key: string | number): string {
  return path === '' ? String(key) : `${path}.${key}`;
}

/** Plain assignment would turn a `__proto__` key into a prototype change; this always makes an own property. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
}

function walk(schema: Schema, value: unknown, path: string, errors: Failure[]): unknown {
  if (schema.type !== undefined) {
    if (typeof schema.type === 'string') {
      if (!isType(value, schema.type)) {
        errors.push({ path, message: `expected ${schema.type}, got ${typeOf(value)}` });
        return value;
      }
    } else if (!schema.type.some((t) => isType(value, t))) {
      errors.push({ path, message: `expected ${schema.type.join(' or ')}, got ${typeOf(value)}` });
      return value;
    }
  }
  if (schema.enum && !schema.enum.some((e) => sameValue(e, value))) {
    errors.push({ path, message: `must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}` });
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push({ path, message: `must be at least ${schema.minLength} characters` });
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push({ path, message: `must be at most ${schema.maxLength} characters` });
    if (schema.pattern !== undefined && !cachedPattern(schema.pattern).test(value)) errors.push({ path, message: `must match pattern ${schema.pattern}` });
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
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) out[i] = walk(items, value[i], join(path, i), errors);
    return out;
  }
  if (isType(value, 'object') && (schema.properties || schema.required || schema.additionalProperties === false)) {
    const input = value as Record<string, unknown>;
    const props = schema.properties;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      const sub = props !== undefined && Object.hasOwn(props, key) ? props[key] : undefined;
      if (sub) put(out, key, walk(sub, input[key], join(path, key), errors));
      else if (schema.additionalProperties === false) errors.push({ path: join(path, key), message: 'is not an allowed property' });
      else put(out, key, input[key]);
    }
    if (props !== undefined) {
      for (const key of Object.keys(props)) {
        const sub = props[key]!;
        if (!Object.hasOwn(input, key) && sub.default !== undefined) put(out, key, cloneDefault(sub.default));
      }
    }
    if (schema.required !== undefined) {
      for (let i = 0; i < schema.required.length; i++) {
        const key = schema.required[i]!;
        if (!Object.hasOwn(out, key)) errors.push({ path: join(path, key), message: 'is required' });
      }
    }
    return out;
  }
  return value;
}

/** Arguments may nest objects and arrays at most this deep (the arguments object itself is level 1). */
export const MAX_DEPTH = 32;

/** Node 22 has String.prototype.isWellFormed; the ES2023 type library does not declare it. */
export const isWellFormed = (s: string): boolean => (s as unknown as { isWellFormed(): boolean }).isWellFormed();
/** The text with every lone surrogate replaced by U+FFFD: exactly what SQLite stores for it. */
export const wellFormed = (s: string): string => (s as unknown as { toWellFormed(): string }).toWellFormed();

/** At most `max` UTF-16 units of `text`, cut on a code point boundary: a character split in two is left out whole. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const splitsPair = max > 0 && /[\ud800-\udbff]/.test(text[max - 1]!) && /[\udc00-\udfff]/.test(text[max]!);
  return text.slice(0, splitsPair ? max - 1 : max);
}

/** Fast check without building path strings; returns true when any depth or surrogate problem exists. */
function hasInputProblem(root: unknown): boolean {
  if (typeof root === 'string') return !isWellFormed(root);
  if (typeof root !== 'object' || root === null) return false;
  const vals: unknown[] = [root];
  const depths: number[] = [0];
  while (vals.length > 0) {
    const v = vals.pop();
    const depth = depths.pop()!;
    if (typeof v === 'string') {
      if (!isWellFormed(v)) return true;
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    const nextDepth = depth + 1;
    if (nextDepth > MAX_DEPTH) return true;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const item = v[i];
        if (typeof item === 'string') { if (!isWellFormed(item)) return true; }
        else if (typeof item === 'object' && item !== null) { vals.push(item); depths.push(nextDepth); }
      }
      continue;
    }
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i]!;
      if (!isWellFormed(key)) return true;
      const child = obj[key];
      if (typeof child === 'string') { if (!isWellFormed(child)) return true; }
      else if (typeof child === 'object' && child !== null) { vals.push(child); depths.push(nextDepth); }
    }
  }
  return false;
}

/**
 * What no argument may be, whatever its schema: nested deeper than MAX_DEPTH, or holding a string (a value or a property name) that is not
 * well-formed Unicode, which SQLite would store changed. Walks with its own stack, so any depth is checked without recursion.
 */
export function inputProblem(value: unknown): Failure | null {
  if (!hasInputProblem(value)) return null;
  const stack: { v: unknown; depth: number; path: string }[] = [{ v: value, depth: 0, path: '' }];
  while (stack.length > 0) {
    const { v, depth, path } = stack.pop()!;
    if (typeof v === 'string') {
      if (!isWellFormed(v)) return { path, message: 'is not well-formed Unicode text (it holds a lone surrogate)' };
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    if (depth + 1 > MAX_DEPTH) {
      const top = path.split('.')[0]!;
      return { path: top, message: `is nested deeper than ${MAX_DEPTH} levels` };
    }
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], depth: depth + 1, path: join(path, i) });
      continue;
    }
    const entries = Object.entries(v);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, child] = entries[i]!;
      if (!isWellFormed(key)) return { path, message: 'has a property name that is not well-formed Unicode text (it holds a lone surrogate)' };
      stack.push({ v: child, depth: depth + 1, path: join(path, key) });
    }
  }
  return null;
}

/**
 * Minimal JSON-Schema validator. Applies defaults; never coerces types. `inputProblem` runs first, so the recursive walk only ever sees
 * shallow, well-formed input. `checkInput: false` skips it, for a front end's own envelope whose contents the pipeline checks later.
 */
export function validate(schema: Schema, value: unknown, opts: { checkInput?: boolean } = {}): { ok: true; value: unknown } | { ok: false; errors: { path: string; message: string }[] } {
  if (opts.checkInput !== false) {
    const problem = inputProblem(value);
    if (problem) return { ok: false, errors: [problem] };
  }
  const errors: Failure[] = [];
  const result = walk(schema, value === undefined && schema.default !== undefined ? cloneDefault(schema.default) : value, '', errors);
  return errors.length ? { ok: false, errors } : { ok: true, value: result };
}

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/u;

/**
 * The one stored and compared form of an email address or a domain: NFC, then lower case. A value with a control, format (zero-width,
 * soft hyphen, byte-order mark), separator (space, line or paragraph separator) or default-ignorable character (variation selectors,
 * the combining grapheme joiner, the Hangul fillers) is refused, so two spellings that look the same
 * can never be two people, two companies, or slip past a suppression.
 */
export function addressForm(value: string): { ok: true; value: string } | { ok: false; message: string } {
  if (INVISIBLE.test(value)) return { ok: false, message: 'contains a control, invisible or space character' };
  return { ok: true, value: value.normalize('NFC').toLowerCase() };
}
