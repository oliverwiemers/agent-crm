// Products and line items: a price list, and the lines of a deal (a product, or a free line, with quantity, unit price and
// discount). While a deal has line items its amount is their sum, kept in the same operation as every change to them.
import type { DatabaseSync } from 'node:sqlite';
import { AcrmError } from '../core/errors.ts';
import type { CommandDef, HandlerCtx } from '../core/registry.ts';
import { line } from '../core/hint.ts';
import { crudCommands, deleteRow, requireRow, updateRow, upsertCommand } from './entities.ts';
import type { EntitySpec } from './entities.ts';
import { getPolicy } from './policy.ts';

type Row = Record<string, unknown>;

/** Four places keep every currency's minor units and drop float noise (0.1 + 0.2 is 0.3). */
const money = (n: number): number => Math.round(n * 10000) / 10000;
const lineTotal = (r: Row): number => money(Number(r.quantity) * Number(r.unit_price) * (100 - Number(r.discount_percent)) / 100);

export const productSpec: EntitySpec = {
  name: 'product', table: 'products', idPrefix: 'prod', searchField: 'name',
  addExample: '--name "Seat licence" --sku SEAT-1 --price 49 --unit month',
  fields: [
    { name: 'name', type: 'string', required: true },
    { name: 'sku', type: 'string', unique: true, filter: true, maxLength: 100, pattern: '^\\S+$', description: 'your code for it, unique, no spaces; `product upsert` matches on it' },
    { name: 'price', type: 'number', required: true, minimum: 0, description: 'the list price of one unit, in currency' },
    { name: 'currency', type: 'string', pattern: '^[A-Z]{3}$', description: 'three upper-case letters; the deals.default_currency policy by default' },
    { name: 'unit', type: 'string', maxLength: 40, description: 'what one is, such as seat, month or hour' },
    { name: 'active', type: 'boolean', filter: true, description: 'false keeps it on old deals but marks it as no longer sold; true by default' },
    { name: 'description', type: 'string', maxLength: 2000 },
    { name: 'tags', type: 'tags' },
  ],
  beforeWrite(ctx, existing, values) {
    if (existing === undefined && values.currency === undefined) return { ...values, currency: getPolicy<string>(ctx.db, 'deals.default_currency') };
    return values;
  },
};

/** The deal's line items, with each line's total and the sum per deal. */
export function lineItemsOf(db: DatabaseSync, dealId: string, cap: number): Row {
  const all = (db.prepare('SELECT * FROM line_items WHERE deal_id = ? ORDER BY created_at, id').all(dealId) as Row[]).map((r) => ({ ...r }));
  const items = all.slice(0, cap).map((r) => ({ id: r.id, product_id: r.product_id, name: r.name, quantity: r.quantity, unit_price: r.unit_price, discount_percent: r.discount_percent, total: lineTotal(r) }));
  return { items, total: all.length, truncated: all.length > items.length, sum: money(all.reduce((s, r) => s + lineTotal(r), 0)) };
}

/** Sets the deal's amount to the sum of its line items; a deal with none keeps the amount it has. */
function settle(ctx: HandlerCtx, dealId: string): void {
  const rows = (ctx.db.prepare('SELECT quantity, unit_price, discount_percent FROM line_items WHERE deal_id = ?').all(dealId) as Row[]);
  if (rows.length === 0) return;
  updateRow(ctx, 'deals', dealId, { amount: money(rows.reduce((s, r) => s + lineTotal(r), 0)) });
}

/** For `deal update`: a deal with line items takes its amount from them and keeps their currency. */
export function checkDealAgainstItems(db: DatabaseSync, existing: Row, values: Row): void {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM line_items WHERE deal_id = ?').get(String(existing.id)) as { n: number }).n;
  if (n === 0) return;
  const hint = `change its line items instead: \`${line('item list', `--deal-id ${String(existing.id)}`)}\`, then \`item update\` or \`item delete\``;
  if (values.amount !== undefined && values.amount !== existing.amount) throw new AcrmError('validation', `the deal has ${n} line item(s), so its amount is their sum`, hint);
  if (values.currency !== undefined && values.currency !== existing.currency) throw new AcrmError('validation', `the deal has ${n} line item(s) priced in ${String(existing.currency)}`, hint);
}

export const itemSpec: EntitySpec = {
  name: 'item', table: 'line_items', idPrefix: 'item', searchField: 'name',
  addExample: '--deal-id deal_<id> --product-id prod_<id> --quantity 20 --discount-percent 10',
  fields: [
    { name: 'deal_id', type: 'string', ref: 'deals', required: true, filter: true, maxLength: 100, description: 'the deal the line is on; it stays there' },
    { name: 'product_id', type: 'string', ref: 'products', filter: true, maxLength: 100, description: 'the product; the line takes its name and price unless given' },
    { name: 'name', type: 'string', maxLength: 500, description: 'what is sold; the product\'s name by default, needed for a line without a product' },
    { name: 'quantity', type: 'number', minimum: 0, description: 'how many, more than 0; 1 by default' },
    { name: 'unit_price', type: 'number', minimum: 0, description: 'the price of one in the deal\'s currency; the product\'s price by default (when the product is priced in the deal\'s currency)' },
    { name: 'discount_percent', type: 'number', minimum: 0, description: 'from 0 to 100; 0 by default' },
  ],
  beforeWrite(ctx, existing, values) {
    const out = { ...values };
    if (existing !== undefined && out.deal_id !== undefined && out.deal_id !== existing.deal_id) {
      throw new AcrmError('validation', 'a line item stays on its deal', 'delete it and add it to the other deal');
    }
    if (typeof out.quantity === 'number' && out.quantity <= 0) throw new AcrmError('validation', 'quantity must be more than 0', 'delete the line to remove it');
    if (typeof out.discount_percent === 'number' && out.discount_percent > 100) throw new AcrmError('validation', 'discount_percent goes from 0 to 100', 'give a percentage such as 10');
    if (existing === undefined) {
      const deal = requireRow(ctx.db, 'deals', String(out.deal_id));
      const product = typeof out.product_id === 'string' ? requireRow(ctx.db, 'products', out.product_id) : undefined;
      if (out.name === undefined) {
        if (product === undefined) throw new AcrmError('validation', 'a line without a product needs a name', 'give --name, or --product-id to take the product\'s');
        out.name = product.name;
      }
      if (out.unit_price === undefined) {
        if (product === undefined) throw new AcrmError('validation', 'a line without a product needs a unit_price', 'give --unit-price in the deal\'s currency');
        if (product.currency !== deal.currency) {
          throw new AcrmError('validation', `the product is priced in ${String(product.currency)} and the deal is in ${String(deal.currency)}`, `give --unit-price in ${String(deal.currency)}`);
        }
        out.unit_price = product.price;
      }
      if (out.quantity === undefined) out.quantity = 1;
      if (out.discount_percent === undefined) out.discount_percent = 0;
    }
    return out;
  },
  afterWrite(ctx, row) { settle(ctx, String(row.deal_id)); },
  show: (_db, row) => ({ ...row, total: lineTotal(row) }),
};

const [itemAdd, itemGet, itemList, itemUpdate] = crudCommands(itemSpec).map((c): CommandDef => ({
  ...c, summary: c.name === 'item add'
    ? 'Add a line item to a deal: a product (its name and price unless given) or a free line with --name and --unit-price, with --quantity and --discount-percent. The deal\'s amount becomes the sum of its line items, in the same operation'
    : c.name === 'item update' ? 'Change a line item\'s quantity, unit price, discount, name or product; the deal\'s amount follows' : c.summary,
})) as [CommandDef, CommandDef, CommandDef, CommandDef];

const itemDelete: CommandDef = {
  name: 'item delete', kind: 'write', role: 'writer', positional: ['id'],
  summary: 'Delete a line item; the deal\'s amount becomes the sum of the lines left (with none left, it keeps the amount it has)',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 100 } } },
  examples: ['acrm item delete item_<id> --as me'],
  handler(ctx, args) {
    const row = requireRow(ctx.db, 'line_items', args.id);
    const done = deleteRow(ctx, 'line_items', args.id, false);
    settle(ctx, String(row.deal_id));
    return { id: args.id, ...done, deal_id: row.deal_id, deal_amount: (requireRow(ctx.db, 'deals', String(row.deal_id)).amount ?? null) };
  },
};

export const productCommands: CommandDef[] = [...crudCommands(productSpec), upsertCommand(productSpec, 'sku'), itemAdd, itemGet, itemList, itemUpdate, itemDelete];
