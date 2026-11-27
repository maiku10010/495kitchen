import { existsSync } from "node:fs";
import { createLoyverseClient, LoyverseError } from "./loyverse.js";

try {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const client = createLoyverseClient({ token: process.env.LOYVERSE_ACCESS_TOKEN });
  const stores = await client.stores();
  if (stores.length) console.table(stores);
  else console.log("No active stores were returned for this Loyverse account.");
} catch (error) {
  console.error(error instanceof LoyverseError ? error.message : "Could not list Loyverse stores.");
  process.exitCode = 1;
}
