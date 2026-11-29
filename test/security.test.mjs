import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("API access, browser sessions, and branch isolation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitchen-security-"));
  const database = join(directory, "operations.sqlite");
  const env = { ...process.env, DATABASE_PATH: database, PORT: "0" };
  delete env.DATABASE_URL;
  env.STAFF_RECORDS_KEY = randomBytes(32).toString("hex");
  delete env.LOYVERSE_ACCESS_TOKEN;
  delete env.LOYVERSE_STORE_MAP;
  const frontend = "http://localhost:5173";
  const password = randomBytes(24).toString("hex");
  const wrongPassword = randomBytes(24).toString("hex");
  let server, api;

  function create(username, ...branches) {
    const result = spawnSync(process.execPath, [resolve("dist/create-account.js"), username, ...branches], {
      cwd: directory,
      env,
      input: password + "\n",
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(password) && !result.stderr.includes(password));
  }

  async function start(origin = frontend) {
    server = spawn(process.execPath, [resolve("dist/server.js")], {
      cwd: directory,
      env: { ...env, APP_ORIGIN: origin },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      let errors = "";
      server.stderr.on("data", chunk => { errors += chunk; });
      server.once("error", reject);
      server.once("exit", code => reject(new Error("Server exited " + code + " " + errors)));
      server.stdout.on("data", chunk => {
        const address = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (address) {
          api = address + "/api";
          resolve();
        }
      });
    });
  }

  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exit = once(server, "exit");
    server.kill();
    await exit;
  }

  async function call(path, status, { method = "GET", session, origin, payload, headers } = {}) {
    const response = await fetch(api + path, {
      method,
      headers: {
        ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrfToken } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(payload ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    assert.equal(response.status, status, method + " " + path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    const body = method === "HEAD" ? null : await response.json();
    assert.ok(!JSON.stringify(body).includes(password));
    return { body, response };
  }

  async function login(username, status = 200, session, origin = frontend, secret = password) {
    const { body, response } = await call("/auth/login", status, {
      method: "POST", session, origin, payload: { username, password: secret },
    });
    if (status !== 200) {
      assert.equal(response.headers.get("set-cookie"), null);
      return body;
    }
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; SameSite=Strict/);
    assert.match(cookie, /; Path=\//);
    assert.doesNotMatch(cookie, /; Domain=/i);
    assert.deepEqual(Object.keys(body).sort(), ["csrfToken", "username"]);
    assert.equal(body.username, username);
    return { ...body, cookie: cookie.split(";")[0], cookieHeader: cookie };
  }

  try {
    await start();
    await call("/health", 200);
    await stop();
    const db = new DatabaseSync(database);
    try {
      for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").all()) {
        db.exec('DROP TRIGGER "' + name.replaceAll('"', '""') + '"');
      }
      for (const name of ["items_branch_id_unique", "items_branch", "orders_branch", "movements_branch_time", "staff_branch", "shifts_branch_day", "activity_branch_time"]) {
        db.exec("DROP INDEX " + name);
      }
      for (const table of ["items", "orders", "movements", "staff", "shifts", "activity"]) {
        db.exec("ALTER TABLE " + table + " DROP COLUMN branch_id");
      }
      db.exec(`
        DROP TABLE loyverse_receipt_review;
        DROP TABLE loyverse_receipt_lines;
        DROP TABLE loyverse_receipts;
        DROP TABLE loyverse_receipt_cursors;
        DROP TABLE product_recipes;
        DROP TABLE pos_product_branches;
        DROP TABLE loyverse_product_mappings;
        DROP TABLE pos_products;
        ALTER TABLE movements DROP COLUMN pos_receipt;
        ALTER TABLE movements DROP COLUMN pos_line;
        ALTER TABLE movements DROP COLUMN pos_product;
        DROP TABLE branch_memberships;
        DROP TABLE branches;
        DROP INDEX activity_time;
        ALTER TABLE activity DROP COLUMN actor;
        DROP TABLE sessions;
        DROP TABLE accounts;
        ALTER TABLE staff DROP COLUMN salary;
        ALTER TABLE staff DROP COLUMN team;
        ALTER TABLE items DROP COLUMN is_ingredient;
        PRAGMA user_version = 2;
      `);
      db.prepare("INSERT INTO items (name, category, unit, minimum) VALUES (?, ?, ?, ?)")
        .run("Existing record", "Inventory", "kg", 100);
      db.prepare("INSERT INTO staff (name, role) VALUES (?, ?)").run("Existing staff", "Cook");
    } finally {
      db.close();
    }
    create("owner-a");
    create("owner-b");
    await start();

    for (const path of ["/workspace", "/inventory/items", "/inventory/movements", "/purchase-orders",
      "/purchase-orders/1", "/staff", "/shifts", "/shifts/first", "/activity", "/admin/stores", "/auth/session"]) {
      const { body } = await call(path, 401);
      assert.deepEqual(body, { error: "Sign-in required." });
      await call(path, 401, { method: "HEAD" });
    }
    await call("/inventory/items", 401, { method: "POST", origin: frontend });
    await call("/purchase-orders/1", 401, { method: "DELETE", origin: frontend });
    await call("/auth/login", 403, { method: "POST" });
    await login("owner-a", 403, undefined, "http://untrusted.example");
    const wrong = await login("owner-a", 401, undefined, frontend, wrongPassword);
    const missing = await login("missing-owner", 401, undefined, frontend, wrongPassword);
    assert.deepEqual(wrong, missing);

    const first = await login("owner-a");
    assert.match(first.cookie, /^kitchen_session=[a-f0-9]{64}$/);
    assert.doesNotMatch(first.cookieHeader, /; Secure/);
    const initial = await call("/workspace", 200, { session: first });
    const overview = await call("/overview?branchId=main&day=2026-11-28", 200, { session: first });
    assert.equal(overview.body.ingredients, initial.body.items.length);
    assert.equal(overview.body.low, initial.body.items.filter(item => item.onHand < item.minimum).length);
    assert.equal(overview.body.pending, initial.body.orders.filter(order => order.status === "Pending approval").length);
    assert.deepEqual(overview.body.shifts, []);
    const inventory = await call("/workspace?view=stock&branchId=main", 200, { session: first });
    assert.deepEqual(inventory.body.items, initial.body.items);
    assert.deepEqual(inventory.body.staff, []);
    assert.equal(initial.body.items[0].name, "Existing record");
    const existingStaff = initial.body.staff[0];
    assert.deepEqual(existingStaff, { id: 1, name: "Existing staff", role: "Cook", salary: null, team: "main", branchId: "main" });
    const staffOptions = { session: first, origin: frontend };
    const { body: withDetails } = await call("/staff/1", 200, {
      ...staffOptions, method: "PATCH", payload: { name: existingStaff.name, role: "Cook", salary: 25000.55, team: "main" },
    });
    assert.deepEqual(withDetails.workspace.staff[0], { ...existingStaff, salary: 25000.55 });
    const { body: roleChange } = await call("/staff/1", 200, {
      ...staffOptions, method: "PATCH", payload: { name: existingStaff.name, role: "Lead cook" },
    });
    assert.deepEqual(roleChange.workspace.staff[0], { ...withDetails.workspace.staff[0], role: "Lead cook" });
    await call("/staff/1", 400, {
      ...staffOptions, method: "PATCH", payload: { name: existingStaff.name, role: "Lead cook", salary: 3.001 },
    });
    await call("/staff/1", 400, {
      ...staffOptions, method: "PATCH", payload: { name: existingStaff.name, role: "Lead cook", team: "Kitchen Crew" },
    });
    await call("/staff/1", 403, {
      ...staffOptions, method: "PATCH", payload: { name: existingStaff.name, role: "Lead cook", team: "missing-store" },
    });
    const { body: cleared } = await call("/staff/1", 200, {
      ...staffOptions, method: "PATCH", payload: { name: existingStaff.name, role: "Lead cook", salary: null },
    });
    assert.deepEqual(cleared.workspace.staff[0], { ...existingStaff, role: "Lead cook" });
    await login("owner-b", 409, first);
    await call("/workspace", 403, { session: first, origin: "http://untrusted.example" });
    await call("/workspace", 403, { session: first, headers: { "Sec-Fetch-Site": "cross-site" } });
    const fields = { name: "New record", category: "Inventory", unit: "kg", minimum: 2 };
    await call("/inventory/items", 403, { method: "POST", session: first, payload: fields });
    await call("/inventory/items", 403, { method: "POST", session: first, origin: frontend, payload: fields,
      headers: { "X-CSRF-Token": "" } });

    const second = await login("owner-a");
    assert.notEqual(first.cookie, second.cookie);
    await call("/workspace", 401, { session: first });
    await call("/inventory/items", 401, { method: "POST", session: first, origin: frontend, payload: fields });
    await call("/auth/logout", 401, { method: "POST", session: first, origin: frontend });
    await call("/inventory/items", 403, { method: "POST", session: second, origin: frontend, payload: fields,
      headers: { "X-CSRF-Token": first.csrfToken } });
    await call("/inventory/items", 201, { method: "POST", session: second, origin: frontend, payload: fields });

    const other = await login("owner-b");
    await call("/workspace", 200, { session: second });
    await call("/workspace", 200, { session: other });
    await stop();
    await start();
    await call("/workspace", 200, { session: second });
    await call("/workspace", 401, { session: first });
    await call("/auth/logout", 200, { method: "POST", session: second, origin: frontend });
    await call("/workspace", 401, { session: second });
    const inspection = new DatabaseSync(database);
    try {
      const rows = inspection.prepare("SELECT token_hash FROM sessions").all();
      assert.equal(rows.length, 1);
      assert.notEqual(rows[0].token_hash, other.cookie.split("=")[1]);
      const accounts = inspection.prepare("SELECT salt, password_hash FROM accounts ORDER BY id").all();
      assert.equal(accounts.length, 2);
      assert.notEqual(accounts[0].salt, accounts[1].salt);
      assert.notEqual(accounts[0].password_hash, accounts[1].password_hash);
      inspection.prepare("UPDATE sessions SET expires_at = 0").run();
    } finally {
      inspection.close();
    }
    await call("/workspace", 401, { session: other });
    await login("owner-a");
    for (let attempt = 1; attempt < 10; attempt++) {
      await login("owner-a", 401, undefined, frontend, wrongPassword);
    }
    await login("owner-a", 429);

    await stop();
    const https = "https://ops.example.test";
    await start(https);
    const concurrent = await Promise.all([
      login("owner-a", 200, undefined, https),
      login("owner-a", 200, undefined, https),
    ]);
    for (const secure of concurrent) {
      assert.match(secure.cookieHeader, /^__Host-kitchen_session=/);
      assert.match(secure.cookieHeader, /; Secure/);
    }
    const results = await Promise.all(concurrent.map(({ cookie }) => fetch(api + "/auth/session", { headers: { Cookie: cookie } })));
    assert.deepEqual(results.map(response => response.status).sort(), [200, 401]);

    await stop();
    const createdBranch = spawnSync(process.execPath, [resolve("dist/create-branch.js"), "south", "South branch"], {
      cwd: directory, env, encoding: "utf8",
    });
    assert.equal(createdBranch.status, 0, createdBranch.stderr);
    const migratedDb = new DatabaseSync(database);
    const { lastInsertRowid: archivedId } = migratedDb.prepare(
      "INSERT INTO items (name, category, unit, minimum, branch_id, is_ingredient) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("Archived Menu Drink", "Coffee", "cup", 0, "south", 0);
    migratedDb.close();
    create("south-user", "south");
    await start();
    const admin = await login("owner-a");
    const operator = await login("south-user");
    const adminWrite = { session: admin, origin: frontend, method: "POST" };
    const operatorRead = { session: operator };
    const operatorWrite = { ...operatorRead, origin: frontend, method: "POST" };
    const attendanceCsv = "User ID,Date,Clock In,Clock Out,Status\n001,2026-11-28,08:00:00,,Normal";
    await call("/attendance/preview?branchId=south", 403, {
      ...operatorWrite, payload: { csv: attendanceCsv },
    });
    const { body: attendancePreview } = await call("/attendance/preview?branchId=south", 200, {
      ...adminWrite, payload: { csv: attendanceCsv },
    });
    assert.equal(attendancePreview.rows[0].scannerUserId, "001");
    assert.deepEqual(attendancePreview.rows[0].flags, ["missing_clock_out"]);
    assert.deepEqual((await call("/branches", 200, operatorRead)).body, {
      branches: [{ id: "south", name: "South branch" }], canViewAll: false, defaultBranchId: "south",
    });
    assert.equal((await call("/branches", 200, { session: admin })).body.defaultBranchId, "all");
    const { body: added } = await call("/inventory/items?branchId=south", 201, {
      ...adminWrite, payload: { ...fields, name: "South flour" },
    });
    const southItem = added.workspace.items[0];
    assert.equal(southItem.branchId, "south");
    await call("/inventory/movements?branchId=south", 404, {
      ...operatorWrite, payload: { item: Number(archivedId), quantity: 1, kind: "Receive", reason: "Archived test" },
    });
    await call("/inventory/movements?branchId=south", 409, {
      ...operatorWrite, payload: { item: southItem.id, quantity: 0.25, kind: "Use", reason: "Recipe prep" },
    });
    await call("/inventory/items?branchId=all", 400, { ...adminWrite, payload: fields });
    await call("/inventory/items?branchId=main", 403, { ...operatorWrite, payload: fields });
    const { body: main } = await call("/workspace?branchId=main", 200, { session: admin });
    const mainItem = main.items[0];
    assert.ok(main.items.every(item => item.branchId === "main"));
    assert.deepEqual((await call("/workspace", 200, operatorRead)).body.items, [southItem]);
    assert.deepEqual((await call("/workspace?branchId=south", 200, operatorRead)).body.logs, []);
    await call("/activity?branchId=south", 403, operatorRead);
    await call("/activity", 403, operatorRead);
    await call("/admin/stores", 403, operatorRead);
    await call("/admin/pos/products", 403, operatorRead);
    await call("/admin/pos/products/import", 403, operatorWrite);
    await call("/admin/pos/products", 200, { session: admin });
    await call("/admin/pos/receipts/sync", 503, adminWrite);
    await call("/admin/stores", 403, { ...operatorWrite, payload: { id: "denied", name: "Denied" } });
    await call("/admin/stores/south", 403, { ...operatorWrite, method: "PATCH", payload: { name: "Denied" } });
    const all = (await call("/workspace?branchId=all", 200, { session: admin })).body;
    assert.equal(all.items.length, main.items.length + 1);
    assert.deepEqual(all.items.find(item => item.branchId === "south"), southItem);
    for (const path of ["/workspace", "/inventory/items", "/inventory/movements", "/purchase-orders", "/staff", "/shifts", "/activity", "/reports", "/reports/export/csv", "/sales", "/sales/export/csv"]) {
      await call(path + "?branchId=main", 403, operatorRead);
      await call(path + "?branchId=all", 403, operatorRead);
    }
    const { body: ownSales } = await call("/sales?branchId=south&from=2026-11-27&to=2026-11-27", 200, operatorRead);
    assert.deepEqual(ownSales.branches, [{ id: "south", name: "South branch", totals: null }]);
    assert.equal(ownSales.configured, false);
    await call("/inventory/items/" + mainItem.id + "?branchId=south", 404, { ...operatorWrite, method: "DELETE" });
    const order = { supplier: "Branch supplier", item: mainItem.id, quantity: 2, unitCost: 15.25 };
    await call("/purchase-orders?branchId=south", 404, { ...operatorWrite, payload: order });
    await call("/purchase-orders?branchId=main", 201, { ...adminWrite, payload: order });
    const { body: southOrder } = await call("/purchase-orders?branchId=south", 201, { ...operatorWrite, payload: { ...order, item: southItem.id } });
    assert.deepEqual(southOrder.workspace.logs, []);
    const southId = southOrder.workspace.orders[0].id;
    await call("/purchase-orders/" + southId + "?branchId=main", 404, { session: admin });
    await call("/shifts?branchId=south", 404, { ...adminWrite, payload: { staff: 1, day: "2026-11-27", start: "09:00", end: "17:00" } });
    const audit = await call("/activity?branchId=south&q=south+branch&from=2000-01-01&to=2099-12-31&limit=1&page=2", 200, { session: admin });
    assert.equal(audit.body.total, 2);
    assert.equal(audit.body.rows.length, 1);
    assert.deepEqual({ branch: audit.body.rows[0].branchId, actor: audit.body.rows[0].actor }, { branch: "south", actor: "owner-a" });

    await call("/inventory/movements?branchId=south", 201, {
      ...operatorWrite, payload: { item: southItem.id, quantity: 1.5, kind: "Receive", reason: "Delivery" },
    });
    const { body: consumed } = await call("/inventory/movements?branchId=south", 201, {
      ...operatorWrite, payload: { item: southItem.id, quantity: 0.25, kind: "Use", reason: "Recipe prep" },
    });
    assert.equal(consumed.workspace.items[0].onHand, 1.25);
    assert.equal(consumed.workspace.movements[0].quantity, -0.25);
    const { body: transferred } = await call("/staff/1?branchId=main", 200, {
      ...adminWrite, method: "PATCH", payload: { name: "Existing staff", role: "Lead cook", team: "south" },
    });
    assert.equal(transferred.workspace.staff.length, 0);
    const { body: southStaff } = await call("/staff?branchId=south", 200, operatorRead);
    assert.deepEqual(southStaff[0], { id: 1, name: "Existing staff", role: "Lead cook", team: "south", branchId: "south" });
    const { body: operatorWorkspace } = await call("/workspace?branchId=south", 200, operatorRead);
    assert.equal(Object.hasOwn(operatorWorkspace.staff[0], "salary"), false);
    await call("/staff/1?branchId=south", 403, {
      ...operatorWrite, method: "PATCH", payload: { name: "Existing staff", role: "Lead cook", salary: 1 },
    });
    const returnToMain = { name: "Existing staff", role: "Lead cook", team: "main" };
    await call("/staff/1?branchId=south", 403, { ...operatorWrite, method: "PATCH", payload: returnToMain });
    const shiftPayload = { staff: 1, day: "2026-11-27", start: "09:00", end: "17:00" };
    await call("/shifts?branchId=south", 403, { ...operatorWrite, payload: shiftPayload });
    await call("/shifts?branchId=south", 201, { ...adminWrite, payload: shiftPayload });
    await call("/staff/1?branchId=south", 409, { ...adminWrite, method: "PATCH", payload: returnToMain });
    const { body: report } = await call("/reports?branchId=all", 200, { session: admin });
    assert.equal(report.totals.orders, 2);
    assert.equal(report.totals.knownCost, 61);
    assert.deepEqual(report.rows.map(row => [row.id, row.orders]), [["main", 1], ["south", 1]]);
    const { body: single } = await call("/reports?branchId=south", 200, operatorRead);
    assert.equal(single.totals.knownCost, 30.5);
    assert.deepEqual(single.rows.map(row => row.id), ["south"]);
    for (const [format, mime, prefix] of [
      ["csv", "text/csv", '"Branch"'], ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "PK"],
      ["pdf", "application/pdf", "%PDF-"],
    ]) {
      const response = await fetch(api + "/reports/export/" + format + "?branchId=south", { headers: { Cookie: operator.cookie } });
      assert.equal(response.status, 200);
      assert.ok(response.headers.get("content-type").startsWith(mime));
      assert.match(response.headers.get("content-disposition"), /495-kitchen-south-orders/);
      const file = Buffer.from(await response.arrayBuffer());
      assert.ok(file.toString("utf8").replace(/^\uFEFF/, "").startsWith(prefix));
      if (format === "csv") {
        assert.match(file.toString("utf8"), /South branch/);
        assert.doesNotMatch(file.toString("utf8"), /Main branch/);
      }
    }
    const dateFixture = new DatabaseSync(database);
    try {
      const updateMove = dateFixture.prepare("UPDATE movements SET time = ? WHERE id = ?");
      updateMove.run("2026-11-27T15:59:59.999Z", consumed.workspace.movements[0].id);
      updateMove.run("2026-11-27T16:00:00.000Z", consumed.workspace.movements[1].id);
      const updateOrderEvent = dateFixture.prepare("UPDATE activity SET time = ? WHERE branch_id = ? AND title = 'Purchase order created'");
      updateOrderEvent.run("2026-11-27T15:59:59.999Z", "south");
      updateOrderEvent.run("2026-11-27T16:00:00.000Z", "main");
    } finally {
      dateFixture.close();
    }
    const range = "&from=2026-11-27&to=2026-11-27";
    const ledger = await call("/workspace?branchId=south&view=movements" + range, 200, operatorRead);
    assert.deepEqual(ledger.body.movements.map(move => move.id), [consumed.workspace.movements[0].id]);
    assert.equal(ledger.body.items[0].onHand, 1.25);
    assert.equal(ledger.body.moreMovements, false);
    await call("/workspace?branchId=south&view=movements&from=2026-11-28&to=2026-11-27", 400, operatorRead);
    const schedule = await call("/workspace?branchId=south&view=team" + range, 200, operatorRead);
    assert.deepEqual(schedule.body.shifts.map(shift => shift.day), ["2026-11-27"]);
    const dashboard = await call("/overview?branchId=south" + range, 200, { session: admin });
    assert.deepEqual(dashboard.body.shifts.map(shift => shift.day), ["2026-11-27"]);
    assert.ok(dashboard.body.logs.some(log => log.title === "Purchase order created"));
    const rangedOrders = await call("/reports?branchId=all" + range, 200, { session: admin });
    assert.deepEqual(rangedOrders.body.rows.map(row => [row.id, row.orders]), [["main", 0], ["south", 1]]);
    const rangedExport = await fetch(api + "/reports/export/csv?branchId=all" + range, { headers: { Cookie: admin.cookie } });
    assert.equal(rangedExport.status, 200);
    assert.match(await rangedExport.text(), /"South branch",1,1,0,0,0,30\.5,"2026-11-27","2026-11-27"/);
    const adminEdit = { ...adminWrite, method: "PATCH" };
    const { body: stores } = await call("/admin/stores", 201, { ...adminWrite, payload: { id: "east", name: "East store" } });
    assert.ok(stores.some(store => store.id === "east" && store.active));
    await call("/admin/stores", 409, { ...adminWrite, payload: { id: "east", name: "Duplicate" } });
    await call("/admin/stores/east", 200, { ...adminEdit, payload: { name: "East Kitchen", active: false } });
    const { body: activeBranches } = await call("/branches", 200, { session: admin });
    assert.deepEqual(activeBranches.branches.map(branch => branch.id), ["main", "south"]);
    const { body: storeAudit } = await call("/activity?branchId=all&q=store+deactivated", 200, { session: admin });
    assert.ok(storeAudit.rows.some(row => row.branchId === "east" && row.branchName === "East Kitchen"));
    await call("/admin/stores/south", 200, { ...adminEdit, payload: { active: false } });
    await call("/admin/stores/main", 200, { ...adminEdit, payload: { active: false } });
    await call("/workspace?branchId=south", 403, operatorRead);
    assert.deepEqual((await call("/branches", 200, { session: admin })).body, {
      branches: [], canViewAll: true, defaultBranchId: "all",
    });
    await call("/admin/stores/south", 200, { ...adminEdit, payload: { active: true } });
    assert.deepEqual((await call("/workspace?branchId=south", 200, operatorRead)).body.items, [{ ...southItem, onHand: 1.25 }]);
    await stop();
    create("staff-test", "south");
    const staffDb = new DatabaseSync(database);
    try {
      staffDb.prepare("UPDATE accounts SET staff_id = 1, must_change_password = 1 WHERE username = ?").run("staff-test");
    } finally {
      staffDb.close();
    }
    await start();
    const signInStaff = async (secret, status = 200) => {
      const { body, response } = await call("/auth/login?include=branches", status, {
        method: "POST", origin: frontend, payload: { username: "staff-test", password: secret },
      });
      return { ...body, cookie: response.headers.get("set-cookie")?.split(";")[0] };
    };
    const pendingStaff = await signInStaff(password, 403);
    assert.equal(pendingStaff.cookie, undefined);
    assert.equal(pendingStaff.code, "STAFF_PASSWORD_SETUP_REQUIRED");
    const activate = (current, newPassword, status) => call("/auth/activate-staff", status, {
      method: "POST", origin: frontend, payload: { username: "staff-test", password: current, newPassword },
    });
    await activate(wrongPassword, password, 401);
    await activate(password, "1234567", 400);
    await activate(password, "123456789", 400);
    const newStaffPassword = randomBytes(6).toString("base64url");
    const activated = await activate(password, newStaffPassword, 200);
    assert.equal(activated.response.headers.get("set-cookie"), null);
    await call("/auth/session", 401);
    await signInStaff(password, 401);
    const signedIn = await signInStaff(newStaffPassword);
    assert.equal(signedIn.staffAccount, true);
    assert.equal(signedIn.access.defaultBranchId, "south");
    const ownSchedule = await call("/staff-schedule?branchId=south", 200, { session: signedIn });
    assert.deepEqual(ownSchedule.body.map(shift => shift.day), ["2026-11-27"]);
    await call("/staff?branchId=south", 403, { session: signedIn });
    await call("/workspace?branchId=south", 403, { session: signedIn });
    const closurePath = "/schedule-closures?branchId=south";
    const closure = { day: "2026-11-28", reason: "Maintenance" };
    await call(closurePath, 403, { ...operatorWrite, payload: closure });
    await call(closurePath, 409, { ...adminWrite, payload: { ...closure, day: shiftPayload.day } });
    await call(closurePath, 201, { ...adminWrite, payload: closure });
    const planner = await call("/workspace?branchId=all&view=schedule&from=2026-11-23&to=2026-11-29", 200, { session: admin });
    assert.deepEqual(planner.body.closures, [{ branchId: "south", ...closure }]);
    await call("/shifts?branchId=south", 409, { ...adminWrite, payload: { ...shiftPayload, day: closure.day } });
    const copy = { source: shiftPayload.day, target: closure.day, days: 1 };
    await call("/schedule-copy?branchId=south", 409, { ...adminWrite, payload: copy });
    await call("/schedule-closures/2026-11-28?branchId=south", 200, { ...adminWrite, method: "DELETE" });
    await call("/schedule-copy?branchId=south", 201, { ...adminWrite, payload: copy });
    const copied = await call("/staff-schedule?branchId=south", 200, { session: signedIn });
    assert.deepEqual(copied.body.map(shift => shift.day), [shiftPayload.day, closure.day]);
    const recordPath = "/staff/1/record?branchId=south";
    const payrollPath = "/staff/1/payroll-record?branchId=south";
    const feedbackPath = "/staff/1/feedback?branchId=south";
    const tin = "123-456-789";
    await call(recordPath, 403, operatorRead);
    await call(payrollPath, 403, { ...operatorWrite, method: "PATCH", payload: { tin } });
    await call(feedbackPath, 403, { ...operatorWrite, payload: { day: shiftPayload.day, note: "Observation" } });
    await call(payrollPath, 200, { ...adminEdit, payload: { tin, philhealth: "100000005678", rdo: "113" } });
    await call(feedbackPath, 201, { ...adminWrite, payload: {
      day: shiftPayload.day, category: "Conduct concern", note: "Follow up on the closing checklist.",
    } });
    const staffRecord = (await call(recordPath, 200, { session: admin })).body;
    assert.equal(staffRecord.payroll.tin, "••••-789");
    assert.equal(staffRecord.payroll.philhealth, "••••5678");
    assert.equal(staffRecord.feedback[0].actor, "owner-a");
    assert.equal(staffRecord.feedback[0].category, "Conduct concern");
    const encryptedDb = new DatabaseSync(database, { readOnly: true });
    try {
      const row = encryptedDb.prepare("SELECT payload FROM staff_payroll_records WHERE staff_id = 1").get();
      assert.ok(!row.payload.includes(tin) && !row.payload.includes("closing checklist"));
    } finally {
      encryptedDb.close();
    }
    const reorderPath = "/inventory/items/" + southItem.id + "/minimum";
    await call(reorderPath + "?branchId=main", 404, {
      ...adminWrite, method: "PATCH", payload: { minimum: 2.75 },
    });
    await call(reorderPath + "?branchId=south", 400, {
      ...adminWrite, method: "PATCH", payload: { minimum: 2.751 },
    });
    const { body: reordered } = await call(reorderPath + "?branchId=south", 200, {
      ...adminWrite, method: "PATCH", payload: { minimum: 2.75 },
    });
    assert.equal(reordered.workspace.items.find(item => item.id === southItem.id).minimum, 2.75);
    assert.equal(reordered.workspace.items.find(item => item.id === southItem.id).name, southItem.name);
  } finally {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
});
