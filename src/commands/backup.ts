// `backup`: a consistent copy of the database, made with SQLite's own backup API and read back before it is called good.
import { closeSync, existsSync, openSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { backup, DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../core/audit.ts';
import { AcrmError } from '../core/errors.ts';
import { fileStamp, newFileTarget } from '../core/outpath.ts';
import type { CommandDef } from '../core/registry.ts';
import { auditedTables } from '../core/triggers.ts';
import type { Runtime } from '../core/types.ts';
import { cutText } from '../core/validate.ts';

interface Head { seq: number; hash: string }
interface Facts { user_version: number; head: Head | null; counts: Record<string, number> }
type BackupEffect = { kind: 'done'; bytes: number; facts: Facts } | { kind: 'failed'; message: string };

const codeOf = (e: unknown): string => (e as { code?: string }).code ?? (e instanceof Error ? cutText(e.message, 200) : String(e));
const SIBLINGS = ['-journal', '-wal', '-shm'] as const;
const sameHead = (a: Head | null, b: Head | null): boolean => a?.seq === b?.seq && a?.hash === b?.hash;

function factsOf(db: DatabaseSync): Facts {
  const user_version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const head = (db.prepare('SELECT seq, hash FROM audit_op ORDER BY seq DESC LIMIT 1').get() as Head | undefined) ?? null;
  const counts: Record<string, number> = {};
  for (const table of [...auditedTables(db), 'audit_op', 'audit_change']) counts[table] = (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
  return { user_version, head, counts };
}

/**
 * Copies the database to `path`. The source is a second, read-only connection held inside one read transaction, so the copy is the
 * database as of one moment even while other commands write. The copy is then opened and checked against that moment.
 * Never throws: a failure removes the partial file and comes back as a value for `end`.
 */
async function copyDatabase(rt: Runtime, path: string): Promise<BackupEffect> {
  const made: string[] = [];
  let source: DatabaseSync | null = null;
  try {
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (e) {
      if (codeOf(e) === 'EEXIST') return { kind: 'failed', message: `a file appeared at ${path} after the check; it was left as it is` };
      throw e;
    }
    made.push(path);
    // `begin` found no -journal, -wal or -shm next to the target; whatever exists now beyond these was made by this call or by someone else since.
    const before = SIBLINGS.filter((x) => existsSync(path + x));
    source = new DatabaseSync(rt.paths.dbPath, { readOnly: true });
    source.exec('PRAGMA busy_timeout = 5000');
    source.exec('BEGIN');
    const pinned = factsOf(source);
    try {
      await backup(source, path);
    } finally {
      for (const x of SIBLINGS) if (!before.includes(x)) made.push(path + x);
    }
    source.exec('COMMIT');
    source.close();
    source = null;
    // The copy was not opened by anyone yet, so it is read as it is: no -wal or -shm file appears next to it.
    const copy = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true });
    try {
      const facts = factsOf(copy);
      if (facts.user_version !== pinned.user_version) throw new Error(`the copy is at schema version ${facts.user_version}, the database at ${pinned.user_version}`);
      if (!sameHead(facts.head, pinned.head)) throw new Error('the copy ends at a different audit entry than the database did when the copy began');
      const different = Object.keys(pinned.counts).filter((t) => facts.counts[t] !== pinned.counts[t]);
      if (different.length > 0) throw new Error(`the copy has a different number of rows in ${different.join(', ')}`);
      const chain = verifyChain(copy);
      if (!chain.ok) throw new Error(`the copy fails the audit check: ${chain.problems[0]?.detail ?? 'unknown problem'}`);
      return { kind: 'done', bytes: statSync(path).size, facts };
    } finally {
      copy.close();
    }
  } catch (e) {
    try { source?.close(); } catch { /* already closed */ }
    // Only what this call made is removed. A removal that fails is named, so the person can do it.
    const stuck: string[] = [];
    for (const file of made) { try { rmSync(file, { force: true }); } catch { stuck.push(file); } }
    const left = stuck.length > 0 ? `; it could not be removed, delete ${stuck.join(' and ')} yourself` : '';
    return { kind: 'failed', message: `${codeOf(e)}${left}` };
  }
}

const backupCommand: CommandDef = {
  name: 'backup', kind: 'staged', role: 'admin', revertible: false,
  notRevertibleHint: 'backup changes no CRM record; to remove the file, delete it yourself',
  summary: 'Copy the whole database to a new file (mode 0600) with SQLite\'s backup API, then open the copy and check it: schema version, audit chain, newest audit entry and row counts. Holds every contact and email body, but no sign-in tokens. Returns path, bytes, user_version, head ({seq, hash}) and counts. It adds two operations to the log',
  args: {
    type: 'object', additionalProperties: false,
    properties: { out: { type: 'string', minLength: 1, maxLength: 4096, description: 'an absolute path for the new file, in a directory that exists, outside the acrm program directory and not directly in the home directory; default <home>/backups/backup-<time>.db. An existing file is never overwritten' } },
  },
  examples: ['acrm backup --as me', 'acrm backup --out /Volumes/disk/crm.db --as me'],
  stages: {
    begin(ctx, args: { out?: string }) {
      const path = newFileTarget(ctx.rt, args.out, { dir: ctx.rt.paths.backupsDir, name: `backup-${fileStamp(ctx.now)}.db` });
      const other = SIBLINGS.map((x) => path + x).find((p) => existsSync(p));
      if (other !== undefined) throw new AcrmError('conflict', `${other} already exists next to the target`, 'choose another file name for --out, or leave out --out');
      return { path };
    },
    effect: (rt, begun: { path: string }) => copyDatabase(rt, begun.path),
    end(_ctx, begun: { path: string }, effect: BackupEffect): ReturnType<NonNullable<CommandDef['stages']>['end']> {
      if (effect.kind === 'failed') {
        return {
          ok: false, summary: { status: 'failed' },
          error: new AcrmError('internal', `the backup to ${begun.path} failed: ${effect.message}`, `check that ${dirname(begun.path)} exists, has free space and can be written to, then run \`acrm backup\` again`),
        };
      }
      const { facts } = effect;
      return {
        ok: true,
        data: { path: begun.path, bytes: effect.bytes, user_version: facts.user_version, head: facts.head, counts: facts.counts },
        summary: { path: begun.path, seq: facts.head?.seq ?? null },
      };
    },
  },
};

export const backupCommands: CommandDef[] = [backupCommand];
