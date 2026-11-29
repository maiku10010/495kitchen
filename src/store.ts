import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "./generated/prisma/client.js";
import { openDatabase } from "./database.js";
import { supabaseRootCa } from "./supabase-ca.js";

export type { SQLInputValue };
type Row = Record<string, SQLOutputValue>;

export async function openStore() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const url = process.env.DATABASE_URL;
  const sqlite = url === undefined ? openDatabase(process.env.DATABASE_PATH ?? "data/operations.sqlite") : null;
  let connection: URL | undefined;
  if (url !== undefined) {
    try {
      connection = new URL(url);
      if (!["postgres:", "postgresql:"].includes(connection.protocol)) throw new Error();
    } catch {
      throw new Error("DATABASE_URL must be a valid Postgres connection string.");
    }
  }
  const useBundledCa = process.env.VERCEL === "1" &&
    connection?.hostname.endsWith(".pooler.supabase.com");
  if (connection && useBundledCa) {
    // pg reads sslrootcert as a filesystem path. A local path cannot travel with the URL.
    connection.searchParams.delete("sslrootcert");
    connection.searchParams.delete("sslmode");
  } else {
    connection?.searchParams.set("sslmode", "verify-full");
  }
  const prisma = connection === undefined ? null : new PrismaClient({ adapter: new PrismaPg({
    connectionString: connection.href,
    ...(useBundledCa ? { ssl: { ca: supabaseRootCa, rejectUnauthorized: true } } : {}),
    max: 5,
    connectionTimeoutMillis: 5000,
  }, { schema: "kitchen" }) });
  const context = new AsyncLocalStorage<Prisma.TransactionClient | "sqlite">();
  let queue = Promise.resolve();
  const client = () => {
    const current = context.getStore();
    return current && current !== "sqlite" ? current : prisma!;
  };

  if (prisma) {
    try {
      await prisma.$queryRaw`SELECT id FROM kitchen.branches LIMIT 1`;
    } catch (error) {
      const failure = error as {
        code?: unknown;
        meta?: { code?: unknown; driverAdapterError?: { cause?: { kind?: unknown; originalCode?: unknown } } };
      };
      const cause = failure?.meta?.driverAdapterError?.cause;
      const codes = [failure?.code, failure?.meta?.code, cause?.originalCode, cause?.kind]
        .filter((code): code is string => typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code));
      console.error("Operations database startup check failed", { codes });
      await prisma.$disconnect();
      throw new Error("Could not connect to the operations schema through DATABASE_URL.");
    }
  }

  async function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action);
    queue = result.then(() => {}, () => {});
    return result;
  }

  function prepare(sql: string) {
    const fragments = sql.replace(/\b(FROM|JOIN|INTO|UPDATE) (items|orders|movements|staff|shifts|schedule_closures|staff_payroll_records|activity|accounts|branches|branch_memberships|pos_products|loyverse_product_mappings|pos_product_branches|product_recipes|loyverse_receipts|loyverse_receipt_lines|loyverse_receipt_review|loyverse_receipt_cursors)\b/g, "$1 kitchen.$2").split("?");
    async function execute(method: "get" | "all" | "run", values: SQLInputValue[]) {
      const current = context.getStore();
      if (sqlite) {
        const executeSqlite = async () => sqlite.prepare(sql)[method](...values);
        return current ? executeSqlite() : serial(executeSqlite);
      }
      const statement = Prisma.sql(fragments, ...values);
      if (method === "run") return { changes: await client().$executeRaw(statement) };
      const rows = await client().$queryRaw<Row[]>(statement);
      return method === "get" ? rows[0] : rows;
    }
    return {
      get: (...values: SQLInputValue[]) => execute("get", values) as Promise<Row | undefined>,
      all: (...values: SQLInputValue[]) => execute("all", values) as Promise<Row[]>,
      run: (...values: SQLInputValue[]) => execute("run", values) as Promise<{ changes: number | bigint }>,
    };
  }

  async function transaction<T>(action: () => Promise<T>, mode: "read" | "write" = "write"): Promise<T> {
    if (sqlite) return serial(async () => {
      sqlite.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        const result = await context.run("sqlite", action);
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    });
    return prisma!.$transaction(async tx => {
      if (mode === "write") await tx.$queryRaw`SELECT pg_advisory_xact_lock(495, 1)::text`;
      return context.run(tx, action);
    }, { isolationLevel: mode === "read" ? "RepeatableRead" : "ReadCommitted", maxWait: 5000, timeout: 15000 });
  }

  const accounts = {
    async find(username: string) {
      if (prisma) return client().account.findUnique({ where: { username }, select: { id: true, salt: true, passwordHash: true } });
      const row = await prepare("SELECT id, salt, password_hash FROM accounts WHERE username = ?").get(username);
      return row ? { id: Number(row.id), salt: String(row.salt), passwordHash: String(row.password_hash) } : null;
    },
    async create(username: string, salt: string, passwordHash: string, branches: string[] = []) {
      return transaction(async () => {
        for (const branch of branches) {
          if (!await prepare("SELECT id FROM branches WHERE id = ? AND active = 1").get(branch)) {
            throw new Error(`No active branch has ID ${branch}.`);
          }
        }
        const account = await prepare(`
          INSERT INTO accounts (username, salt, password_hash, access_role) VALUES (?, ?, ?, ?)
          ON CONFLICT(username) DO NOTHING RETURNING id
        `).get(username, salt, passwordHash, branches.length ? "branch" : "admin");
        if (!account) return false;
        for (const branch of branches) {
          await prepare("INSERT INTO branch_memberships (account_id, branch_id) VALUES (?, ?)").run(account.id, branch);
        }
        return true;
      });
    },
  };

  const sessions = {
    async removeForAccount(accountId: number) {
      if (prisma) await client().session.deleteMany({ where: { accountId } });
      else await prepare("DELETE FROM sessions WHERE account_id = ?").run(accountId);
    },
    async find(tokenHash: string, now: number) {
      if (prisma) {
        const row = await client().session.findFirst({
          where: { tokenHash, expiresAt: { gt: BigInt(now) } },
          select: { account: { select: { username: true } } },
        });
        return row?.account.username;
      }
      const row = await prepare(`SELECT accounts.username FROM sessions JOIN accounts ON accounts.id = sessions.account_id
        WHERE sessions.token_hash = ? AND expires_at > ?`).get(tokenHash, now);
      return row ? String(row.username) : undefined;
    },
    async replace(accountId: number, tokenHash: string, expiry: number) {
      if (prisma) {
        const expiresAt = BigInt(expiry);
        await client().session.upsert({ where: { accountId }, create: { accountId, tokenHash, expiresAt }, update: { tokenHash, expiresAt } });
        return;
      }
      await prepare(`INSERT INTO sessions (account_id, token_hash, expires_at) VALUES (?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET token_hash = excluded.token_hash, expires_at = excluded.expires_at`)
        .run(accountId, tokenHash, expiry);
    },
    async remove(tokenHash: string) {
      if (prisma) await client().session.deleteMany({ where: { tokenHash } });
      else await prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    },
  };

  async function close() {
    sqlite?.close();
    await prisma?.$disconnect();
  }
  return { prepare, transaction, accounts, sessions, close };
}

export type Store = Awaited<ReturnType<typeof openStore>>;
