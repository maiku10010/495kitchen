import express from "express";
import { apiBoundary, authentication, configuredOrigin } from "./auth.js";
import { openStore } from "./store.js";
import { handleApiError, operationsRouter } from "./routes.js";
import { createLoyverseClient } from "./loyverse.js";
import { createPosIntegration } from "./pos.js";

const app = express();
const db = await openStore();
const port = Number(process.env.PORT ?? 3001);
const host = "127.0.0.1";
const origin = configuredOrigin(process.env.APP_ORIGIN);
const auth = authentication(db, origin);
const loyverse = createLoyverseClient({ token: process.env.LOYVERSE_ACCESS_TOKEN, mapping: process.env.LOYVERSE_STORE_MAP });
const pos = createPosIntegration(db, loyverse, process.env.LOYVERSE_INVENTORY_START_AT);

app.disable("x-powered-by");
// Vercel's external rewrite sends the destination hostname as Host.
const proxyTargetHost = process.env.VERCEL === "1" ? "495kitchenbackend.vercel.app" : undefined;
app.use("/api", apiBoundary(origin, proxyTargetHost));

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", service: "495 Kitchen API" });
});

app.use("/api/auth", auth.router);
app.use("/api", auth.requireSession, (req, res, next) => {
  const { mustChangePassword, staffId } = res.locals.session;
  if (mustChangePassword) {
    res.status(403).json({ error: "Change your temporary password before using the app." });
    return;
  }
  const read = req.method === "GET" || req.method === "HEAD";
  if (staffId != null && !(read && ["/branches", "/staff-schedule", "/inventory/items"].includes(req.path)) &&
      !(req.method === "POST" && req.path === "/inventory/movements")) {
    res.status(403).json({ error: "This action is unavailable to staff accounts." });
    return;
  }
  next();
}, express.json({ limit: "16kb" }));
app.use("/api/admin/pos", pos.router);
app.use("/api", operationsRouter(db, loyverse), (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});
app.use(handleApiError);

const server = app.listen(port, host, (error) => {
  if (error) throw error;
  const address = server.address();
  if (address && typeof address !== "string") {
    console.log(`API running at http://${host}:${address.port}`);
  }
  pos.startPolling();
});
