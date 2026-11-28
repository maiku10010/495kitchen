ALTER TABLE kitchen.accounts
  ADD COLUMN staff_id integer UNIQUE REFERENCES kitchen.staff(id) ON DELETE RESTRICT,
  ADD COLUMN must_change_password integer NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
  ADD CONSTRAINT staff_accounts_are_branch_accounts CHECK (staff_id IS NULL OR access_role = 'branch');
