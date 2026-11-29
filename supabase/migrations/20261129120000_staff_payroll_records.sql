CREATE TABLE kitchen.staff_payroll_records (
  staff_id integer PRIMARY KEY REFERENCES kitchen.staff(id) ON DELETE RESTRICT,
  payload text NOT NULL
);

REVOKE ALL ON kitchen.staff_payroll_records FROM PUBLIC, anon, authenticated;
