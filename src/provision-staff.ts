import { randomBytes } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { passwordHash } from "./credentials.js";
import { openStore } from "./store.js";

async function main() {
  if (process.argv.length > 3) throw new Error("Supply at most one branch ID.");
  const branch = process.argv[2] ?? null;
  const db = await openStore();
  let credentialFile: string | undefined;
  try {
    const staff = await db.prepare(`SELECT s.id, s.name, s.branch_id FROM staff s
      JOIN branches b ON b.id = s.branch_id AND b.active = 1
      LEFT JOIN accounts a ON a.staff_id = s.id
      WHERE a.id IS NULL AND s.branch_id = COALESCE(?, s.branch_id) ORDER BY s.id`).all(branch);
    const candidates: { employee: typeof staff[number]; username: string; password: string; salt: string; hash: string }[] = [];
    for (const employee of staff) {
      const password = randomBytes(24).toString("base64url");
      const salt = randomBytes(16).toString("hex");
      const hash = (await passwordHash(password, salt)).toString("hex");
      candidates.push({ employee, username: `staff-${employee.id}`, password, salt, hash });
    }
    if (!candidates.length) {
      console.log("No unlinked staff in the selected active branches.");
      return;
    }
    await mkdir("data", { recursive: true });
    const path = join("data", `staff-initial-passwords-${randomBytes(8).toString("hex")}.json`);
    await db.transaction(async () => {
      for (const { employee, username, salt, hash } of candidates) {
        await db.prepare(`INSERT INTO accounts (username, salt, password_hash, access_role, staff_id, must_change_password)
          VALUES (?, ?, ?, 'branch', ?, 1)`).run(username, salt, hash, employee.id);
      }
      const credentials = candidates.map(({ employee, username, password }) => ({
        staffId: employee.id, name: employee.name, branch: employee.branch_id, username, temporaryPassword: password,
      }));
      await writeFile(path, JSON.stringify(credentials, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      credentialFile = path;
    });
    console.log(`Provisioned ${candidates.length} accounts. Temporary credentials: ${path}`);
  } catch (error) {
    if (credentialFile) await unlink(credentialFile);
    throw error;
  } finally {
    await db.close();
  }
}

main().catch(() => {
  console.error("Could not provision staff accounts. Check the migration, database connection, and username availability.");
  process.exitCode = 1;
});
