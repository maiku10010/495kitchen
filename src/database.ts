import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migratePos } from "./pos-sqlite.js";
export function transaction<T>(db: DatabaseSync, action: () => T, mode: "read" | "write" = "write"): T {
  db.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrateIngredientInventory(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE items ADD COLUMN is_ingredient INTEGER NOT NULL DEFAULT 1 CHECK (is_ingredient IN (0, 1));
    DROP TRIGGER staff_branch_fixed;
    CREATE TRIGGER staff_branch_valid BEFORE UPDATE OF branch_id ON staff
      WHEN NEW.branch_id IS NOT OLD.branch_id AND (
        NEW.branch_id IS NULL OR EXISTS (SELECT 1 FROM shifts WHERE staff = OLD.id)
      ) BEGIN SELECT RAISE(ABORT, 'Team transfer requires a branch and no existing shifts'); END;
    PRAGMA user_version = 6;
  `);
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");

  transaction(db, () => {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
<<<<<<< HEAD
    if (version === 7 || version === 8) return;
=======
    if (version === 7 || version === 8 || version === 9) return;
>>>>>>> 3906762 (schedule trackers implemented)
    if (version === 6) return migratePos(db);
    if (version === 5) {
      migrateIngredientInventory(db);
      return migratePos(db);
    }
    if (version !== 0 && version !== 2 && version !== 3 && version !== 4) throw new Error("Unsupported database schema. Set DATABASE_PATH to an operations database or a new file.");
    if (version === 0) db.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        unit TEXT NOT NULL,
        minimum INTEGER NOT NULL CHECK (minimum >= 0),
        cost INTEGER CHECK (cost >= 0)
      ) STRICT;
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier TEXT NOT NULL,
        item INTEGER NOT NULL REFERENCES items(id),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        received INTEGER NOT NULL DEFAULT 0 CHECK (received BETWEEN 0 AND quantity),
        unit_cost INTEGER CHECK (unit_cost >= 0),
        status TEXT NOT NULL DEFAULT 'Pending approval'
          CHECK (status IN ('Pending approval', 'Approved', 'Received'))
      ) STRICT;
      CREATE TABLE movements (
        id TEXT NOT NULL PRIMARY KEY,
        item INTEGER NOT NULL REFERENCES items(id),
        quantity INTEGER NOT NULL CHECK (quantity <> 0),
        reason TEXT NOT NULL,
        time TEXT NOT NULL,
        purchase_order INTEGER UNIQUE REFERENCES orders(id)
      ) STRICT;
      CREATE TABLE staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        role TEXT NOT NULL
      ) STRICT;
      CREATE TABLE shifts (
        id TEXT NOT NULL PRIMARY KEY,
        staff INTEGER NOT NULL REFERENCES staff(id),
        day TEXT NOT NULL,
        start TEXT NOT NULL,
        end TEXT NOT NULL CHECK (end > start)
      ) STRICT;
      CREATE INDEX shifts_staff_day ON shifts(staff, day);
      CREATE INDEX movements_item ON movements(item);
      CREATE INDEX orders_item ON orders(item);
      CREATE TABLE activity (
        id TEXT NOT NULL PRIMARY KEY,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        time TEXT NOT NULL
      ) STRICT;

    `);
    if (version === 0 || version === 2) db.exec(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL
      ) STRICT;
      CREATE TABLE sessions (
        account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL
      ) STRICT;
    `);
    if (version !== 4) db.exec(`
      ALTER TABLE staff ADD COLUMN salary INTEGER CHECK (salary BETWEEN 0 AND 1000000000);
      ALTER TABLE staff ADD COLUMN team TEXT CHECK (length(trim(team)) BETWEEN 1 AND 80);
    `);
    db.exec(`
      CREATE TABLE branches (
        id TEXT NOT NULL PRIMARY KEY CHECK (id <> 'all'),
        name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
      ) STRICT;
      INSERT INTO branches (id, name) VALUES ('main', 'Main branch');
      ALTER TABLE accounts ADD COLUMN access_role TEXT NOT NULL DEFAULT 'admin' CHECK (access_role IN ('admin', 'branch'));
      CREATE TABLE branch_memberships (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL REFERENCES branches(id),
        PRIMARY KEY (account_id, branch_id)
      ) STRICT;
      CREATE INDEX branch_memberships_branch ON branch_memberships(branch_id);
      ALTER TABLE activity ADD COLUMN actor TEXT;
    `);
    for (const table of ["items", "orders", "movements", "staff", "shifts", "activity"]) {
      db.exec(`
        ALTER TABLE ${table} ADD COLUMN branch_id TEXT REFERENCES branches(id);
        UPDATE ${table} SET branch_id = 'main';
        CREATE TRIGGER ${table}_branch_required BEFORE INSERT ON ${table}
          WHEN NEW.branch_id IS NULL BEGIN SELECT RAISE(ABORT, 'Branch is required'); END;
        CREATE TRIGGER ${table}_branch_fixed BEFORE UPDATE OF branch_id ON ${table}
          WHEN NEW.branch_id IS NOT OLD.branch_id BEGIN SELECT RAISE(ABORT, 'Branch cannot change'); END;
      `);
    }
    for (const [table, key, target] of [
      ["orders", "item", "items"], ["movements", "item", "items"],
      ["movements", "purchase_order", "orders"], ["shifts", "staff", "staff"],
    ]) {
      for (const [operation, event] of [["insert", "INSERT"], ["update", `UPDATE OF ${key}`]]) {
        db.exec(`
          CREATE TRIGGER ${table}_${key}_branch_${operation} BEFORE ${event} ON ${table}
            WHEN NEW.${key} IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM ${target} WHERE id = NEW.${key} AND branch_id = NEW.branch_id
            ) BEGIN SELECT RAISE(ABORT, 'Referenced record must belong to the same branch'); END;
        `);
      }
    }
    db.exec(`
      CREATE INDEX items_branch ON items(branch_id, id);
      CREATE INDEX orders_branch ON orders(branch_id, id);
      CREATE INDEX movements_branch_time ON movements(branch_id, time DESC, id DESC);
      CREATE INDEX staff_branch ON staff(branch_id, id);
      CREATE INDEX shifts_branch_day ON shifts(branch_id, day, start);
      CREATE INDEX activity_branch_time ON activity(branch_id, time DESC, id DESC);
      CREATE INDEX activity_time ON activity(time DESC, id DESC);
    `);
    migrateIngredientInventory(db);
    migratePos(db);
  });
  transaction(db, () => {
<<<<<<< HEAD
    if (db.prepare("PRAGMA user_version").get()?.user_version === 8) return;
    db.exec(`
      ALTER TABLE accounts ADD COLUMN staff_id INTEGER REFERENCES staff(id) ON DELETE RESTRICT;
      ALTER TABLE accounts ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
      CREATE UNIQUE INDEX accounts_staff_id ON accounts(staff_id);
      PRAGMA user_version = 8;
=======
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 9) return;
    if (version === 7) {
      db.exec(`
        ALTER TABLE accounts ADD COLUMN staff_id INTEGER REFERENCES staff(id) ON DELETE RESTRICT;
        ALTER TABLE accounts ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
        CREATE UNIQUE INDEX accounts_staff_id ON accounts(staff_id);
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedule_closures (
        branch_id TEXT NOT NULL REFERENCES branches(id),
        day TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 160),
        PRIMARY KEY (branch_id, day)
      ) STRICT;
      PRAGMA user_version = 9;
>>>>>>> 3906762 (schedule trackers implemented)
    `);
  });
  return db;
}
