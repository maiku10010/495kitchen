import { randomUUID } from "node:crypto";
import { maskedPayroll, openStaffRecord, privateIdentifiers, sealStaffRecord, type StaffRecord } from "./staff-records.js";
import { AttendanceCsvError, previewAttendanceCsv } from "./attendance-csv.js";
import { branchAccess, validBranchId, type Branch } from "./branches.js";
import { createLoyverseClient, LoyverseError, salesPeriod } from "./loyverse.js";
import { orderReport, reportExport, salesReportExport } from "./reports.js";
import { PosError } from "./pos-catalog.js";
import type { Store, SQLInputValue } from "./store.js";
import { Router, type ErrorRequestHandler, type Request, type Response } from "express";

class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function text(value: unknown, label: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ApiError(400, `${label} must contain 1 to ${max} characters.`);
  }
  return value.trim();
}

function id(value: unknown) {
  const number = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    throw new ApiError(400, "A positive integer ID is required.");
  }
  return number;
}

function decimal(value: unknown, label: string, minimum = 0, maximum = 100000) {
  if (typeof value !== "number" || value < minimum || value > maximum || !/^\d+(\.\d{1,2})?$/.test(String(value))) {
    throw new ApiError(400, `${label} must be between ${minimum} and ${maximum} with up to two decimal places.`);
  }
  return Math.round(value * 100);
}

function requestBody(req: Request): Record<string, unknown> {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    throw new ApiError(400, "A JSON object is required.");
  }
  return req.body;
}

type Order = { id: number; item: number; quantity: number; received: number; status: string };
type Shift = { staff: number; day: string; start: string; end: string };
type BranchScope = { id: string; branches: Branch[]; accessibleBranches: Branch[]; isAdmin: boolean };

function scope(res: Response): BranchScope {
  return res.locals.branchScope;
}

function branchWhere(branch: string, column = "branch_id") {
  return branch === "all"
    ? { sql: `${column} IN (SELECT id FROM branches WHERE active = 1)`, values: [] }
    : { sql: `${column} = ?`, values: [branch] };
}

function activityWhere(branch: string) {
  return branch === "all" ? { sql: "1 = 1", values: [] } : branchWhere(branch, "activity.branch_id");
}

function requireAdmin(allowed: boolean) {
  if (!allowed) throw new ApiError(403, "Administrator access is required.");
}

function activityDay(value: unknown, label: string) {
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) throw new ApiError(400, `Invalid ${label} date.`);
  const date = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new ApiError(400, `Invalid ${label} date.`);
  return date.getTime() - 8 * 60 * 60 * 1000;
}

function requestedDateRange(from: unknown, to: unknown) {
  if (from === undefined && to === undefined) return undefined;
  const start = activityDay(from, "start");
  const end = activityDay(to, "end");
  if (start === null || end === null || start > end) {
    throw new ApiError(400, "Provide a start date and an end date on or after it.");
  }
  return {
    from: from as string,
    to: to as string,
    start: new Date(start).toISOString(),
    endExclusive: new Date(end + 86_400_000).toISOString(),
  };
}

type DateRange = NonNullable<ReturnType<typeof requestedDateRange>>;

export function operationsRouter(db: Store, loyverse = createLoyverseClient({
  token: process.env.LOYVERSE_ACCESS_TOKEN, mapping: process.env.LOYVERSE_STORE_MAP,
})) {
  const router = Router();
  const stores = Router();
  const insertLog = db.prepare("INSERT INTO activity (id, title, detail, time, branch_id, actor) VALUES (?, ?, ?, ?, ?, ?)");
  const storeFields = "id, name, active";

  async function storeList() {
    const rows = await db.prepare(`SELECT ${storeFields} FROM branches ORDER BY active DESC, LOWER(name), id`).all();
    return rows.map(row => ({ id: row.id, name: row.name, active: row.active === 1 }));
  }

  stores.use(async (_req, res, next) => {
    const access = await branchAccess(db, res.locals.session.username);
    requireAdmin(access.canViewAll);
    next();
  });

  stores.get("/", async (_req, res) => res.json(await storeList()));
  stores.post("/", async (req, res) => {
    const body = requestBody(req);
    const branch = body.id;
    if (!validBranchId(branch)) throw new ApiError(400, "Enter a store ID using lowercase letters, numbers, or hyphens.");
    const name = text(body.name, "Store name", 80);
    const result = await db.transaction(async () => {
      const added = await db.prepare("INSERT INTO branches (id, name) VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(branch, name);
      if (!added.changes) throw new ApiError(409, "That store ID is already in use.");
      await insertLog.run(randomUUID(), "Store added", name, new Date().toISOString(), branch, res.locals.session.username);
      return storeList();
    });
    res.status(201).json(result);
  });
  stores.patch("/:id", async (req, res) => {
    const branch = req.params.id;
    if (!validBranchId(branch)) throw new ApiError(400, "Invalid store ID.");
    const body = requestBody(req);
    if (body.active !== undefined && typeof body.active !== "boolean") throw new ApiError(400, "Choose an active or inactive status.");
    const result = await db.transaction(async () => {
      const current = await db.prepare(`SELECT ${storeFields} FROM branches WHERE id = ?`).get(branch);
      if (!current) throw new ApiError(404, "Store not found.");
      const name = body.name === undefined ? String(current.name) : text(body.name, "Store name", 80);
      const active = body.active === undefined ? current.active === 1 : body.active;
      if (name !== current.name || active !== (current.active === 1)) {
        await db.prepare("UPDATE branches SET name = ?, active = ? WHERE id = ?").run(name, active ? 1 : 0, branch);
        const title = active === (current.active === 1) ? "Store renamed" : active ? "Store activated" : "Store deactivated";
        const detail = name === current.name ? name : `${current.name} → ${name}`;
        await insertLog.run(randomUUID(), title, detail, new Date().toISOString(), branch, res.locals.session.username);
      }
      return storeList();
    });
    res.json(result);
  });

  router.use("/admin/stores", stores);
  router.get("/branches", async (_req, res) => res.json(await branchAccess(db, res.locals.session.username)));
  router.use(async (req, res, next) => {
    const access = await branchAccess(db, res.locals.session.username);
    const selection = req.query.branchId;
    const writeRequest = req.method !== "GET" && req.method !== "HEAD";
    if (selection !== undefined && selection !== "all" && !validBranchId(selection)) throw new ApiError(400, "Invalid branch ID.");
    const branch = selection ?? (writeRequest && access.branches.length === 1 ? access.branches[0].id : access.defaultBranchId);
    if (!branch || (branch === "all" && !access.canViewAll)) throw new ApiError(403, "This account cannot access that branch scope.");
    const branches = branch === "all" ? access.branches : access.branches.filter(entry => entry.id === branch);
    if (branch !== "all" && !branches.length) {
      throw new ApiError(access.canViewAll ? 404 : 403, "This branch is unavailable to your account.");
    }
    if (writeRequest && branch === "all") throw new ApiError(400, "Select a specific branch to make changes.");
    res.locals.branchScope = { id: branch, branches, accessibleBranches: access.branches, isAdmin: access.canViewAll } satisfies BranchScope;
    res.locals.ackOnly = req.query.response === "ack";
    next();
  });

  function list(branch: string, select: string, order: string, column = "branch_id", values: SQLInputValue[] = []) {
    const where = branchWhere(branch, column);
    return db.prepare(`${select} WHERE ${where.sql} ${order}`).all(...where.values, ...values);
  }

  const orderFields = `orders.id, supplier, item, orders.branch_id AS "branchId",
    i.name AS "ingredientName", i.unit, i.is_ingredient AS "isIngredient",
    CAST(quantity / 100.0 AS DOUBLE PRECISION) AS quantity, CAST(received / 100.0 AS DOUBLE PRECISION) AS received,
    CAST(unit_cost / 100.0 AS DOUBLE PRECISION) AS "unitCost", CAST(ROUND(CAST(quantity AS BIGINT) * unit_cost / 10000.0, 2) AS DOUBLE PRECISION) AS total, status`;
  const items = (branch: string) => list(branch, `
    SELECT i.id, i.name, i.category, i.unit, i.branch_id AS "branchId",
      CAST(minimum / 100.0 AS DOUBLE PRECISION) AS minimum, CAST(cost / 100.0 AS DOUBLE PRECISION) AS cost,
      CAST(COALESCE(SUM(m.quantity), 0) / 1000000.0 AS DOUBLE PRECISION) AS "onHand"
    FROM items i LEFT JOIN movements m ON m.branch_id = i.branch_id AND m.item = i.id`,
    "AND i.is_ingredient = 1 GROUP BY i.id ORDER BY i.id", "i.branch_id");
  const orderQuery = `SELECT ${orderFields} FROM orders JOIN items i ON i.id = orders.item`;
  const orders = (branch: string) => list(branch, orderQuery, "ORDER BY orders.id DESC", "orders.branch_id");
  const movements = (branch: string, page?: number, range?: DateRange) => list(branch, `SELECT id, item, branch_id AS "branchId",
    CAST(quantity / 1000000.0 AS DOUBLE PRECISION) AS quantity, reason, time,
    pos_receipt AS "posReceipt", pos_line AS "posLine", pos_product AS "posProduct",
    CASE WHEN pos_receipt IS NOT NULL THEN CASE WHEN quantity < 0 THEN 'POS Sale Deduction' ELSE 'POS Sale Reversal' END END AS "posType" FROM movements`,
    "AND EXISTS (SELECT 1 FROM items WHERE id = movements.item AND is_ingredient = 1)" +
      (range ? " AND time >= ? AND time < ?" : "") + " ORDER BY time DESC, id DESC" +
      (page === undefined ? "" : ` LIMIT 51 OFFSET ${(page - 1) * 50}`),
    "branch_id", range ? [range.start, range.endExclusive] : []);
  const shiftFields = `id, staff, day, start, "end", branch_id AS "branchId"`;
  const shifts = (branch: string, range?: DateRange) => list(branch, `SELECT ${shiftFields} FROM shifts`,
    (range ? "AND day BETWEEN ? AND ? " : "") + "ORDER BY day, start, staff, id",
    "branch_id", range ? [range.from, range.to] : []);
  const staff = ({ id, isAdmin }: Pick<BranchScope, "id" | "isAdmin">) => list(id, `SELECT id, name, role, branch_id AS "branchId",
    branch_id AS team${isAdmin ? ", CAST(salary / 100.0 AS DOUBLE PRECISION) AS salary" : ""} FROM staff`, "ORDER BY LOWER(name), id");
  const logFields = `activity.id, title, detail, time, actor, activity.branch_id AS "branchId", b.name AS "branchName"`;
  const addMovement = db.prepare("INSERT INTO movements (id, item, quantity, reason, time, purchase_order, branch_id) VALUES (?, ?, ?, ?, ?, ?, ?)");

  async function required(branch: string, query: string, key: SQLInputValue, label: string, column?: string) {
    const where = branchWhere(branch, column);
    const row = await db.prepare(`${query} AND ${where.sql}`).get(key, ...where.values);
    if (!row) throw new ApiError(404, `${label} not found.`);
    return row;
  }

  function ingredient(branch: string, key: SQLInputValue) {
    return required(branch, "SELECT id, name, unit FROM items WHERE id = ? AND is_ingredient = 1", key, "Ingredient");
  }

  async function workspace({ id: branch, isAdmin }: BranchScope, view = "full", page = 1, range?: DateRange) {
    const where = activityWhere(branch);
    const full = view === "full";
    const schedule = view === "schedule";
    const closureScope = branchWhere(branch);
    const history = full || view === "movements" ? await movements(branch, full ? undefined : page, range) : [];
    return {
      items: full || (view !== "team" && !schedule) ? await items(branch) : [],
      orders: full || view === "purchasing" || view === "costing" ? await orders(branch) : [],
      movements: full ? history : history.slice(0, 50),
      moreMovements: !full && history.length > 50,
      shifts: full || view === "team" || schedule ? await shifts(branch, range) : [],
      staff: full || view === "team" || schedule ? await staff({ id: branch, isAdmin }) : [],
      closures: schedule && range ? await db.prepare(`SELECT branch_id AS "branchId", day, reason FROM schedule_closures
        WHERE ${closureScope.sql} AND day BETWEEN ? AND ? ORDER BY day, branch_id`)
        .all(...closureScope.values, range.from, range.to) : undefined,
      logs: full && isAdmin ? await db.prepare(`SELECT ${logFields} FROM activity JOIN branches b ON b.id = activity.branch_id
        WHERE ${where.sql} ORDER BY time DESC, activity.id DESC LIMIT 4`).all(...where.values) : [],
    };
  }

  async function write(res: Response, action: (branch: string) => Promise<[string, string]>, status = 200) {
    const current = scope(res);
    const branch = current.id;
    const result = await db.transaction(async () => {
      const [title, detail] = await action(branch);
      await insertLog.run(randomUUID(), title, detail, new Date().toISOString(), branch, res.locals.session.username);
      return res.locals.ackOnly || res.locals.session.staffId != null ? { title } : { title, workspace: await workspace(current) };
    });
    res.status(status).json(result);
  }

  async function purchase(req: Request, branch: string) {
    return await required(branch, "SELECT * FROM orders WHERE id = ?", id(req.params.id), "Purchase order") as Order;
  }

  async function pendingOrder(req: Request, branch: string) {
    const order = await purchase(req, branch);
    if (order.status !== "Pending approval") throw new ApiError(409, "Only orders pending approval can be changed.");
    return order;
  }

  async function orderInput(req: Request, branch: string) {
    const body = requestBody(req);
    const supplier = text(body.supplier, "Supplier", 80);
    const item = id(body.item);
    await ingredient(branch, item);
    const unitCost = body.unitCost == null ? null : decimal(body.unitCost, "Unit cost");
    return { supplier, item, amount: decimal(body.quantity, "Quantity", 0.01), unitCost };
  }

  function itemInput(req: Request) {
    const body = requestBody(req);
    return {
      name: text(body.name, "Ingredient name", 100),
      category: text(body.category, "Category", 60),
      unit: text(body.unit, "Unit", 24),
      minimum: decimal(body.minimum, "Minimum stock"),
      cost: body.cost == null ? null : decimal(body.cost, "Unit cost"),
    };
  }

  async function itemHasHistory(item: SQLInputValue, branch: string) {
    return db.prepare(`SELECT 1 FROM movements WHERE item = ? AND branch_id = ?
      UNION ALL SELECT 1 FROM orders WHERE item = ? AND branch_id = ?
      UNION ALL SELECT 1 FROM product_recipes WHERE ingredient_id = ? AND branch_id = ? LIMIT 1`)
      .get(item, branch, item, branch, item, branch);
  }

  function staffInput(req: Request, res: Response, existingSalary?: SQLInputValue) {
    const body = requestBody(req);
    const { id: branch, accessibleBranches } = scope(res);
    const team = body.team === undefined ? branch : body.team;
    if (!validBranchId(team)) throw new ApiError(400, "Choose a store branch for Team.");
    if (!accessibleBranches.some(entry => entry.id === team)) throw new ApiError(403, "This team is unavailable to your account.");
    return {
      name: text(body.name, "Name", 100),
      role: text(body.role, "Role", 80),
      salary: body.salary === undefined ? existingSalary ?? null
        : body.salary === null ? null : decimal(body.salary, "Salary", 0, 10000000),
      team,
    };
  }

  async function shiftInput(body: Record<string, unknown>, shiftId: string, branch: string): Promise<Shift> {
    const staff = id(body.staff);
    await required(branch, "SELECT id FROM staff WHERE id = ?", staff, "Team member");
    const day = text(body.day, "Date", 10);
    const start = text(body.start, "Start time", 5);
    const end = text(body.end, "End time", 5);
    const date = new Date(day + "T00:00:00Z");
    if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
      throw new ApiError(400, "Enter a valid date in YYYY-MM-DD format.");
    }
    const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (!time.test(start) || !time.test(end) || end <= start) {
      throw new ApiError(400, "Enter valid times with the end time after the start time.");
    }
    if (await db.prepare("SELECT 1 FROM schedule_closures WHERE branch_id = ? AND day = ?").get(branch, day)) {
      throw new ApiError(409, "This store is closed on that date.");
    }
    const overlapping = await db.prepare("SELECT 1 FROM shifts WHERE staff = ? AND day = ? AND start < ? AND \"end\" > ? AND id <> ? AND branch_id = ?")
      .get(staff, day, end, start, shiftId, branch);
    if (overlapping) throw new ApiError(409, "This person already has an overlapping shift.");
    return { staff, day, start, end };
  }

  router.get("/workspace", async (req, res) => {
    const view = req.query.view ?? "full";
    if (typeof view !== "string" || !["full", "team", "schedule", "stock", "purchasing", "costing", "movements"].includes(view)) throw new ApiError(400, "Unknown workspace view.");
    const page = id(req.query.page ?? 1);
    const range = requestedDateRange(req.query.from, req.query.to);
    res.json(await db.transaction(() => workspace(scope(res), view, page, range), "read"));
  });
  router.get("/overview", async (req, res) => {
    const range = requestedDateRange(req.query.from, req.query.to);
    const rosterRange = range ?? requestedDateRange(req.query.day, req.query.day);
    if (!rosterRange) throw new ApiError(400, "Roster date required.");
    const current = scope(res);
    const stock = branchWhere(current.id, "i.branch_id");
    const purchase = branchWhere(current.id);
    const roster = branchWhere(current.id, "s.branch_id");
    const log = activityWhere(current.id);
    res.json(await db.transaction(async () => {
      const counts = await db.prepare(`SELECT COUNT(*) AS ingredients,
        COUNT(CASE WHEN balance < minimum * 10000.0 THEN 1 END) AS low,
        (SELECT COUNT(*) FROM orders WHERE ${purchase.sql} AND status = 'Pending approval') AS pending
        FROM (SELECT i.id, i.minimum, COALESCE(SUM(m.quantity), 0) AS balance FROM items i
          LEFT JOIN movements m ON m.item = i.id AND m.branch_id = i.branch_id
          WHERE i.is_ingredient = 1 AND ${stock.sql} GROUP BY i.id, i.minimum) balances`).get(...purchase.values, ...stock.values);
      const shifts = await db.prepare(`SELECT s.id, s.day, s.start, s."end", s.branch_id AS "branchId", p.name, p.role
        FROM shifts s JOIN staff p ON p.id = s.staff WHERE s.day BETWEEN ? AND ? AND ${roster.sql} ORDER BY s.day, s.start, s.staff, s.id`).all(rosterRange.from, rosterRange.to, ...roster.values);
      const logs = current.isAdmin ? await db.prepare(`SELECT ${logFields} FROM activity JOIN branches b ON b.id = activity.branch_id
        WHERE ${log.sql}${range ? " AND time >= ? AND time < ?" : ""} ORDER BY time DESC, activity.id DESC LIMIT 4`)
        .all(...log.values, ...(range ? [range.start, range.endExclusive] : [])) : [];
      return { ingredients: Number(counts?.ingredients), low: Number(counts?.low), pending: Number(counts?.pending), shifts, logs };
    }, "read"));
  });
  router.get("/inventory/items", async (_req, res) => {
    const branch = scope(res).id;
    res.json(res.locals.session.staffId == null ? await items(branch) : await db.prepare(
      "SELECT id, name, unit FROM items WHERE branch_id = ? AND is_ingredient = 1 ORDER BY LOWER(name), id",
    ).all(branch));
  });
  router.get("/inventory/movements", async (_req, res) => res.json(await movements(scope(res).id)));
  router.get("/purchase-orders", async (_req, res) => res.json(await orders(scope(res).id)));
  router.get("/purchase-orders/:id", async (req, res) => {
    res.json(await required(scope(res).id, `${orderQuery} WHERE orders.id = ?`, id(req.params.id), "Purchase order", "orders.branch_id"));
  });
  router.get("/shifts", async (_req, res) => res.json(await shifts(scope(res).id)));
  router.get("/shifts/:id", async (req, res) => {
    res.json(await required(scope(res).id, `SELECT ${shiftFields} FROM shifts WHERE id = ?`, req.params.id, "Shift"));
  });
  router.get("/staff", async (_req, res) => res.json(await staff(scope(res))));
  async function readStaffRecord(staffId: number) {
    const row = await db.prepare("SELECT payload FROM staff_payroll_records WHERE staff_id = ?").get(staffId);
    return openStaffRecord(staffId, row?.payload);
  }
  const saveStaffRecord = db.prepare(`INSERT INTO staff_payroll_records (staff_id, payload) VALUES (?, ?)
    ON CONFLICT(staff_id) DO UPDATE SET payload = excluded.payload`);
  async function updateStaffRecord(res: Response, branch: string, staffId: number, title: string, update: (record: StaffRecord) => void) {
    requireAdmin(scope(res).isAdmin);
    await required(branch, "SELECT id FROM staff WHERE id = ?", staffId, "Team member");
    const record = await readStaffRecord(staffId);
    update(record);
    await saveStaffRecord.run(staffId, sealStaffRecord(staffId, record));
    return [title, `Staff record #${staffId}`] as [string, string];
  }

  router.get("/staff/:id/record", async (req, res) => {
    const current = scope(res);
    requireAdmin(current.isAdmin);
    const staffId = id(req.params.id);
    await required(current.id, "SELECT id FROM staff WHERE id = ?", staffId, "Team member");
    const record = await readStaffRecord(staffId);
    res.json({ payroll: maskedPayroll(record.payroll), feedback: [...record.feedback].reverse() });
  });

  router.patch("/staff/:id/payroll-record", (req, res) => write(res, branch =>
    updateStaffRecord(res, branch, id(req.params.id), "Staff payroll details updated", record => {
      const body = requestBody(req);
      const limits = {
        taxName: 150, rdo: 3, registeredAddress: 300, registeredZip: 12, homeAddress: 300, homeZip: 12,
        foreignAddress: 300, birthDate: 10, contactNumber: 30, hireDate: 10, separationDate: 10,
        separationReason: 160, minimumWageEarner: 3, insuranceProvider: 120,
        tin: 20, sss: 20, philhealth: 20, pagibig: 20, insurancePolicy: 60,
      };
      const updates = { ...record.payroll };
      for (const [field, value] of Object.entries(body)) {
        if (!Object.hasOwn(limits, field)) throw new ApiError(400, "Unknown payroll record field.");
        if (value === null || value === "") { delete updates[field]; continue; }
        const entry = text(value, field, limits[field as keyof typeof limits]);
        if (field.endsWith("Date")) activityDay(entry, field);
        if (field === "rdo" && !/^\d{3}$/.test(entry)) throw new ApiError(400, "Enter a three-digit RDO code.");
        if (field === "minimumWageEarner" && !["yes", "no"].includes(entry)) throw new ApiError(400, "Select the minimum wage earner status.");
        if (privateIdentifiers.some(identifier => identifier === field && identifier !== "insurancePolicy") && !/^[\d -]+$/.test(entry.replace(/^[ -]+|[ -]+$/g, ""))) {
          throw new ApiError(400, "Use digits, spaces or hyphens for government IDs.");
        }
        updates[field] = entry;
      }
      if (updates.separationDate && updates.hireDate && updates.separationDate < updates.hireDate) {
        throw new ApiError(400, "Separation date cannot be before hire date.");
      }
      record.payroll = updates;
    })));

  router.post("/staff/:id/feedback", (req, res) => write(res, branch =>
    updateStaffRecord(res, branch, id(req.params.id), "Staff feedback recorded", record => {
      const body = requestBody(req);
      const day = text(body.day, "Incident date", 10);
      const date = activityDay(day, "incident");
      if (date === null || date > Date.now()) throw new ApiError(400, "Choose today or a past date.");
      const category = text(body.category, "Feedback category", 30);
      if (!["Conduct concern", "Positive feedback", "General observation"].includes(category)) {
        throw new ApiError(400, "Select a feedback category.");
      }
      record.feedback.push({ day, category, note: text(body.note, "Feedback", 1000),
        actor: res.locals.session.username, recordedAt: new Date().toISOString() });
    }), 201));
  router.get("/staff-schedule", async (_req, res) => {
    const staffId = res.locals.session.staffId;
    if (staffId == null) throw new ApiError(403, "This account is not linked to a staff member.");
    res.json(await db.prepare(`SELECT id, day, start, "end" FROM shifts
      WHERE staff = ? AND branch_id = ? ORDER BY day, start`).all(staffId, scope(res).id));
  });
  router.post("/attendance/preview", (req, res) => {
    requireAdmin(scope(res).isAdmin);
    const csv = text(requestBody(req).csv, "Attendance CSV", 16000);
    try {
      res.json(previewAttendanceCsv(csv));
    } catch (error) {
      if (error instanceof AttendanceCsvError) throw new ApiError(400, error.message);
      throw error;
    }
  });
  router.get("/sales", async (req, res) => {
    const period = salesPeriod(req.query.from, req.query.to);
    res.json(await loyverse.sales(scope(res).branches, period));
  });
  router.get("/sales/export/:format", async (req, res) => {
    const format = req.params.format;
    if (format !== "csv" && format !== "xlsx" && format !== "pdf") throw new ApiError(404, "Unknown export format.");
    const period = salesPeriod(req.query.from, req.query.to);
    const { id: branch, branches } = scope(res);
    const sales = await loyverse.sales(branches, period);
    const result = await salesReportExport(format, sales, branch === "all" ? "All Branches" : branches[0].name);
    res.attachment(`495-kitchen-${branch}-sales-${period.from}-${period.to}.${format}`).type(result.contentType).send(result.content);
  });
  router.get("/activity", async (req, res) => {
    requireAdmin(scope(res).isAdmin);
    const page = req.query.page === undefined ? 1 : id(req.query.page);
    const limit = req.query.limit === undefined ? 20 : id(req.query.limit);
    if (limit > 100 || !Number.isSafeInteger((page - 1) * limit)) throw new ApiError(400, "Invalid activity pagination.");
    const { q, from, to } = req.query;
    if (q !== undefined && (typeof q !== "string" || q.length > 160)) throw new ApiError(400, "Activity search is limited to 160 characters.");
    const start = activityDay(from, "start");
    const end = activityDay(to, "end");
    if (start !== null && end !== null && start > end) throw new ApiError(400, "The end date must be on or after the start date.");
    const branch = activityWhere(scope(res).id);
    const conditions = [branch.sql];
    const values: SQLInputValue[] = [...branch.values];
    if (q?.trim()) {
      const search = "%" + q.trim().toLowerCase().replace(/[!%_]/g, value => "!" + value) + "%";
      conditions.push("(LOWER(title) LIKE ? ESCAPE '!' OR LOWER(detail) LIKE ? ESCAPE '!' OR LOWER(actor) LIKE ? ESCAPE '!' OR LOWER(b.name) LIKE ? ESCAPE '!')");
      values.push(search, search, search, search);
    }
    if (start !== null) { conditions.push("time >= ?"); values.push(new Date(start).toISOString()); }
    if (end !== null) { conditions.push("time < ?"); values.push(new Date(end + 86400000).toISOString()); }
    const query = `FROM activity JOIN branches b ON b.id = activity.branch_id WHERE ${conditions.join(" AND ")}`;
    const result = await db.transaction(async () => {
      const count = await db.prepare(`SELECT COUNT(*) AS total ${query}`).get(...values);
      const rows = await db.prepare(`SELECT ${logFields}
        ${query} ORDER BY time DESC, activity.id DESC LIMIT ? OFFSET ?`).all(...values, limit, (page - 1) * limit);
      return { rows, total: Number(count?.total ?? 0), page, limit };
    }, "read");
    res.json(result);
  });

  async function report(res: Response, range?: DateRange) {
    const { id: branch, branches } = scope(res);
    const where = branchWhere(branch);
    // Order creation and its audit event are written in the same transaction.
    const createdInRange = range ? `AND EXISTS (
      SELECT 1 FROM activity a
      WHERE a.branch_id = orders.branch_id AND a.title = 'Purchase order created'
        AND a.time >= ? AND a.time < ?
        AND a.detail LIKE 'PO-' || CAST(orders.id AS TEXT) || ' %'
    )` : "";
    const rows = await db.prepare(`
      SELECT branch_id AS "branchId", COUNT(*) AS orders,
        SUM(CASE WHEN status = 'Pending approval' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'Approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'Received' THEN 1 ELSE 0 END) AS received,
        SUM(CASE WHEN unit_cost IS NULL THEN 1 ELSE 0 END) AS unpriced,
        SUM(ROUND(CAST(quantity AS BIGINT) * unit_cost / 100.0)) AS "knownCost"
      FROM orders WHERE ${where.sql} ${createdInRange} GROUP BY branch_id
    `).all(...where.values, ...(range ? [range.start, range.endExclusive] : []));
    return orderReport(branch, branches, rows);
  }

  router.get("/reports", async (req, res) => res.json(await report(res, requestedDateRange(req.query.from, req.query.to))));
  router.get("/reports/export/:format", async (req, res) => {
    const format = req.params.format;
    if (format !== "csv" && format !== "xlsx" && format !== "pdf") throw new ApiError(404, "Unknown export format.");
    const range = requestedDateRange(req.query.from, req.query.to);
    const result = await reportExport(format, await report(res, range), range);
    const suffix = range ? `-${range.from}-${range.to}` : "";
    res.attachment(`495-kitchen-${scope(res).id}-orders${suffix}.${format}`).type(result.contentType).send(result.content);
  });

  router.post("/inventory/items", (req, res) => write(res, async branch => {
    const { name, category, unit, minimum, cost } = itemInput(req);
    await db.prepare("INSERT INTO items (name, category, unit, minimum, cost, branch_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(name, category, unit, minimum, cost, branch);
    return ["Ingredient added", name];
  }, 201));

  router.patch("/inventory/items/:id", (req, res) => write(res, async branch => {
    const item = await ingredient(branch, id(req.params.id));
    const { name, category, unit, minimum, cost } = itemInput(req);
    if (item.unit !== unit && await itemHasHistory(item.id, branch)) {
      throw new ApiError(409, "The unit cannot change while an ingredient has a movement, order, or product recipe.");
    }
    await db.prepare("UPDATE items SET name = ?, category = ?, unit = ?, minimum = ?, cost = ? WHERE id = ? AND branch_id = ?")
      .run(name, category, unit, minimum, cost, item.id, branch);
    return ["Ingredient updated", name];
  }));

  router.patch("/inventory/items/:id/minimum", (req, res) => write(res, async branch => {
    const item = await ingredient(branch, id(req.params.id));
    const minimum = decimal(requestBody(req).minimum, "Reorder level");
    await db.prepare("UPDATE items SET minimum = ? WHERE id = ? AND branch_id = ?")
      .run(minimum, item.id, branch);
    return ["Reorder level updated", String(item.name)];
  }));

  router.delete("/inventory/items/:id", (req, res) => write(res, async branch => {
    const item = await ingredient(branch, id(req.params.id));
    if (await itemHasHistory(item.id, branch)) throw new ApiError(409, "Ingredients with movements, orders, or product recipes cannot be removed.");
    await db.prepare("DELETE FROM items WHERE id = ? AND branch_id = ?").run(item.id, branch);
    return ["Ingredient removed", String(item.name)];
  }));

  router.post("/inventory/movements", (req, res) => write(res, async branch => {
    const body = requestBody(req);
    const item = await ingredient(branch, id(body.item));
    const reason = text(body.reason, "Reason", 160);
    const amount = decimal(body.quantity, "Quantity", 0.01) * 10000;
    if (body.kind !== "Receive" && body.kind !== "Waste" && body.kind !== "Use") {
      throw new ApiError(400, "Choose Stock In, Kitchen Use, or Waste.");
    }
    const delta = body.kind === "Receive" ? amount : -amount;
    const balance = (await db.prepare("SELECT COALESCE(SUM(quantity), 0) AS total FROM movements WHERE item = ? AND branch_id = ?")
      .get(item.id, branch))!;
    if (Number(balance.total) + delta < 0) {
      throw new ApiError(409, "Cannot remove more than the available ingredient stock.");
    }
    await addMovement.run(randomUUID(), item.id, delta, reason, new Date().toISOString(), null, branch);
    return ["Stock movement recorded", `${item.name} · ${delta > 0 ? "+" : ""}${delta / 1000000} ${item.unit} · ${reason}`];
  }, 201));

  router.post("/purchase-orders", (req, res) => write(res, async branch => {
    const { supplier, item, amount, unitCost } = await orderInput(req, branch);
    const order = await db.prepare("INSERT INTO orders (supplier, item, quantity, unit_cost, branch_id) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .get(supplier, item, amount, unitCost, branch);
    return ["Purchase order created", `PO-${order!.id} · ${supplier}`];
  }, 201));

  router.patch("/purchase-orders/:id", (req, res) => write(res, async branch => {
    const order = await pendingOrder(req, branch);
    const { supplier, item, amount, unitCost } = await orderInput(req, branch);
    await db.prepare("UPDATE orders SET supplier = ?, item = ?, quantity = ?, unit_cost = ? WHERE id = ? AND branch_id = ?")
      .run(supplier, item, amount, unitCost, order.id, branch);
    return ["Purchase order updated", `PO-${order.id} · ${supplier}`];
  }));

  router.delete("/purchase-orders/:id", (req, res) => write(res, async branch => {
    const order = await pendingOrder(req, branch);
    await db.prepare("DELETE FROM orders WHERE id = ? AND branch_id = ?").run(order.id, branch);
    return ["Purchase order removed", `PO-${order.id}`];
  }));

  router.post("/purchase-orders/:id/approve", (req, res) => write(res, async branch => {
    const order = await pendingOrder(req, branch);
    await ingredient(branch, order.item);
    await db.prepare("UPDATE orders SET status = 'Approved' WHERE id = ? AND branch_id = ?").run(order.id, branch);
    return ["Purchase approved", `PO-${order.id}`];
  }));

  router.post("/staff", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const { name, role, salary, team } = staffInput(req, res);
    if (team !== branch) throw new ApiError(400, "Team must match the branch for this request.");
    await db.prepare("INSERT INTO staff (name, role, salary, branch_id) VALUES (?, ?, ?, ?)").run(name, role, salary, team);
    return ["Team member added", name];
  }, 201));

  router.patch("/staff/:id", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const member = await required(branch, "SELECT id, salary FROM staff WHERE id = ?", id(req.params.id), "Team member");
    const { name, role, salary, team } = staffInput(req, res, member.salary);
    if (team !== branch) {
      const destination = await db.prepare("SELECT name FROM branches WHERE id = ? AND active = 1").get(team);
      if (!destination) throw new ApiError(409, "Choose an active store branch for Team.");
      if (await db.prepare("SELECT 1 FROM shifts WHERE staff = ? LIMIT 1").get(member.id)) {
        throw new ApiError(409, "Team cannot change while the staff member has shifts at the current branch.");
      }
      await db.prepare("UPDATE staff SET name = ?, role = ?, salary = ?, branch_id = ? WHERE id = ? AND branch_id = ?")
        .run(name, role, salary, team, member.id, branch);
      return ["Team member transferred", `${name} · ${destination.name}`];
    }
    await db.prepare("UPDATE staff SET name = ?, role = ?, salary = ? WHERE id = ? AND branch_id = ?")
      .run(name, role, salary, member.id, branch);
    return ["Team member updated", name];
  }));

  router.delete("/staff/:id", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const member = await required(branch, "SELECT id, name FROM staff WHERE id = ?", id(req.params.id), "Team member");
    if (await db.prepare("SELECT 1 FROM staff_payroll_records WHERE staff_id = ?").get(member.id)) {
      throw new ApiError(409, "Staff members with payroll records or feedback cannot be removed.");
    }
    if (await db.prepare("SELECT 1 FROM shifts WHERE staff = ? AND branch_id = ? LIMIT 1").get(member.id, branch)) {
      throw new ApiError(409, "Team members with scheduled shifts cannot be removed.");
    }
    await db.prepare("DELETE FROM staff WHERE id = ? AND branch_id = ?").run(member.id, branch);
    return ["Team member removed", String(member.name)];
  }));

  router.post("/purchase-orders/:id/receive", (req, res) => write(res, async branch => {
    const order = await purchase(req, branch);
    if (order.status !== "Approved") throw new ApiError(409, "Only approved orders with an outstanding delivery can be received.");
    const remaining = order.quantity - order.received;
    if (remaining <= 0) throw new ApiError(409, "This order has no outstanding quantity.");
    const item = await ingredient(branch, order.item);
    await addMovement.run(randomUUID(), order.item, remaining * 10000, `Received PO-${order.id}`, new Date().toISOString(), order.id, branch);
    await db.prepare("UPDATE orders SET received = quantity, status = 'Received' WHERE id = ? AND branch_id = ?").run(order.id, branch);
    return ["Remaining delivery received", `PO-${order.id} · ${remaining / 100} ${item.unit} ${item.name}`];
  }));

  router.post("/shifts", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const shiftId = randomUUID();
    const { staff, day, start, end } = await shiftInput(requestBody(req), shiftId, branch);
    await db.prepare(`INSERT INTO shifts (id, staff, day, start, "end", branch_id) VALUES (?, ?, ?, ?, ?, ?)`).run(shiftId, staff, day, start, end, branch);
    const member = await required(branch, "SELECT name FROM staff WHERE id = ?", staff, "Team member");
    return ["Shift added", `${member.name} · ${day} · ${start}–${end}`];
  }, 201));

  router.post("/schedule-copy", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const body = requestBody(req);
    const source = activityDay(body.source, "source");
    const target = activityDay(body.target, "destination");
    if (source === null || target === null || (body.days !== 1 && body.days !== 7)) {
      throw new ApiError(400, "Choose source and destination dates and a day or week to copy.");
    }
    const dayMs = 86_400_000;
    const duration = body.days * dayMs;
    if (Math.abs(source - target) < duration) throw new ApiError(400, "The source and destination periods overlap.");
    const dateKey = (time: number) => new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const sourceShifts = await db.prepare(`SELECT staff, day, start, "end" FROM shifts
      WHERE branch_id = ? AND day BETWEEN ? AND ? ORDER BY day, start, id`)
      .all(branch, dateKey(source), dateKey(source + duration - dayMs));
    if (!sourceShifts.length) throw new ApiError(409, "There are no source shifts to copy.");
    const insert = db.prepare(`INSERT INTO shifts (id, staff, day, start, "end", branch_id) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const row of sourceShifts) {
      const shiftId = randomUUID();
      const shiftDay = activityDay(row.day, "shift")!;
      const { staff, day, start, end } = await shiftInput({ ...row, day: dateKey(shiftDay + target - source) }, shiftId, branch);
      await insert.run(shiftId, staff, day, start, end, branch);
    }
    return ["Shifts copied", `${sourceShifts.length} shifts · ${dateKey(source)} → ${dateKey(target)}`];
  }, 201));

  router.post("/schedule-closures", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const body = requestBody(req);
    const day = text(body.day, "Closure date", 10);
    if (activityDay(day, "closure") === null) throw new ApiError(400, "Closure date required.");
    const reason = text(body.reason, "Closure reason", 160);
    if (await db.prepare("SELECT 1 FROM shifts WHERE branch_id = ? AND day = ?").get(branch, day)) {
      throw new ApiError(409, "Move or remove the scheduled shifts before closing this store date.");
    }
    const result = await db.prepare(`INSERT INTO schedule_closures (branch_id, day, reason)
      VALUES (?, ?, ?) ON CONFLICT(branch_id, day) DO NOTHING`).run(branch, day, reason);
    if (!result.changes) throw new ApiError(409, "This store date is already closed.");
    return ["Store date closed", `${day} · ${reason}`];
  }, 201));

  router.delete("/schedule-closures/:day", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const day = text(req.params.day, "Closure date", 10);
    if (activityDay(day, "closure") === null) throw new ApiError(400, "Closure date required.");
    const result = await db.prepare("DELETE FROM schedule_closures WHERE branch_id = ? AND day = ?").run(branch, day);
    if (!result.changes) throw new ApiError(404, "Store closure not found.");
    return ["Store date reopened", day];
  }));

  router.patch("/shifts/:id", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const shiftId = req.params.id;
    const previous = await required(branch, `SELECT staff, day, start, "end" FROM shifts WHERE id = ?`, shiftId, "Shift");
    const { staff, day, start, end } = await shiftInput(requestBody(req), shiftId, branch);
    await db.prepare("UPDATE shifts SET staff = ?, day = ?, start = ?, \"end\" = ? WHERE id = ? AND branch_id = ?").run(staff, day, start, end, shiftId, branch);
    const member = await required(branch, "SELECT name FROM staff WHERE id = ?", staff, "Team member");
    const oldMember = previous.staff === staff ? member : await required(branch, "SELECT name FROM staff WHERE id = ?", previous.staff, "Team member");
    return ["Shift updated", `${oldMember.name} · ${previous.day} · ${previous.start}–${previous.end} → ${member.name} · ${day} · ${start}–${end}`];
  }));

  router.delete("/shifts/:id", (req, res) => write(res, async branch => {
    requireAdmin(scope(res).isAdmin);
    const shiftId = req.params.id;
    const shift = await required(branch, "SELECT staff.name, shifts.day FROM shifts JOIN staff ON staff.id = shifts.staff AND staff.branch_id = shifts.branch_id WHERE shifts.id = ?", shiftId, "Shift", "shifts.branch_id");
    await db.prepare("DELETE FROM shifts WHERE id = ? AND branch_id = ?").run(shiftId, branch);
    return ["Shift removed", `${shift.name} · ${shift.day}`];
  }));

  return router;
}

export const handleApiError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof ApiError || error instanceof LoyverseError || error instanceof PosError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
    res.status(error.status).json({ error: error.status === 413 ? "Request body is too large." : "Invalid JSON body." });
    return;
  }
  if (error?.status === 415) {
    res.status(415).json({ error: "Unsupported request encoding." });
    return;
  }
  console.error("Unexpected API error.");
  res.status(500).json({ error: "The API could not complete the request." });
};
