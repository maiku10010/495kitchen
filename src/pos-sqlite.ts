import type { DatabaseSync } from "node:sqlite";

export function migratePos(db: DatabaseSync) {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS items_branch_id_unique ON items(branch_id, id);
    UPDATE movements SET quantity = quantity * 10000;
    ALTER TABLE movements ADD COLUMN pos_receipt TEXT;
    ALTER TABLE movements ADD COLUMN pos_line TEXT;
    ALTER TABLE movements ADD COLUMN pos_product TEXT;
    CREATE TABLE pos_products (
      id text PRIMARY KEY,
      name text NOT NULL,
      sku text NOT NULL UNIQUE,
      price integer CHECK (price >= 0),
      publish_pending integer NOT NULL DEFAULT 0 CHECK (publish_pending IN (0,1))
    );
    CREATE TABLE loyverse_product_mappings (
      product_id text PRIMARY KEY REFERENCES pos_products(id),
      loyverse_item_id text NOT NULL,
      variant_id text NOT NULL UNIQUE,
      sku text,
      multi_variant integer NOT NULL DEFAULT 0 CHECK (multi_variant IN (0,1))
    );
    CREATE TABLE pos_product_branches (
      product_id text NOT NULL REFERENCES pos_products(id),
      branch_id text NOT NULL REFERENCES branches(id),
      available integer NOT NULL DEFAULT 1 CHECK (available IN (0,1)),
      PRIMARY KEY (product_id, branch_id)
    );
    CREATE TABLE product_recipes (
      product_id text NOT NULL REFERENCES pos_products(id),
      branch_id text NOT NULL,
      ingredient_id integer NOT NULL,
      quantity integer NOT NULL CHECK (quantity > 0),
      PRIMARY KEY (product_id, branch_id, ingredient_id),
      FOREIGN KEY (product_id, branch_id) REFERENCES pos_product_branches(product_id, branch_id),
      FOREIGN KEY (branch_id, ingredient_id) REFERENCES items(branch_id, id)
    );
    CREATE INDEX product_recipes_ingredient ON product_recipes(branch_id, ingredient_id);
    CREATE TABLE loyverse_receipts (
      receipt_number text PRIMARY KEY,
      family text NOT NULL,
      branch_id text NOT NULL REFERENCES branches(id),
      updated_at text NOT NULL,
      payload text NOT NULL
    );
    CREATE INDEX loyverse_receipts_family ON loyverse_receipts(family);
    CREATE TABLE loyverse_receipt_lines (
      receipt_number text NOT NULL REFERENCES loyverse_receipts(receipt_number),
      line_id text NOT NULL,
      variant_key text NOT NULL,
      recipe_snapshot text NOT NULL,
      applied_quantity integer NOT NULL CHECK (applied_quantity >= 0),
      PRIMARY KEY (receipt_number, line_id)
    );
    CREATE TABLE loyverse_receipt_review (
      family text PRIMARY KEY,
      branch_id text NOT NULL REFERENCES branches(id),
      checked_at text NOT NULL,
      detail text NOT NULL
    );
    CREATE INDEX loyverse_receipt_review_checked ON loyverse_receipt_review(checked_at);
    CREATE TABLE loyverse_receipt_cursors (
      branch_id text PRIMARY KEY REFERENCES branches(id),
      store_id text NOT NULL,
      cursor_at text NOT NULL
    );
    PRAGMA user_version = 7;
  `);
}
