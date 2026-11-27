import { validBranchId } from "./branches.js";
import { openStore } from "./store.js";

const [id, rawName] = process.argv.slice(2);
const name = rawName?.trim();

try {
  if (!validBranchId(id) || !name || name.length > 80) {
    throw new Error('Usage: npm run branch:create -- branch-id "Branch Name"');
  }
  const db = await openStore();
  try {
    const result = await db.prepare("INSERT INTO branches (id, name) VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(id, name);
    if (!result.changes) throw new Error("That branch ID already exists.");
    console.log(`Created branch ${name} (${id}).`);
  } finally {
    await db.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not create the branch.");
  process.exitCode = 1;
}
