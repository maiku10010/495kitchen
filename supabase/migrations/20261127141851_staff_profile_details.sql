ALTER TABLE kitchen.staff
  ADD COLUMN salary integer CHECK (salary BETWEEN 0 AND 1000000000),
  ADD COLUMN team text CHECK (length(btrim(team)) BETWEEN 1 AND 80);
