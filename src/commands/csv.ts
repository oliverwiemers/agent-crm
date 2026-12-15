// `csv export`: the records of one entity as a CSV file a spreadsheet opens, filtered like its `list`. Importing a CSV is `batch --run`.
import { closeSync, openSync, rmSync, writeSync } from 'node:fs';
import { AcrmError } from '../core/errors.ts';
import { csvLine } from '../core/csv.ts';
import { fileStamp, newFileTarget } from '../core/outpath.ts';
import type { CommandDef } from '../core/registry.ts';
import { cutText, validate } from '../core/validate.ts';
import { validationError } from '../core/pipeline.ts';

type Row = Record<string, unknown>;

const ENTITIES = ['person', 'company', 'deal', 'activity', 'task', 'stakeholder', 'relation', 'product', 'item'];
const PAGE = 500;
const MAX_ROWS = 100_000;
/** Columns an import would not take back, left out so a file can go round: when it was made and changed is the CRM's to say. */
const LEFT_OUT = new Set(['created_at', 'updated_at']);

const codeOf = (e: unknown): string => (e as { code?: string }).code ?? 'unknown error';

const exportCsv: CommandDef = {
  name: 'csv export', kind: 'read', role: 'reader',
  summary: `Write the records of one entity (person, company, deal, activity, task, stakeholder, relation, product, item) to a CSV file a spreadsheet opens, file mode 0600: one column per field, tags joined with "; ", each custom key a custom.<key> column. --filter takes the same filters as that entity's list. A cell that starts like a formula (=, +, -, @) gets a leading apostrophe, so a spreadsheet never runs it; importing strips it. At most ${MAX_ROWS} rows. To import, \`acrm batch --file people.csv --run "person upsert"\`. Returns the path, the columns and the row count`,
  args: {
    type: 'object', additionalProperties: false, required: ['entity'],
    properties: {
      entity: { type: 'string', enum: ENTITIES, description: 'which records: person, company, deal, activity, task, stakeholder, relation, product or item' },
      filter: { type: 'object', description: 'the arguments of `<entity> list` that pick the rows, such as {"tags_any":["vip"]} or {"stage":"proposal"}; all rows when left out' },
      out: { type: 'string', minLength: 1, maxLength: 4096, description: 'an absolute path for the new file, in a directory that exists, outside the acrm program directory and not directly in the home directory; default <home>/exports/<entity>-<time>.csv' },
    },
  },
  examples: ['acrm csv export --entity person --as me', `acrm csv export --entity deal --filter '{"stage":"proposal"}' --out /home/me/proposals.csv --as me`],
  handler(ctx, args) {
    const entity = String(args.entity);
    const list = ctx.registry.get(`${entity} list`)!;
    const filter = (args.filter ?? {}) as Row;
    for (const key of ['limit', 'cursor']) if (filter[key] !== undefined) throw new AcrmError('validation', `the filter cannot hold ${key}`, 'the export pages through every matching row itself; leave it out');
    const checked = validate(list.args, { ...filter, limit: PAGE });
    if (!checked.ok) throw validationError(list, checked.errors);

    // Every page first, so a bad cursor or a refused filter leaves no file behind; the columns are every key any row has, custom keys flattened.
    const rows: Row[] = [];
    let cursor: string | null = null;
    do {
      const page = list.handler!(ctx, { ...(checked.value as Row), ...(cursor === null ? {} : { cursor }) }) as { items: Row[]; next_cursor: string | null };
      rows.push(...page.items);
      if (rows.length > MAX_ROWS) throw new AcrmError('validation', `more than ${MAX_ROWS} ${entity} records match`, 'narrow it with --filter, for example by tag or by created_since, and export in parts');
      cursor = page.next_cursor;
    } while (cursor !== null);
    const columns: string[] = [];
    const add = (c: string): void => { if (!columns.includes(c) && !LEFT_OUT.has(c)) columns.push(c); };
    for (const row of rows) for (const [k, v] of Object.entries(row)) {
      if (k === 'custom' && typeof v === 'object' && v !== null) for (const key of Object.keys(v)) add(`custom.${key}`);
      else if (k !== 'custom') add(k);
    }
    if (columns.length === 0) columns.push('id');

    const path = newFileTarget(ctx.rt, args.out, { dir: ctx.rt.paths.exportsDir, name: `${entity}-${fileStamp(ctx.now)}.csv` });
    let fd: number;
    try { fd = openSync(path, 'wx', 0o600); } catch (e) {
      const code = codeOf(e);
      if (code === 'EEXIST') throw new AcrmError('conflict', `${path} already exists`, 'choose a path that does not exist yet, or leave out --out');
      throw new AcrmError('validation', `${path} cannot be created (${code})`, 'give an absolute path in a directory that exists and that you can write to');
    }
    try {
      writeSync(fd, csvLine(columns));
      for (const row of rows) {
        const custom = (row.custom ?? {}) as Row;
        writeSync(fd, csvLine(columns.map((c) => (c.startsWith('custom.') ? custom[c.slice(7)] : row[c]))));
      }
      closeSync(fd);
    } catch (e) {
      try { closeSync(fd); } catch { /* already closed */ }
      rmSync(path, { force: true });
      throw new AcrmError('internal', `could not write ${cutText(path, 200)}: ${codeOf(e)}`, 'check the free space and the permissions of that directory');
    }
    return { path, entity, columns, rows: rows.length };
  },
};

export const csvCommands: CommandDef[] = [exportCsv];
