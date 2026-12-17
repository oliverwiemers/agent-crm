import { createHash } from 'node:crypto';

function canonicalizeWithPath(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: non-finite number at ${path}`);
      return String(value);
    case 'object': {
      if (Array.isArray(value)) {
        let out = '[';
        for (let i = 0; i < value.length; i++) {
          if (i > 0) out += ',';
          out += canonicalizeWithPath(value[i], `${path}[${i}]`);
        }
        return out + ']';
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (keys.length > 1) keys.sort();
      let out = '{';
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (i > 0) out += ',';
        out += JSON.stringify(k) + ':' + canonicalizeWithPath(obj[k], `${path}.${k}`);
      }
      return out + '}';
    }
    default:
      throw new TypeError(`canonicalJson: unsupported ${typeof value} at ${path}`);
  }
}

const ERR_SENTINEL = new Error();

function canonicalizeFast(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw ERR_SENTINEL;
      return String(value);
    case 'object': {
      if (Array.isArray(value)) {
        const len = value.length;
        if (len === 0) return '[]';
        let out = '[' + canonicalizeFast(value[0]);
        for (let i = 1; i < len; i++) out += ',' + canonicalizeFast(value[i]);
        return out + ']';
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      const len = keys.length;
      if (len === 0) return '{}';
      if (len > 1) keys.sort();
      let out = '{' + JSON.stringify(keys[0]!) + ':' + canonicalizeFast(obj[keys[0]!]);
      for (let i = 1; i < len; i++) {
        const k = keys[i]!;
        out += ',' + JSON.stringify(k) + ':' + canonicalizeFast(obj[k]);
      }
      return out + '}';
    }
    default:
      throw ERR_SENTINEL;
  }
}

/** Deterministic JSON: keys sorted recursively, no whitespace. Throws on undefined, NaN, Infinity. */
export function canonicalJson(value: unknown): string {
  try {
    return canonicalizeFast(value);
  } catch (e) {
    if (e === ERR_SENTINEL) return canonicalizeWithPath(value, '$');
    throw e;
  }
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
