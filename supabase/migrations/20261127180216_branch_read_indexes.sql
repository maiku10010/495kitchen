SET LOCAL lock_timeout = '2s';
CREATE INDEX movements_branch_item_quantity ON kitchen.movements (branch_id, item) INCLUDE (quantity);
CREATE INDEX movements_time_id ON kitchen.movements (time DESC, id DESC);
CREATE INDEX orders_pending_branch ON kitchen.orders (branch_id) WHERE status = 'Pending approval';
CREATE INDEX shifts_day_start ON kitchen.shifts (day, start, staff, id);
