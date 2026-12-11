// The anchor file: one line `<seq>:<hash>` per audit check, kept where the agents are not expected to write.
import { closeSync, fstatSync, futimesSync, openSync, readFileSync, readSync, realpathSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { recomputeHashAt } from './audit.ts';
import { inside, real } from './outpath.ts';
import type { Runtime } from './types.ts';

/** A file larger than this is not read: it would hold about two hundred thousand checkpoints. */
export const ANCHOR_MAX_BYTES = 16 * 1024 * 1024;
const LINE = /^([1-9][0-9]{0,14}):([0-9a-f]{64})$/;

export interface AnchorFileReport { path: string; ok: boolean; checkpoints: number; appended: boolean; detail: string }

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The real path of `path` when it exists; otherwise the real path of its nearest existing parent plus the names below it. */
function realOrNearest(path: string): string {
  const full = resolve(path);
  try { return realpathSync.native(full); } catch { /* the file is missing or a dangling link */ }
  const parent = dirname(full);
  if (parent === full) return full;
  return join(realOrNearest(parent), basename(full));
}

/** Null when the path may hold the anchor file; else what is wrong. Judged by real paths, the way `backup --out` is. */
export function anchorPathProblem(rt: Runtime, path: string): string | null {
  if (!isAbsolute(path)) return 'the anchor path must be an absolute path';
  const where = realOrNearest(path);
  if (inside(where, real(rt.paths.home))) return `the anchor file must be outside ${rt.paths.home}, where the agents write`;
  if (inside(where, real(rt.paths.appDir))) return `the anchor file must be outside the acrm program directory ${rt.paths.appDir}`;
  return null;
}

type Checked = { ok: boolean; checkpoints: number; last: string | null; detail: string };

/** Reads every line of the file and compares it with the log. Never writes. */
export function checkAnchorFile(db: DatabaseSync, path: string): Checked {
  const bad = (detail: string, checkpoints = 0, last: string | null = null): Checked => ({ ok: false, checkpoints, last, detail });
  let text: string;
  try {
    const st = statSync(path);
    if (!st.isFile()) return bad(`${path} is not a file`);
    if (st.size > ANCHOR_MAX_BYTES) return bad(`${path} is larger than ${ANCHOR_MAX_BYTES / 1024 / 1024} MiB, which is too big to be a list of checkpoints`);
    text = readFileSync(path, 'latin1');
  } catch (e) {
    return bad((e as { code?: string }).code === 'ENOENT' ? `${path} does not exist` : `${path} cannot be read (${why(e)})`);
  }
  if (text === '') return { ok: true, checkpoints: 0, last: null, detail: 'the file is empty' };
  if (!text.endsWith('\n')) return bad('the last line does not end with a newline: the file was cut or edited');
  const lines = text.slice(0, -1).split('\n');
  const known = new Map<number, { found: boolean; hash: string | null; last: number | null }>();
  let before = 0;
  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    const m = LINE.exec(line);
    if (!m) return bad(`line ${n} is malformed: each line must be <seq>:<hash>, 64 lower-case hex characters, ended by a newline`, i, i > 0 ? lines[i - 1]! : null);
    const seq = Number(m[1]);
    if (seq < before) return bad(`line ${n} is out of order: seq ${seq} comes after seq ${before}`, i, lines[i - 1]!);
    before = seq;
    let at = known.get(seq);
    if (at === undefined) { at = recomputeHashAt(db, seq); known.set(seq, at); }
    const fail = (detail: string): Checked => bad(`line ${n}: ${detail}`, i, i > 0 ? lines[i - 1]! : null);
    if (!at.found) return fail((at.last ?? 0) < seq ? `the log ends at seq ${at.last ?? 0}, before this seq ${seq}` : `the log has no operation at seq ${seq}`);
    if (at.hash === null) return fail(`the operation at seq ${seq} cannot be hashed from its stored values`);
    if (at.hash !== m[2]) return fail(`the log has another hash at seq ${seq}`);
  }
  return { ok: true, checkpoints: lines.length, last: lines[lines.length - 1]!, detail: `${lines.length} ${lines.length === 1 ? 'checkpoint matches' : 'checkpoints match'} the log` };
}

/** The last line of an open file, read from its end; null when the file is empty, 'bad' when it does not end like a line. */
function lastLineOf(fd: number): { seq: number; hash: string } | null | 'bad' {
  const size = fstatSync(fd).size;
  if (size === 0) return null;
  const len = Math.min(size, 256);
  const buf = Buffer.alloc(len);
  readSync(fd, buf, 0, len, size - len);
  const text = buf.toString('latin1');
  if (!text.endsWith('\n')) return 'bad';
  const m = LINE.exec(text.slice(0, -1).split('\n').pop()!);
  return m ? { seq: Number(m[1]), hash: m[2]! } : 'bad';
}

/**
 * `checkAnchorFile`, then, only when `passed` and every line was good, add `<seq>:<hash>` unless the file already ends with that or a later
 * checkpoint, and set the modification time to `now`. A file that is not good, or a verify that did not pass, leaves the file alone.
 * The caller has already applied `anchorPathProblem`.
 */
export function syncAnchorFile(db: DatabaseSync, path: string, opts: { passed: boolean; head: { seq: number; hash: string }; now: string }): AnchorFileReport {
  const report = (ok: boolean, checkpoints: number, appended: boolean, detail: string): AnchorFileReport => ({ path, ok, checkpoints, appended, detail });
  let exists = true;
  try {
    const st = statSync(path);
    if (!st.isFile()) return report(false, 0, false, `${path} is not a file; set the policy audit.anchor_path to a path for a file`);
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') return report(false, 0, false, `${path} cannot be read (${why(e)})`);
    exists = false;
  }
  let before = 0;
  if (!exists) {
    try { if (!statSync(dirname(path)).isDirectory()) throw new Error('not a directory'); } catch {
      return report(false, 0, false, `the directory ${dirname(path)} does not exist; make it, or set the policy audit.anchor_path to a path in a directory that does`);
    }
  } else {
    const checked = checkAnchorFile(db, path);
    if (!checked.ok) return report(false, checked.checkpoints, false, `${checked.detail}; compare with a backup, and do not delete the anchor file`);
    before = checked.checkpoints;
  }
  if (!opts.passed) return report(true, before, false, 'nothing was added because the verification did not pass');
  let fd: number;
  try { fd = openSync(path, 'a+', 0o600); } catch (e) { return report(false, 0, false, `${path} cannot be opened for appending (${why(e)})`); }
  try {
    // Read the last line only now, so that another verify that appended meanwhile is seen.
    const last = lastLineOf(fd);
    let appended = false;
    if (last === 'bad') return report(false, 0, false, `${path} changed while it was being read; run the verify again`);
    if (last !== null && last.seq >= opts.head.seq) {
      const same = last.seq === opts.head.seq ? opts.head.hash : recomputeHashAt(db, last.seq).hash;
      if (same !== last.hash) return report(false, 0, false, `the last line of ${path} does not match the log at seq ${last.seq}`);
    } else {
      writeSync(fd, `${opts.head.seq}:${opts.head.hash}\n`);
      appended = true;
    }
    const at = new Date(opts.now);
    futimesSync(fd, at, at);
    const after = checkAnchorFile(db, path);
    return report(after.ok, after.checkpoints, appended, after.ok ? (appended ? `added the checkpoint for seq ${opts.head.seq}; ${after.detail}` : after.detail) : after.detail);
  } finally {
    closeSync(fd);
  }
}
