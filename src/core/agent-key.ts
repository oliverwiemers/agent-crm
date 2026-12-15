// Agent keys: a secret that proves which agent is calling, so an agent cannot act under another agent's name by typing it.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { AcrmError } from './errors.ts';
import { line } from './hint.ts';
import { sha256Hex } from './json.ts';
import { shellWord } from './shell.ts';

export const KEY_ENV = 'ACRM_AGENT_KEY';
export const KEY_FILE_ENV = 'ACRM_AGENT_KEY_FILE';
const KEY_PREFIX = 'acrmk_';
/** `acrmk_` and 32 random bytes in base64url. */
const KEY_PATTERN = /^acrmk_[A-Za-z0-9_-]{43}$/;
const MAX_KEY_FILE_BYTES = 4096;

export const newAgentKey = (): string => KEY_PREFIX + randomBytes(32).toString('base64url');

/** What the database stores for a key: never the key itself. */
export const keyHash = (key: string): string => sha256Hex(key);

export interface PresentedKey { key: string; source: typeof KEY_ENV | typeof KEY_FILE_ENV }

const notAKey = (source: string, hint: string): AcrmError =>
  new AcrmError('permission_denied', `${source} does not hold an acrm key`, hint, { reason: 'unknown_key' });

/**
 * The key this call presents, from the environment: ACRM_AGENT_KEY holds the key, ACRM_AGENT_KEY_FILE names a file that holds it.
 * An empty variable counts as unset. Both set, a file that cannot be read, is not private, or does not hold a key: refused, never ignored,
 * so a broken setup cannot fall back to the agent's bare name.
 */
export function presentedKey(env: Record<string, string | undefined>): PresentedKey | null {
  const value = env[KEY_ENV] === '' ? undefined : env[KEY_ENV];
  const file = env[KEY_FILE_ENV] === '' ? undefined : env[KEY_FILE_ENV];
  if (value !== undefined && file !== undefined) {
    throw new AcrmError('usage', `both ${KEY_ENV} and ${KEY_FILE_ENV} are set`, `set only one of them; ${KEY_FILE_ENV} is the one to keep, because the key then never appears in a command or a log`);
  }
  if (value !== undefined) {
    const key = value.trim();
    if (!KEY_PATTERN.test(key)) throw notAKey(KEY_ENV, `${KEY_ENV} must be the whole key, as the key file holds it; better, set ${KEY_FILE_ENV} to that file's path instead`);
    return { key, source: KEY_ENV };
  }
  if (file === undefined) return null;
  return { key: readKeyFile(file), source: KEY_FILE_ENV };
}

function readKeyFile(path: string): string {
  if (!isAbsolute(path)) throw new AcrmError('usage', `${KEY_FILE_ENV} must be an absolute path`, `set ${KEY_FILE_ENV} to the full path of the agent's key file`);
  let fd: number;
  // O_NONBLOCK: a named pipe put in the key file's place must not hang every call.
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch (e) {
    throw new AcrmError('permission_denied', `the key file named by ${KEY_FILE_ENV} cannot be read (${(e as { code?: string }).code ?? 'unknown error'})`,
      `check that ${shellWord(path)} exists and belongs to this user; if it is lost, an admin gives the agent a new key with \`${line('key issue', '<name> --out <new file>')}\` once the person approves`, { reason: 'unknown_key' });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw notAKey(KEY_FILE_ENV, `${KEY_FILE_ENV} must name the agent's key file, not a directory or a device`);
    if ((st.mode & 0o077) !== 0) {
      throw new AcrmError('permission_denied', `the key file ${path} can be read by other users`, `run chmod 600 ${shellWord(path)}, then retry`, { reason: 'key_file_open' });
    }
    if (st.size > MAX_KEY_FILE_BYTES) throw notAKey(KEY_FILE_ENV, `${KEY_FILE_ENV} must name the agent's key file, which holds one line`);
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES);
    const read = readSync(fd, buffer, 0, MAX_KEY_FILE_BYTES, 0);
    const key = buffer.subarray(0, read).toString('utf8').trim();
    if (!KEY_PATTERN.test(key)) throw notAKey(KEY_FILE_ENV, `${KEY_FILE_ENV} must name the agent's key file, unchanged`);
    return key;
  } finally {
    closeSync(fd);
  }
}
