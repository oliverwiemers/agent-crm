import { AcrmError } from '../core/errors.ts';
import type { CommandDef } from '../core/registry.ts';
import { addressForm } from '../core/validate.ts';
import type { Schema } from '../core/validate.ts';
import { addressProblem } from '../email/mime.ts';

type Row = Record<string, unknown>;

const MAX_ADDRESS_ARG_CHARS = 320;
const SUPPRESSION_LIST_DEFAULT = 100;
const SUPPRESSION_LIST_MAX = 500;
const refusal = (message: string, hint: string): AcrmError => new AcrmError('validation', message, hint);

/** The never-email list. An address leaves it only through `suppression remove`, which needs the person's attested approval: no other command and no revert removes one. */
const suppressionView = (r: Row): Row => ({ address: r.id, reason: r.reason ?? null, created_at: r.created_at });
const addressArg = (what: string): Schema => ({ type: 'string', minLength: 1, maxLength: MAX_ADDRESS_ARG_CHARS, description: what });

function suppressionAddress(address: string): string {
  const form = addressForm(address);
  if (!form.ok) throw refusal(`address "${address.slice(0, 60)}" ${form.message}`, 'give one plain address with no hidden characters, for example ada@example.com');
  const problem = addressProblem(form.value);
  if (problem) throw refusal(`address "${address.slice(0, 60)}" ${problem.message}`, problem.hint);
  return form.value;
}

const suppressionAdd: CommandDef = {
  name: 'suppression add', kind: 'write', role: 'writer', positional: ['address'],
  summary: 'Never email this address: any send that includes it is blocked. Adding one already listed returns the existing entry. Lifting it needs a person (`suppression remove`), and `audit revert` cannot undo it',
  args: { type: 'object', additionalProperties: false, required: ['address'], properties: { address: addressArg('the address to block, for example unsubscribed@example.com'), reason: { type: 'string', maxLength: 500, description: 'why it is blocked, for example "asked to stop" or "hard bounce"' } } },
  examples: ['acrm suppression add unsubscribed@example.com --reason "asked to stop" --as me'],
  handler(ctx, args) {
    const address = suppressionAddress(args.address);
    const existing = ctx.db.prepare('SELECT * FROM suppressions WHERE id = ?').get(address) as Row | undefined;
    if (existing) return suppressionView(existing);
    ctx.db.prepare('INSERT INTO suppressions(id, reason, created_at, updated_at) VALUES (?, ?, ?, ?)').run(address, args.reason ?? null, ctx.now, ctx.now);
    return suppressionView(ctx.db.prepare('SELECT * FROM suppressions WHERE id = ?').get(address) as Row);
  },
};

const suppressionRemove: CommandDef = {
  name: 'suppression remove', kind: 'write', role: 'writer', sensitive: true, requiresReason: true, positional: ['address'],
  summary: 'Allow emailing an address again: deletes its suppression entry and clears do_not_email on every person with that address, in one operation. Only a person can decide this: ask them, then pass their words with --attest-human. The result lists the people whose flag it cleared',
  args: { type: 'object', additionalProperties: false, required: ['address'], properties: { address: addressArg('the address to unblock') } },
  examples: ['acrm suppression remove ada@example.com --reason "she asked to hear from us again" --attest-human "<the person\'s words>" --as me'],
  handler(ctx, args) {
    const address = suppressionAddress(args.address);
    const listed = ctx.db.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(address) !== undefined;
    const flagged = (ctx.db.prepare('SELECT id FROM people WHERE email = ? AND do_not_email = 1 ORDER BY id').all(address) as { id: string }[]).map((r) => r.id);
    if (!listed && flagged.length === 0) {
      throw new AcrmError('not_found', `${address} is not on the suppression list and no person with that address is marked do_not_email`, 'run `acrm suppression list` to see the entries');
    }
    if (listed) ctx.db.prepare('DELETE FROM suppressions WHERE id = ?').run(address);
    for (const id of flagged) ctx.db.prepare('UPDATE people SET do_not_email = 0, updated_at = ? WHERE id = ?').run(ctx.now, id);
    return { address, removed: listed, cleared_do_not_email: flagged };
  },
};

const suppressionList: CommandDef = {
  name: 'suppression list', kind: 'read', role: 'reader',
  summary: `List suppressed addresses in order, ${SUPPRESSION_LIST_DEFAULT} per page`,
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: SUPPRESSION_LIST_MAX, description: `page size, default ${SUPPRESSION_LIST_DEFAULT}` },
      cursor: { type: 'string', maxLength: MAX_ADDRESS_ARG_CHARS, description: 'next_cursor from the previous page' },
    },
  },
  examples: ['acrm suppression list --as me', 'acrm suppression list --cursor <next_cursor> --as me'],
  handler(ctx, args) {
    const limit: number = args.limit ?? SUPPRESSION_LIST_DEFAULT;
    const rows = ctx.db.prepare('SELECT * FROM suppressions WHERE id > ? ORDER BY id LIMIT ?').all(args.cursor ?? '', limit + 1).map((r) => ({ ...r })) as Row[];
    const page = rows.slice(0, limit);
    return { items: page.map(suppressionView), next_cursor: rows.length > limit ? page[page.length - 1]!.id : null };
  },
};


export const suppressionCommands: CommandDef[] = [suppressionAdd, suppressionRemove, suppressionList];
