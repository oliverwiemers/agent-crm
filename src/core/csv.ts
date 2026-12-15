// CSV in and out: a parser for what spreadsheets write (RFC 4180 quoting, a comma, semicolon or tab separator, CRLF, a byte-order mark), the rows
// of a file turned into batch entries for one command, and cells written so a spreadsheet never runs them as formulas.
import { AcrmError } from './errors.ts';
import type { Schema } from './validate.ts';
import { cutText } from './validate.ts';

export interface Csv { header: string[]; rows: string[][] }

const SEPARATORS = [',', ';', '\t'] as const;

/** The separator of the first line: whichever of comma, semicolon and tab occurs most outside quotes (a comma when none does). */
function separatorOf(text: string): string {
  const counts = new Map<string, number>(SEPARATORS.map((s) => [s, 0]));
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch)! + 1);
  }
  let best = ',';
  for (const s of SEPARATORS) if (counts.get(s)! > counts.get(best)!) best = s;
  return best;
}

/** Parses CSV text into a header and rows. Blank lines are skipped. An unclosed quote, or a row with more cells than the header, is a validation error naming the line. */
export function parseCsv(input: string): Csv {
  const text = input.startsWith('﻿') ? input.slice(1) : input;
  const sep = separatorOf(text);
  const records: { cells: string[]; line: number }[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let startLine = 1;
  const endCell = (): void => { cells.push(cell); cell = ''; };
  const endRecord = (): void => {
    endCell();
    if (cells.some((c) => c.trim() !== '')) records.push({ cells, line: startLine });
    cells = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') { quoted = true; continue; }
    if (ch === sep) { endCell(); continue; }
    if (ch === '\r' && text[i + 1] === '\n') continue;
    if (ch === '\n' || ch === '\r') { endRecord(); line++; startLine = line; continue; }
    cell += ch;
  }
  if (quoted) throw new AcrmError('validation', `the CSV has a quote opened on line ${startLine} that never closes`, 'close every quoted cell with a second "; a quote inside a cell is written as ""');
  endRecord();
  if (records.length === 0) throw new AcrmError('validation', 'the CSV is empty', 'give a header line with the column names, then one line per record');
  const header = records[0]!.cells.map((h) => h.trim());
  const rows: string[][] = [];
  for (const r of records.slice(1)) {
    if (r.cells.length > header.length) {
      throw new AcrmError('validation', `line ${r.line} of the CSV has ${r.cells.length} cells and the header ${header.length}`, `check the quoting on line ${r.line}: a cell holding the separator "${sep === '\t' ? '\\t' : sep}" must be in double quotes`);
    }
    rows.push(r.cells);
  }
  return { header, rows };
}

/** A cell a spreadsheet would run as a formula (=, +, -, @, or a tab or carriage return first) gets a leading apostrophe; reading strips it again. */
const FORMULA_START = /^[=+\-@\t\r]/;
export function csvCell(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) text = '';
  else if (typeof value === 'string') text = FORMULA_START.test(value) ? `'${value}` : value;
  else if (Array.isArray(value)) return csvCell(value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join('; '));
  else if (typeof value === 'object') return csvCell(JSON.stringify(value));
  else text = String(value);
  return /[",;\t\r\n]/.test(text) || text !== text.trim() ? `"${text.replaceAll('"', '""')}"` : text;
}
export const csvLine = (cells: unknown[]): string => `${cells.map(csvCell).join(',')}\r\n`;

/** The argument a header names: the `columns` mapping first (null skips the column), else the header lower-cased with spaces and hyphens as underscores. */
function argOf(header: string, columns: Record<string, string | null>): string | null {
  if (Object.hasOwn(columns, header)) return columns[header] ?? null;
  const trimmed = header.trim();
  if (/^custom\./i.test(trimmed)) return `custom.${trimmed.slice(7).trim()}`;
  return trimmed.toLowerCase().replace(/[\s-]+/g, '_');
}

/** Columns `csv export` writes that only the CRM sets: an import whose command does not take one skips it, so an exported file can go back in. */
const SHOWN_ONLY = new Set(['id', 'created_at', 'updated_at', 'closed_at', 'completed_at', 'next_task_id', 'person_name', 'deal_title', 'other_person_name', 'created_by_agent']);

const unguard = (cell: string): string => (/^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell);

/** A cell as the argument's type: a list split at semicolons, a number or boolean when it reads as one (else left as text, for validation to report). */
function typed(cell: string, schema: Schema): unknown {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('array')) return cell.split(';').map((s) => s.trim()).filter((s) => s !== '');
  if (types.includes('integer') || types.includes('number')) {
    const n = Number(cell.trim().replace(/^\+/, ''));
    return cell.trim() !== '' && Number.isFinite(n) ? n : cell;
  }
  if (types.includes('boolean')) {
    const v = cell.trim().toLowerCase();
    if (['true', 'yes', '1', 'ja', 'x'].includes(v)) return true;
    if (['false', 'no', '0', 'nein'].includes(v)) return false;
    return cell;
  }
  return cell;
}

/**
 * The batch entries a CSV makes: one `run` entry per row, its arguments from the columns. A column is an argument of the command (header lower-cased,
 * spaces and hyphens as underscores, or as `columns` maps it), or `custom.<key>`; an empty cell is left out. A column the command does not take is
 * refused before anything runs, naming the columns it does take.
 */
export function csvEntries(run: string, argsSchema: Schema, text: string, columns: Record<string, string | null> = {}): { command: string; args: Record<string, unknown> }[] {
  const { header, rows } = parseCsv(text);
  const properties = argsSchema.properties ?? {};
  const args = header.map((h) => {
    const arg = argOf(h, columns);
    return arg !== null && !Object.hasOwn(columns, h) && SHOWN_ONLY.has(arg) && properties[arg] === undefined ? null : arg;
  });
  const seen = new Set<string>();
  header.forEach((h, i) => {
    const arg = args[i];
    if (arg === null || arg === undefined) return;
    if (seen.has(arg)) throw new AcrmError('validation', `two columns give ${arg}`, `skip one of them with --columns '{"${cutText(h, 40)}":null}'`);
    seen.add(arg);
    if (arg.startsWith('custom.')) {
      if (properties.custom === undefined) throw new AcrmError('validation', `the column "${cutText(h, 40)}" is a custom field, and ${run} takes no custom fields`, `skip it with --columns '{"${cutText(h, 40)}":null}'`);
      if (arg === 'custom.') throw new AcrmError('validation', `the column "${cutText(h, 40)}" names no custom key`, 'name it custom.<key>, such as custom.lead_source');
      return;
    }
    if (properties[arg] === undefined || arg === 'custom') {
      const accepted = Object.keys(properties).filter((k) => k !== 'custom' && k !== 'id').join(', ');
      throw new AcrmError('validation', `the column "${cutText(h, 40)}" is not an argument of ${run}`,
        `name the columns ${accepted}${properties.custom ? ', or custom.<key>' : ''}; map a column with --columns '{"${cutText(h, 40)}":"<argument>"}' or skip it with --columns '{"${cutText(h, 40)}":null}'`);
    }
  });
  return rows.map((row) => {
    const entryArgs: Record<string, unknown> = {};
    header.forEach((_h, i) => {
      const arg = args[i];
      const cell = unguard(row[i] ?? '');
      if (arg === null || arg === undefined || cell.trim() === '') return;
      if (arg.startsWith('custom.')) {
        const custom = (entryArgs.custom ??= {}) as Record<string, unknown>;
        Object.defineProperty(custom, arg.slice(7), { value: cell, enumerable: true, writable: true, configurable: true });
        return;
      }
      entryArgs[arg] = typed(cell, properties[arg]!);
    });
    return { command: run, args: entryArgs };
  });
}
