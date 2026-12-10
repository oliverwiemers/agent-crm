import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AcrmError } from '../core/errors.ts';
import type { Runtime } from '../core/types.ts';
import { cutText } from '../core/validate.ts';

/**
 * Tokens and pending sign-ins live as one JSON file per secret in `<home>/secrets/` (0700), each file 0600, never in the database.
 * A name is `[a-z0-9_-]+`, so it can never point outside that directory.
 */
const NAME = /^[a-z0-9_-]{1,200}$/;

function secretPath(rt: Runtime, name: string): string {
  if (!NAME.test(name)) throw new AcrmError('internal', `invalid secret name "${cutText(name, 60)}"`, 'secret names are lower-case letters, digits, _ and - only');
  return join(rt.paths.secretsDir, `${name}.json`);
}

/** The stored value, or null when there is none or it cannot be read as JSON. */
export function readSecret<T>(rt: Runtime, name: string): T | null {
  const path = secretPath(rt, name);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as { code?: unknown }).code === 'ENOENT') return null;
    throw e;
  }
  try { return JSON.parse(text) as T; } catch { return null; }
}

/** Writes atomically: a 0600 temp file in the same directory, then a rename over the old one. */
export function writeSecret(rt: Runtime, name: string, value: unknown): void {
  const path = secretPath(rt, name);
  const dir = rt.paths.secretsDir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temp = join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    // An exclusive create with mode 0600: the umask can only take bits away, so the file is never readable by others.
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

export function deleteSecret(rt: Runtime, name: string): void {
  rmSync(secretPath(rt, name), { force: true });
}
