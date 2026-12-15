import type { Migration } from '../migrations.ts';

// A price list (products) and line items on deals. A line item keeps its own name and unit price (taken from the product when
// added), so a later price change does not rewrite a deal; while a deal has line items, its amount is their sum.
const SCHEMA_SQL = `
CREATE TABLE products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sku TEXT UNIQUE,
  price REAL NOT NULL CHECK (price >= 0),
  currency TEXT NOT NULL,
  unit TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE line_items (
  id TEXT PRIMARY KEY,
  deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE RESTRICT,
  product_id TEXT REFERENCES products(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  quantity REAL NOT NULL CHECK (quantity > 0),
  unit_price REAL NOT NULL CHECK (unit_price >= 0),
  discount_percent REAL NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX line_items_deal ON line_items(deal_id);
CREATE INDEX line_items_product ON line_items(product_id);
`;

export const products: Migration = {
  version: 16,
  name: 'products',
  steps: [{ kind: 'schema', sql: SCHEMA_SQL }],
};
