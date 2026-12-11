// The anchor file: one line `<seq>:<hash>` per audit check, kept where the agents are not expected to write.
import { accessSync, closeSync, constants, fstatSync, futimesSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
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

/** The path the rule judges and the one that is opened: the real path of the file, else the real parent plus the name. */
function judgedPath(path: string): string {
  try { return realpathSync.native(path); } catch { return join(realOrNearest(dirname(path)), basename(path)); }
}

/** What is wrong with an anchor path, as a value the code can branch on (doctor picks its fix by it), and in words. */
export type AnchorPathKind = 'not_absolute' | 'dangling_link' | 'not_a_directory' | 'unreadable' | 'inside_home' | 'inside_app';
export interface AnchorPathProblem { kind: AnchorPathKind; detail: string; folder?: string }

const codeOf = (e: unknown): string | undefined => (e as { code?: string }).code;

/** The folders on the way to `path`, from the top, without `path` itself. */
const foldersTo = (path: string): string[] => {
  const out: string[] = [];
  let at = parse(path).root;
  for (const part of path.slice(at.length).split(sep).filter(Boolean).slice(0, -1)) out.push(at = join(at, part));
  return out;
};

/** Why looking up `path` failed with `e` (not a missing file): a part of the path that is not a directory, or a folder that cannot be searched. */
function lookupProblem(path: string, e: unknown): AnchorPathProblem {
  const code = codeOf(e);
  if (code === 'ENOTDIR') {
    for (const at of foldersTo(path)) {
      try { if (!statSync(at).isDirectory()) return { kind: 'not_a_directory', detail: `${at} is on the path to the anchor file but is not a directory` }; } catch { break; }
    }
    return { kind: 'not_a_directory', detail: `a part of ${path} is not a directory` };
  }
  if (code === 'EACCES' || code === 'EPERM') {
    for (const at of foldersTo(path)) {
      try { accessSync(at, constants.X_OK); } catch {
        return { kind: 'unreadable', detail: `the folder ${at} on the path to the anchor file cannot be read by your account`, folder: at };
      }
    }
  }
  return { kind: 'unreadable', detail: `${path} cannot be looked up (${why(e)})` };
}

/** Null when the path may hold the anchor file; else what is wrong. Judged by real paths, the way `backup --out` is. */
export function checkAnchorPath(rt: Runtime, path: string): AnchorPathProblem | null {
  if (!isAbsolute(path)) return { kind: 'not_absolute', detail: 'the anchor path must be an absolute path' };
  let link = false;
  try { link = lstatSync(path).isSymbolicLink(); } catch (e) {
    if (codeOf(e) !== 'ENOENT') return lookupProblem(path, e);
  }
  if (link) {
    try { realpathSync.native(path); } catch (e) {
      if (codeOf(e) === 'ENOENT' || codeOf(e) === 'ELOOP') return { kind: 'dangling_link', detail: `${path} is a symbolic link that leads nowhere` };
      return { kind: 'unreadable', detail: `${path} is a symbolic link whose target cannot be looked up (${why(e)})` };
    }
  }
  const where = realOrNearest(path);
  if (inside(where, real(rt.paths.home))) return { kind: 'inside_home', detail: `the anchor file must be outside ${rt.paths.home}, where the agents write` };
  if (inside(where, real(rt.paths.appDir))) return { kind: 'inside_app', detail: `the anchor file must be outside the acrm program directory ${rt.paths.appDir}` };
  return null;
}

/** {@link checkAnchorPath} in words only. */
export function anchorPathProblem(rt: Runtime, path: string): string | null {
  return checkAnchorPath(rt, path)?.detail ?? null;
}

/** What is wrong, as a value the code can branch on; it is not part of any answer. */
export type AnchorProblem = 'none' | 'missing' | 'not_a_file' | 'unreadable' | 'too_large' | 'bad_line';
type Checked = { ok: boolean; checkpoints: number; last: string | null; detail: string; problem: AnchorProblem };

/** Reads every line of the file and compares it with the log. Never writes. */
export function checkAnchorFile(db: DatabaseSync, path: string): Checked {
  const bad = (detail: string, checkpoints = 0, last: string | null = null, problem: AnchorProblem = 'bad_line'): Checked => ({ ok: false, checkpoints, last, detail, problem });
  let text: string;
  try {
    const st = statSync(path);
    if (!st.isFile()) return bad(`${path} is not a file`, 0, null, 'not_a_file');
    if (st.size > ANCHOR_MAX_BYTES) return bad(`${path} is larger than ${ANCHOR_MAX_BYTES / 1024 / 1024} MiB, which is too big to be a list of checkpoints`, 0, null, 'too_large');
    text = readFileSync(path, 'latin1');
  } catch (e) {
    const missing = (e as { code?: string }).code === 'ENOENT';
    return bad(missing ? `${path} does not exist` : `${path} cannot be read (${why(e)})`, 0, null, missing ? 'missing' : 'unreadable');
  }
  if (text === '') return { ok: true, checkpoints: 0, last: null, detail: 'the file is empty', problem: 'none' };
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
  return { ok: true, checkpoints: lines.length, last: lines[lines.length - 1]!, detail: `${lines.length} ${lines.length === 1 ? 'checkpoint matches' : 'checkpoints match'} the log`, problem: 'none' };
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
  const target = judgedPath(path);
  let fd: number;
  try { fd = openSync(target, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600); } catch (e) {
    const link = (e as { code?: string }).code === 'ELOOP';
    return report(false, before, false, link ? `a symbolic link appeared at ${path}; nothing was written` : `${path} cannot be opened for appending (${why(e)})`);
  }
  try {
    // Read the last line only now, so that another verify that appended meanwhile is seen.
    const last = lastLineOf(fd);
    let appended = false;
    if (last === 'bad') return report(false, before, false, `${path} changed while it was being read; run the verify again`);
    // A last line ahead of this head was checked against the log a moment ago, so it needs no second look; the same seq must carry the same hash.
    if (last !== null && last.seq === opts.head.seq && last.hash !== opts.head.hash) return report(false, before, false, `the last line of ${path} does not match the log at seq ${last.seq}`);
    if (last === null || last.seq < opts.head.seq) {
      writeSync(fd, `${opts.head.seq}:${opts.head.hash}\n`);
      appended = true;
    }
    const at = new Date(opts.now);
    futimesSync(fd, at, at);
    const count = before + (appended ? 1 : 0);
    const matches = `${count} ${count === 1 ? 'checkpoint matches' : 'checkpoints match'} the log`;
    return report(true, count, appended, appended ? `added the checkpoint for seq ${opts.head.seq}; ${matches}` : matches);
  } finally {
    closeSync(fd);
  }
}
