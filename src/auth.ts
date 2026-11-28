import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.js";
import { json, Router, type Request, type RequestHandler } from "express";
import { passwordHash, usernameInput } from "./credentials.js";
import { branchAccess } from "./branches.js";

const sessionDuration = 8 * 60 * 60 * 1000;
const tokenPattern = /^[a-f0-9]{64}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const csrfFor = (token: string) => digest("csrf:" + token);

export function configuredOrigin(value = "http://localhost:5173") {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.origin !== value || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) {
    throw new Error("APP_ORIGIN must be an HTTPS origin or a loopback HTTP origin, with no path or trailing slash.");
  }
  return url;
}

export function apiBoundary(origin: URL, proxyTargetHost?: string): RequestHandler {
  return (req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    });
    const host = req.get("Host");
    const source = req.get("Origin");
    const site = req.get("Sec-Fetch-Site");
    const read = req.method === "GET" || req.method === "HEAD";
    if (!host || (host !== origin.host && host !== proxyTargetHost && host !== `127.0.0.1:${req.socket.localPort}`)) {
      res.status(403).json({ error: "Request host is not allowed." });
      return;
    }
    if ((source !== undefined && source !== origin.origin) ||
        (site !== undefined && site !== "same-origin" && site !== "none") ||
        (!read && source !== origin.origin)) {
      res.status(403).json({ error: "Request origin is not allowed." });
      return;
    }
    next();
  };
}

export function authentication(db: Store, origin: URL) {
  const router = Router();
  const secure = origin.protocol === "https:";
  const cookie = secure ? "__Host-kitchen_session" : "kitchen_session";
  const cookieOptions = { httpOnly: true, secure, sameSite: "strict" as const, path: "/" };
  const dummySalt = randomBytes(16).toString("hex");
  const dummyHash = randomBytes(64);
  let attempts = 0;
  let windowEnds = 0;
  let pending = 0;

  async function session(req: Request) {
    const values = req.get("Cookie")?.split(";").map(part => part.trim())
      .filter(part => part.startsWith(cookie + "=")) ?? [];
    if (values.length !== 1) return null;
    const token = values[0].slice(cookie.length + 1);
    if (!tokenPattern.test(token)) return null;
    const tokenHash = digest(token);
    const username = await db.sessions.find(tokenHash, Date.now());
    if (!username) return null;
    const account = await db.prepare("SELECT staff_id, must_change_password FROM accounts WHERE username = ?").get(username);
    if (!account) return null;
    return { username, csrfToken: csrfFor(token), tokenHash, staffId: account.staff_id,
      mustChangePassword: account.must_change_password === 1 };
  }

  const requireSession: RequestHandler = async (req, res, next) => {
    const current = await session(req);
    if (!current) {
      res.status(401).json({ error: "Sign-in required." });
      return;
    }
    const csrf = req.get("X-CSRF-Token");
    if (csrf !== undefined || (req.method !== "GET" && req.method !== "HEAD")) {
      if (!csrf || !tokenPattern.test(csrf) ||
          !timingSafeEqual(Buffer.from(csrf, "hex"), Buffer.from(current.csrfToken, "hex"))) {
        res.status(403).json({ error: "This page's session has changed. Check your sign-in and try again." });
        return;
      }
    }
    res.locals.session = current;
    next();
  };

  router.get("/session", requireSession, async (req, res) => {
    const { username, csrfToken, mustChangePassword, staffId } = res.locals.session;
    const access = req.query.include === "branches" ? await branchAccess(db, username) : undefined;
    res.json({ username, csrfToken, access, staffAccount: staffId != null || undefined, mustChangePassword: mustChangePassword || undefined });
  });

  router.post("/login", json({ limit: "4kb" }), async (req, res) => {
    if (await session(req)) {
      res.status(409).json({ error: "Sign out before signing in again in this browser." });
      return;
    }
    const username = usernameInput(req.body?.username);
    const password = req.body?.password;
    if (!username || typeof password !== "string" || Buffer.byteLength(password) > 1024 || password.length === 0) {
      res.status(400).json({ error: "Enter a valid username and password." });
      return;
    }
    const now = Date.now();
    if (now >= windowEnds) {
      attempts = 0;
      windowEnds = now + 60_000;
    }
    if (attempts >= 10 || pending >= 2) {
      res.set("Retry-After", String(attempts >= 10 ? Math.ceil((windowEnds - now) / 1000) : 1));
      res.status(429).json({ error: "Too many sign-in attempts. Try again shortly." });
      return;
    }
    attempts += 1;
    pending += 1;
    let record;
    let actual: Buffer;
    try {
      record = await db.accounts.find(username);
      actual = await passwordHash(password, record ? String(record.salt) : dummySalt);
    } finally {
      pending -= 1;
    }
    const expected = record ? Buffer.from(record.passwordHash, "hex") : dummyHash;
    if (!timingSafeEqual(actual, expected) || !record) {
      res.status(401).json({ error: "Invalid username or password." });
      return;
    }

    const token = randomBytes(32).toString("hex");
    const created = await db.transaction(async () => {
      if (await session(req)) return false;
      const latest = await db.accounts.find(username);
      if (latest?.passwordHash !== record.passwordHash) return false;
      await db.sessions.replace(record.id, digest(token), Date.now() + sessionDuration);
      return true;
    });
    if (!created) {
      res.status(409).json({ error: "Sign out before signing in again in this browser." });
      return;
    }
    res.cookie(cookie, token, { ...cookieOptions, maxAge: sessionDuration });
    const access = req.query.include === "branches" ? await branchAccess(db, username) : undefined;
    const account = await db.prepare("SELECT staff_id, must_change_password FROM accounts WHERE username = ?").get(username);
    res.json({ username, csrfToken: csrfFor(token), access, staffAccount: account?.staff_id != null || undefined,
      mustChangePassword: account?.must_change_password === 1 || undefined });
  });

  router.post("/change-password", requireSession, json({ limit: "4kb" }), async (req, res) => {
    const { username, tokenHash, mustChangePassword } = res.locals.session;
    if (!mustChangePassword) {
      res.status(409).json({ error: "This account does not require a first-login password change." });
      return;
    }
    const password = req.body?.password;
    if (typeof password !== "string" || password.length < 12 || Buffer.byteLength(password) > 1024) {
      res.status(400).json({ error: "Use a password of at least 12 characters and at most 1024 bytes." });
      return;
    }
    const existing = await db.accounts.find(username);
    if (!existing || (await passwordHash(password, existing.salt)).toString("hex") === existing.passwordHash) {
      res.status(400).json({ error: "Choose a password different from your temporary password." });
      return;
    }
    const salt = randomBytes(16).toString("hex");
    const hash = (await passwordHash(password, salt)).toString("hex");
    const updated = await db.transaction(async () => {
      if (!await db.sessions.find(tokenHash, Date.now())) return false;
      const changed = await db.prepare(`UPDATE accounts SET salt = ?, password_hash = ?, must_change_password = 0
        WHERE username = ? AND must_change_password = 1 AND password_hash = ?`).run(salt, hash, username, existing.passwordHash);
      if (!changed.changes) return false;
      await db.sessions.remove(tokenHash);
      return true;
    });
    if (!updated) {
      res.status(409).json({ error: "The session changed. Sign in again." });
      return;
    }
    res.clearCookie(cookie, cookieOptions);
    res.json({ ok: true });
  });

  router.post("/logout", requireSession, async (_req, res) => {
    await db.sessions.remove(res.locals.session.tokenHash);
    res.clearCookie(cookie, cookieOptions);
    res.json({ ok: true });
  });

  return { router, requireSession };
}
