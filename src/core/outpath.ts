// One rule for every file acrm writes at a path an agent chooses (`backup --out`, `export --out`).
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { AcrmError } from './errors.ts';
import type { Runtime } from './types.ts';

/** An ISO time written so it can be part of a file name. */
export const fileStamp = (iso: string): string => iso.replace(/[:.]/g, '-');

// `native` returns the case the disk stores, so a changed-case name cannot slip past the comparisons below on a case-insensitive filesystem.
export const real = (path: string): string => { try { return realpathSync.native(path); } catch { return resolve(path); } };
export const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * The path of a new file. Without `out` it is `fallback.dir/fallback.name`, and the directory is made (mode 0700) when it is missing.
 * With `out` the path must be absolute, in a directory that exists, not inside the app clone, not directly in the home directory,
 * and the file must not exist yet. The path returned is the real parent plus the file name, so what was judged is what is written. Directories are judged by where they really lead, so a symlink cannot hide a forbidden place.
 * Nothing is created for a refused path.
 */
export function newFileTarget(rt: Runtime, out: string | undefined, fallback: { dir: string; name: string }): string {
  if (out === undefined) {
    mkdirSync(fallback.dir, { recursive: true, mode: 0o700 });
    chmodSync(fallback.dir, 0o700);
    return join(fallback.dir, fallback.name);
  }
  const example = join(fallback.dir, fallback.name);
  const use = `use a path like ${example}, or leave out --out`;
  if (!isAbsolute(out)) throw new AcrmError('validation', 'out must be an absolute path', use);
  const parent = dirname(out);
  let dir: string;
  try { dir = realpathSync.native(parent); } catch { throw new AcrmError('validation', `the directory ${parent} does not exist`, `make that directory first, or ${use}`); }
  if (inside(dir, real(rt.paths.appDir))) throw new AcrmError('validation', `out must not be inside the acrm program directory ${rt.paths.appDir}`, use);
  if (dir === real(rt.paths.home)) throw new AcrmError('validation', `out must not be directly in ${rt.paths.home}, which holds the database`, use);
  const path = join(dir, basename(out));
  let exists = true;
  try { lstatSync(path); } catch { exists = false; }
  if (exists) throw new AcrmError('conflict', `${out} already exists`, `choose a path that does not exist yet, or leave out --out`);
  return path;
}
