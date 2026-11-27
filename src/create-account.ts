import { randomBytes } from "node:crypto";
import { openStore } from "./store.js";
import { passwordHash, usernameInput } from "./credentials.js";
import { validBranchId } from "./branches.js";

async function createAccount() {
  const username = usernameInput(process.argv[2]);
  const branches = [...new Set(process.argv.slice(3))];
  if (!branches.every(validBranchId)) throw new Error("Supply valid branch IDs after the username.");
  if (!username || process.stdin.isTTY) {
    throw new Error("Supply a username (3–64 letters, numbers, dots, hyphens or underscores) and pipe the password through stdin.");
  }
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > 1026) throw new Error("Password must be 12 characters or longer and at most 1024 bytes.");
  }
  const password = input.replace(/\r?\n$/, "");
  if (password.length < 12 || Buffer.byteLength(password) > 1024) {
    throw new Error("Password must be 12 characters or longer and at most 1024 bytes.");
  }
  const salt = randomBytes(16).toString("hex");
  const hash = await passwordHash(password, salt);
  const db = await openStore();
  try {
    const count = await db.accounts.create(username, salt, hash.toString("hex"), branches);
    if (!count) throw new Error("That username already exists.");
    console.log(`Created workspace account ${username}.`);
  } finally {
    await db.close();
  }
}

try {
  await createAccount();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not create the account.");
  process.exitCode = 1;
}
