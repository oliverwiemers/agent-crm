import { randomBytes } from 'node:crypto';

export interface IdSource { next(prefix: string): string }

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const ID_LENGTH = 12;

function encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < ID_LENGTH; i++) out += ALPHABET[bytes[i]! & 31];
  return out;
}

export const randomIds: IdSource = {
  next: (prefix) => `${prefix}_${encode(randomBytes(ID_LENGTH))}`,
};

/** Deterministic id source (mulberry32) for tests. */
export function seededIds(seed: number): IdSource {
  let state = seed >>> 0;
  const rand = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next(prefix) {
      const bytes = new Uint8Array(ID_LENGTH);
      for (let i = 0; i < ID_LENGTH; i++) bytes[i] = Math.floor(rand() * 32);
      return `${prefix}_${encode(bytes)}`;
    },
  };
}
