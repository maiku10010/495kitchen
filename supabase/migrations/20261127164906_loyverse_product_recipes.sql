SELECT pg_advisory_xact_lock(495, 1);

-- Stock movements are now millionths of the stocking unit. Order and minimum quantities remain hundredths.
ALTER TABLE kitchen.movements ALTER COLUMN quantity TYPE bigint USING (quantity::bigint * 10000);
ALTER TABLE kitchen.movements ADD COLUMN pos_receipt text, ADD COLUMN pos_line text, ADD COLUMN pos_product text;

CREATE TABLE kitchen.pos_products (
  id text PRIMARY KEY,
  name text NOT NULL,
  sku text NOT NULL UNIQUE,
  price integer CHECK (price >= 0),
  publish_pending integer NOT NULL DEFAULT 0 CHECK (publish_pending IN (0,1))
);
CREATE TABLE kitchen.loyverse_product_mappings (
  product_id text PRIMARY KEY REFERENCES kitchen.pos_products(id),
  loyverse_item_id text NOT NULL,
  variant_id text NOT NULL UNIQUE,
  sku text,
  multi_variant integer NOT NULL DEFAULT 0 CHECK (multi_variant IN (0,1))
);
CREATE TABLE kitchen.pos_product_branches (
  product_id text NOT NULL REFERENCES kitchen.pos_products(id),
  branch_id text NOT NULL REFERENCES kitchen.branches(id),
  available integer NOT NULL DEFAULT 1 CHECK (available IN (0,1)),
  PRIMARY KEY (product_id, branch_id)
);
CREATE TABLE kitchen.product_recipes (
  product_id text NOT NULL REFERENCES kitchen.pos_products(id),
  branch_id text NOT NULL,
  ingredient_id integer NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (product_id, branch_id, ingredient_id),
  FOREIGN KEY (product_id, branch_id) REFERENCES kitchen.pos_product_branches(product_id, branch_id),
  FOREIGN KEY (branch_id, ingredient_id) REFERENCES kitchen.items(branch_id, id)
);
CREATE INDEX product_recipes_ingredient ON kitchen.product_recipes(branch_id, ingredient_id);
CREATE TABLE kitchen.loyverse_receipts (
  receipt_number text PRIMARY KEY,
  family text NOT NULL,
  branch_id text NOT NULL REFERENCES kitchen.branches(id),
  updated_at text NOT NULL,
  payload text NOT NULL
);
CREATE INDEX loyverse_receipts_family ON kitchen.loyverse_receipts(family);
CREATE TABLE kitchen.loyverse_receipt_lines (
  receipt_number text NOT NULL REFERENCES kitchen.loyverse_receipts(receipt_number),
  line_id text NOT NULL,
  variant_key text NOT NULL,
  recipe_snapshot text NOT NULL,
  applied_quantity integer NOT NULL CHECK (applied_quantity >= 0),
  PRIMARY KEY (receipt_number, line_id)
);
CREATE TABLE kitchen.loyverse_receipt_review (
  family text PRIMARY KEY,
  branch_id text NOT NULL REFERENCES kitchen.branches(id),
  checked_at text NOT NULL,
  detail text NOT NULL
);
CREATE INDEX loyverse_receipt_review_checked ON kitchen.loyverse_receipt_review(checked_at);
CREATE TABLE kitchen.loyverse_receipt_cursors (
  branch_id text PRIMARY KEY REFERENCES kitchen.branches(id),
  store_id text NOT NULL,
  cursor_at text NOT NULL
);

ALTER TABLE kitchen.pos_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.loyverse_product_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.pos_product_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.product_recipes ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.loyverse_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.loyverse_receipt_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.loyverse_receipt_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.loyverse_receipt_cursors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON kitchen.pos_products, kitchen.loyverse_product_mappings, kitchen.pos_product_branches, kitchen.product_recipes, kitchen.loyverse_receipts, kitchen.loyverse_receipt_lines, kitchen.loyverse_receipt_review, kitchen.loyverse_receipt_cursors FROM PUBLIC, anon, authenticated;

-- Archived menu records seed the catalog without inventing prices or quantities.
INSERT INTO kitchen.pos_products (id, name, sku)
SELECT 'menu-' || n, name, '495-MENU-' || LPAD(n::text, 3, '0')
FROM (SELECT name, ROW_NUMBER() OVER (ORDER BY name COLLATE "C") AS n
      FROM kitchen.items WHERE is_ingredient = 0 GROUP BY name) menu
WHERE LENGTH(name) <= 64;

INSERT INTO kitchen.pos_product_branches (product_id, branch_id)
SELECT DISTINCT product.id, item.branch_id
FROM kitchen.pos_products product
JOIN kitchen.items item ON item.name = product.name AND item.is_ingredient = 0;
