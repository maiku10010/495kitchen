import { randomUUID } from "node:crypto";
import { LoyverseError } from "./loyverse.js";
import { PosError, record, thousandths, type LoyverseClient } from "./pos-catalog.js";
import type { Store } from "./store.js";

type Line = { id: string; variant: string | null; sku: string | null; name: string; quantity: number };
type Receipt = { number: string; type: "SALE" | "REFUND"; store: string; original: string | null; updated: string; created: string; cancelled: boolean; lines: Line[] };
type Snapshot = { product: string; ingredients: { id: number; quantity: number }[] };
const lineKey = (line: Line) => line.variant ?? (line.sku ? "sku:" + line.sku : "unknown:" + line.id);
const timestamp = (value: unknown) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new PosError(400, "Invalid receipt timestamp.");
  return new Date(value).toISOString();
};
const key = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 128 ? value : null;
function parseReceipt(input: unknown): Receipt {
  const value = record(input);
  const number = key(value.receipt_number);
  const store = key(value.store_id);
  const type = value.receipt_type;
  if (!number || !store || (type !== "SALE" && type !== "REFUND") || !Array.isArray(value.line_items)) {
    throw new PosError(400, "Receipt fields are missing.");
  }
  const ids = new Set<string>();
  const lines = value.line_items.map(raw => {
    const entry = record(raw);
    const id = key(entry.id);
    if (!id || ids.has(id)) throw new PosError(400, "Receipt line IDs are missing or repeated.");
    ids.add(id);
    const quantity = typeof entry.quantity === "number" ? Math.abs(entry.quantity) : undefined;
    return { id, variant: key(entry.variant_id), sku: key(entry.sku), name: key(entry.item_name) ?? "Unknown item",
      quantity: thousandths(quantity) };
  });
  return { number, type, store, original: key(value.refund_for), updated: timestamp(value.updated_at ?? value.created_at),
    created: timestamp(value.created_at), cancelled: Boolean(value.cancelled_at), lines };
}

export function createReceiptSync(db: Store, client: LoyverseClient, startAt?: string) {
  const configured = startAt !== undefined && startAt.trim() !== "";
  const start = configured && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(startAt) ? Date.parse(startAt) : NaN;
  const activity = db.prepare("INSERT INTO activity (id, title, detail, time, branch_id, actor) VALUES (?, ?, ?, ?, ?, 'Loyverse POS')");
  const stored = db.prepare("SELECT branch_id, updated_at, payload FROM loyverse_receipts WHERE receipt_number = ?");
  const checked = db.prepare("SELECT detail FROM loyverse_receipt_review WHERE family = ?");
  const currentBalance = db.prepare("SELECT COALESCE(SUM(quantity), 0) AS balance FROM movements WHERE item = ? AND branch_id = ?");
  const movement = db.prepare(`INSERT INTO movements (id, item, quantity, reason, time, branch_id, pos_receipt, pos_line, pos_product)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  async function readRecipe(line: Line, branch: string): Promise<Snapshot | null> {
    const mapping = line.variant
      ? await db.prepare("SELECT product_id FROM loyverse_product_mappings WHERE variant_id = ?").get(line.variant)
      : line.sku ? await db.prepare("SELECT product_id FROM loyverse_product_mappings WHERE sku = ? LIMIT 2").all(line.sku).then(rows => rows.length === 1 ? rows[0] : undefined) : undefined;
    if (!mapping) return null;
    const product = await db.prepare("SELECT name FROM pos_products WHERE id = ?").get(mapping.product_id);
    const rows = await db.prepare(`SELECT ingredient_id, quantity FROM product_recipes
      WHERE product_id = ? AND branch_id = ? ORDER BY ingredient_id`).all(mapping.product_id, branch);
    return rows.length ? { product: String(product!.name), ingredients: rows.map(row => ({ id: Number(row.ingredient_id), quantity: Number(row.quantity) })) } : null;
  }

  async function issue(family: string, branch: string, issues: string[]) {
    if (!issues.length) {
      await db.prepare("DELETE FROM loyverse_receipt_review WHERE family = ?").run(family);
      return;
    }
    const detail = [...new Set(issues)].sort().join(" · ").slice(0, 1200);
    const prior = await checked.get(family);
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO loyverse_receipt_review (family, branch_id, checked_at, detail) VALUES (?, ?, ?, ?)
      ON CONFLICT (family) DO UPDATE SET checked_at = excluded.checked_at, detail = excluded.detail`).run(family, branch, now, detail);
    if (prior?.detail !== detail) await activity.run(randomUUID(), "Loyverse receipt needs review", `Receipt #${family} · ${detail}`, now, branch);
  }

  async function reconcile(family: string, event: string, eventTime: string, fallbackBranch: string) {
    const rows = await db.prepare("SELECT receipt_number, branch_id, payload FROM loyverse_receipts WHERE family = ? ORDER BY receipt_number").all(family);
    const saleRow = rows.find(row => row.receipt_number === family && (JSON.parse(String(row.payload)) as Receipt).type === "SALE");
    const refunds = rows.map(row => JSON.parse(String(row.payload)) as Receipt).filter(row => row.type === "REFUND" && !row.cancelled);
    if (!saleRow) {
      await issue(family, fallbackBranch, refunds.length ? ["Original tracked sale is missing; no stock was restored."] : []);
      return;
    }
    const sale = JSON.parse(String(saleRow.payload)) as Receipt;
    const branch = String(saleRow.branch_id);
    const previouslyApplied = new Map((await db.prepare(`SELECT line_id, variant_key, recipe_snapshot, applied_quantity
      FROM loyverse_receipt_lines WHERE receipt_number = ?`).all(family)).map(row => [String(row.line_id), row]));
    const qty = new Map(sale.lines.map(line => [line.id, sale.cancelled ? 0 : line.quantity]));
    const issues: string[] = [];
    if (!sale.cancelled) {
      for (const refund of refunds) {
        for (const line of refund.lines) {
          let left = line.quantity;
          const exact = sale.lines.find(sold => sold.id === line.id && lineKey(sold) === lineKey(line));
          const candidates = sale.lines.filter(sold => (line.variant ? sold.variant === line.variant : line.sku && sold.sku === line.sku) && sold.id !== exact?.id);
          for (const sold of exact ? [exact, ...candidates] : candidates) {
            const remaining = qty.get(sold.id)!;
            const used = Math.min(left, remaining);
            qty.set(sold.id, remaining - used);
            left -= used;
            if (!left) break;
          }
          if (left) issues.push(`Refund #${refund.number}: unmatched quantity for ${line.name}.`);
        }
      }
    }
    const warnings = new Map<number, string>();
    async function change(line: string, recipe: Snapshot, delta: number, source: string) {
      if (!delta) return;
      for (const ingredient of recipe.ingredients) {
        const amount = BigInt(delta) * BigInt(ingredient.quantity);
        await movement.run(randomUUID(), ingredient.id, amount,
          `${delta < 0 ? "POS Sale Deduction" : "POS Sale Reversal"} · Receipt #${source} · ${recipe.product}`,
          eventTime, branch, source, line, recipe.product);
        const item = await db.prepare("SELECT name, minimum, unit FROM items WHERE id = ? AND branch_id = ?").get(ingredient.id, branch);
        const balance = Number((await currentBalance.get(ingredient.id, branch))!.balance);
        if (balance < 0 || balance < Number(item!.minimum) * 10000) {
          warnings.set(ingredient.id, `${item!.name}: ${balance / 1000000} ${item!.unit}`);
        } else warnings.delete(ingredient.id);
      }
    }
    for (const line of sale.lines) {
      const before = previouslyApplied.get(line.id);
      previouslyApplied.delete(line.id);
      const same = before?.variant_key === lineKey(line);
      if (before && !same) await change(line.id, JSON.parse(String(before.recipe_snapshot)), Number(before.applied_quantity), event);
      let snapshot: Snapshot | null = same && before ? JSON.parse(String(before.recipe_snapshot)) : null;
      const desired = qty.get(line.id)!;
      if (!snapshot && desired > 0) snapshot = await readRecipe(line, branch);
      if (!snapshot) {
        if (desired > 0) issues.push(`Missing product mapping or recipe for ${line.name}.`);
        if (before) await db.prepare("DELETE FROM loyverse_receipt_lines WHERE receipt_number = ? AND line_id = ?").run(family, line.id);
        continue;
      }
      await change(line.id, snapshot, (same ? Number(before!.applied_quantity) : 0) - desired, event);
      await db.prepare(`INSERT INTO loyverse_receipt_lines (receipt_number, line_id, variant_key, recipe_snapshot, applied_quantity)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (receipt_number, line_id) DO UPDATE SET variant_key = excluded.variant_key,
        recipe_snapshot = excluded.recipe_snapshot, applied_quantity = excluded.applied_quantity`)
        .run(family, line.id, lineKey(line), JSON.stringify(snapshot), desired);
    }
    for (const [id, original] of previouslyApplied) {
      await change(id, JSON.parse(String(original.recipe_snapshot)), Number(original.applied_quantity), event);
      await db.prepare("DELETE FROM loyverse_receipt_lines WHERE receipt_number = ? AND line_id = ?").run(family, id);
    }
    if (warnings.size) await activity.run(randomUUID(), "POS ingredient stock warning",
      `Receipt #${event} · ${[...warnings.values()].join(" · ").slice(0, 1200)}`, eventTime, branch);
    await issue(family, branch, issues);
  }

  async function ingest(branch: string, receipt: Receipt) {
    return db.transaction(async () => {
      const family = receipt.original && receipt.type === "REFUND" ? receipt.original : receipt.number;
      const prior = await stored.get(receipt.number);
      const payload = JSON.stringify(receipt);
      if (prior && (String(prior.updated_at) > receipt.updated || (prior.updated_at === receipt.updated && prior.payload === payload))) return;
      if (prior && prior.branch_id !== branch) {
        await issue(family, String(prior.branch_id), ["Receipt store changed after ingestion. Review the store mapping."]);
        return;
      }
      if (prior) {
        const before = JSON.parse(String(prior.payload)) as Receipt;
        if (before.type !== receipt.type || before.original !== receipt.original) {
          await issue(family, branch, ["Receipt type or original receipt changed. Review this adjustment."]);
          return;
        }
      }
      await db.prepare(`INSERT INTO loyverse_receipts (receipt_number, family, branch_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (receipt_number) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload`).run(receipt.number, family, branch, receipt.updated, payload);
      await reconcile(family, receipt.number, receipt.updated, branch);
    });
  }

  async function retry(branches: string[]) {
    for (const branch of branches) {
      const reviews = await db.prepare("SELECT family FROM loyverse_receipt_review WHERE branch_id = ? ORDER BY checked_at LIMIT 100").all(branch);
      for (const { family } of reviews) {
        const id = String(family);
        // Store/type inconsistencies require review and must never replay a prior payload.
        const detail = String((await checked.get(id))?.detail);
        if (!detail.includes("Missing product mapping or recipe") && !detail.includes("Original tracked sale")) continue;
        await db.transaction(async () => reconcile(id, id, new Date().toISOString(), branch));
      }
    }
  }

  let running: Promise<{ scanned: number; branches: string[]; failed: number }> | undefined;
  function sync() {
    if (running) return running;
    running = poll().finally(() => { running = undefined; });
    return running;
  }

  async function poll() {
    if (!Number.isFinite(start)) throw new PosError(503, "Set LOYVERSE_INVENTORY_START_AT to the inventory cutover timestamp before polling.");
    const active = new Set((await db.prepare("SELECT id FROM branches WHERE active = 1").all()).map(row => row.id));
    let scanned = 0;
    const branches: string[] = [];
    const errors: unknown[] = [];
    for (const [branch, store] of client.mapping()) {
      if (!active.has(branch)) continue;
      try {
        const checkpoint = await db.prepare("SELECT cursor_at, store_id FROM loyverse_receipt_cursors WHERE branch_id = ?").get(branch);
        if (checkpoint && checkpoint.store_id !== store) throw new PosError(409, "A receipt checkpoint belongs to a different POS store. Review the branch mapping.");
        const from = Math.max(start, checkpoint ? Date.parse(String(checkpoint.cursor_at)) : start);
        const to = Math.min(Date.now() - 5000, from + 24 * 60 * 60 * 1000);
        if (from >= to) continue;
        for await (const page of client.receiptPages(store, new Date(from - 120000).toISOString(), new Date(to).toISOString())) {
          for (const raw of page) {
            let receipt: Receipt;
            try { receipt = parseReceipt(raw); }
            catch (error) {
              if (!(error instanceof PosError)) throw error;
              const ref = raw && typeof raw === "object" && "receipt_number" in raw ? key(raw.receipt_number) : null;
              await db.transaction(() => issue(ref ?? "unreadable-" + branch, branch, ["Invalid or unsupported POS receipt data."]));
              continue;
            }
            if (receipt.store !== store || Date.parse(receipt.created) < start || Date.parse(receipt.updated) > to) continue;
            await ingest(branch, receipt);
            scanned++;
          }
        }
        await db.prepare(`INSERT INTO loyverse_receipt_cursors (branch_id, store_id, cursor_at) VALUES (?, ?, ?)
          ON CONFLICT (branch_id) DO UPDATE SET cursor_at = excluded.cursor_at
          WHERE loyverse_receipt_cursors.cursor_at < excluded.cursor_at`).run(branch, store, new Date(to).toISOString());
        branches.push(branch);
      } catch (error) {
        errors.push(error);
        console.error("Loyverse receipt polling failed for branch", branch, error instanceof PosError || error instanceof LoyverseError ? error.message : "Database or upstream failure.");
      }
    }
    await retry([...active].map(String));
    if (!branches.length && errors.length) throw errors[0];
    return { scanned, branches, failed: errors.length };
  }

  return { configured, sync, retry };
}
