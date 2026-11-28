CREATE TABLE kitchen.schedule_closures (
  branch_id text NOT NULL REFERENCES kitchen.branches(id),
  day text NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 160),
  PRIMARY KEY (branch_id, day)
);
