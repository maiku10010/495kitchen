import { Router } from "express";
import { branchAccess, validBranchId } from "./branches.js";
import { createLoyverseClient } from "./loyverse.js";
import { createPosCatalog, PosError } from "./pos-catalog.js";
import { createReceiptSync } from "./pos-receipts.js";
import type { Store } from "./store.js";

export function createPosIntegration(db: Store, client: ReturnType<typeof createLoyverseClient>, startAt?: string) {
  const catalog = createPosCatalog(db, client);
  const receipts = createReceiptSync(db, client, startAt);
  const router = Router();
  router.use(async (_req, res, next) => {
    const access = await branchAccess(db, res.locals.session.username);
    if (!access.canViewAll) throw new PosError(403, "Administrator access is required.");
    res.locals.posBranches = new Set(access.branches.map(branch => branch.id));
    next();
  });

  router.get("/products", async (_req, res) => res.json({ ...await catalog.list(), polling: receipts.configured }));
  router.post("/products/import", async (_req, res) => res.json(await catalog.importCatalog()));
  router.post("/products", async (req, res) => res.status(201).json(await catalog.save(undefined, req.body)));
  router.patch("/products/:id", async (req, res) => res.json(await catalog.save(req.params.id, req.body)));
  router.post("/products/:id/publish", async (req, res) => {
    await catalog.publish(req.params.id);
    res.json({ synced: true });
  });
  router.get("/products/:id/recipe/:branch", async (req, res) => {
    const branch = req.params.branch;
    if (!validBranchId(branch) || !res.locals.posBranches.has(branch)) throw new PosError(404, "Branch not found.");
    res.json(await catalog.recipe(req.params.id, branch));
  });
  router.put("/products/:id/recipe/:branch", async (req, res) => {
    const branch = req.params.branch;
    if (!validBranchId(branch) || !res.locals.posBranches.has(branch)) throw new PosError(404, "Branch not found.");
    res.json(await catalog.saveRecipe(req.params.id, branch, req.body));
  });
  router.post("/receipts/sync", async (_req, res) => res.json(await receipts.sync()));
  function startPolling() {
    if (!receipts.configured) return;
    const poll = () => {
      void receipts.sync().catch(error => console.error("Loyverse inventory polling:", error instanceof Error ? error.message : "Unknown failure"));
    };
    const timer = setInterval(poll, 60000);
    timer.unref();
    poll();
  }
  return { router, startPolling, catalog, receipts };
}
