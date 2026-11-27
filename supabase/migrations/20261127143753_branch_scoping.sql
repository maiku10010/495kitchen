CREATE TABLE kitchen.branches (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,63}$' AND id <> 'all'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  active integer NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);
INSERT INTO kitchen.branches (id, name) VALUES ('main', 'Main branch');

ALTER TABLE kitchen.accounts
  ADD COLUMN access_role text NOT NULL DEFAULT 'admin' CHECK (access_role IN ('admin', 'branch'));
CREATE TABLE kitchen.branch_memberships (
  account_id integer NOT NULL REFERENCES kitchen.accounts(id) ON DELETE CASCADE,
  branch_id text NOT NULL REFERENCES kitchen.branches(id),
  PRIMARY KEY (account_id, branch_id)
);
CREATE INDEX branch_memberships_branch ON kitchen.branch_memberships(branch_id);
ALTER TABLE kitchen.branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen.branch_memberships ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON kitchen.branches, kitchen.branch_memberships FROM PUBLIC, anon, authenticated;

ALTER TABLE kitchen.items
  ADD COLUMN branch_id text NOT NULL DEFAULT 'main' REFERENCES kitchen.branches(id);
ALTER TABLE kitchen.items ALTER COLUMN branch_id DROP DEFAULT;
ALTER TABLE kitchen.orders
  ADD COLUMN branch_id text NOT NULL DEFAULT 'main' REFERENCES kitchen.branches(id);
ALTER TABLE kitchen.orders ALTER COLUMN branch_id DROP DEFAULT;
ALTER TABLE kitchen.movements
  ADD COLUMN branch_id text NOT NULL DEFAULT 'main' REFERENCES kitchen.branches(id);
ALTER TABLE kitchen.movements ALTER COLUMN branch_id DROP DEFAULT;
ALTER TABLE kitchen.staff
  ADD COLUMN branch_id text NOT NULL DEFAULT 'main' REFERENCES kitchen.branches(id);
ALTER TABLE kitchen.staff ALTER COLUMN branch_id DROP DEFAULT;
ALTER TABLE kitchen.shifts
  ADD COLUMN branch_id text NOT NULL DEFAULT 'main' REFERENCES kitchen.branches(id);
ALTER TABLE kitchen.shifts ALTER COLUMN branch_id DROP DEFAULT;
ALTER TABLE kitchen.activity
  ADD COLUMN branch_id text NOT NULL DEFAULT 'main' REFERENCES kitchen.branches(id);
ALTER TABLE kitchen.activity ALTER COLUMN branch_id DROP DEFAULT;
ALTER TABLE kitchen.activity ADD COLUMN actor text;

ALTER TABLE kitchen.items ADD UNIQUE (branch_id, id);
ALTER TABLE kitchen.orders ADD UNIQUE (branch_id, id);
ALTER TABLE kitchen.staff ADD UNIQUE (branch_id, id);
ALTER TABLE kitchen.orders ADD FOREIGN KEY (branch_id, item) REFERENCES kitchen.items(branch_id, id);
ALTER TABLE kitchen.movements
  ADD FOREIGN KEY (branch_id, item) REFERENCES kitchen.items(branch_id, id),
  ADD FOREIGN KEY (branch_id, purchase_order) REFERENCES kitchen.orders(branch_id, id);
ALTER TABLE kitchen.shifts ADD FOREIGN KEY (branch_id, staff) REFERENCES kitchen.staff(branch_id, id);

CREATE INDEX movements_branch_time ON kitchen.movements(branch_id, time DESC, id DESC);
CREATE INDEX shifts_branch_day ON kitchen.shifts(branch_id, day, start);
CREATE INDEX activity_branch_time ON kitchen.activity(branch_id, time DESC, id DESC);
CREATE INDEX activity_time ON kitchen.activity(time DESC, id DESC);
