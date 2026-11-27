import { validBranchId, type Branch } from "./branches.js";

const baseUrl = "https://api.loyverse.com/v1.0/";
const dayMs = 24 * 60 * 60 * 1000;
const manilaOffset = 8 * 60 * 60 * 1000;
const cacheMs = 60_000;

export class LoyverseError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function salesPeriod(from: unknown, to: unknown, now = Date.now()) {
  const today = dateKey(now);
  const defaultFrom = from === undefined && to !== undefined ? to : today;
  const start = calendarDay(from ?? defaultFrom);
  const end = calendarDay(to ?? (from ?? today));
  if (end < start || end - start >= 31 * dayMs) {
    throw new LoyverseError(400, "Select up to 31 days with an end date on or after the start date.");
  }
  return { from: dateKey(start), to: dateKey(end), start, end: end + dayMs };
}

function dateKey(timestamp: number) {
  return new Date(timestamp + manilaOffset).toISOString().slice(0, 10);
}

function calendarDay(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
    throw new LoyverseError(400, "Use YYYY-MM-DD dates for Loyverse sales.");
  }
  const timestamp = Date.parse(value + "T00:00:00+08:00");
  if (!Number.isFinite(timestamp) || dateKey(timestamp) !== value) {
    throw new LoyverseError(400, "Select valid calendar dates for Loyverse sales.");
  }
  return timestamp;
}

function storeMap(value: string | undefined) {
  if (!value) return new Map<string, string>();
  try {
    const entries = JSON.parse(value);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error();
    const mapping = new Map<string, string>();
    const stores = new Set<string>();
    for (const [branch, store] of Object.entries(entries)) {
      if (!validBranchId(branch) || typeof store !== "string" || !/^[a-z0-9_-]{1,100}$/i.test(store) || stores.has(store)) {
        throw new Error();
      }
      mapping.set(branch, store);
      stores.add(store);
    }
    return mapping;
  } catch {
    throw new LoyverseError(503, "The Loyverse store mapping must contain distinct store IDs keyed by branch ID.");
  }
}

type Totals = { collected: number; refunded: number; sales: number; refunds: number };
type Period = ReturnType<typeof salesPeriod>;
type DayTotals = Map<string, Totals>;
type Resource = "stores" | "receipts" | "items";
export type PosVariant = {
  variant_id: string; item_id?: string; sku?: string; reference_variant_id?: string;
  option1_value?: string; option2_value?: string; option3_value?: string;
  barcode?: string; cost?: number; purchase_cost?: number;
  default_price?: number | null; default_pricing_type?: string; deleted_at?: string;
  stores?: { store_id: string; available_for_sale: boolean; price?: number | null; pricing_type?: string }[];
};
export type PosItem = {
  id: string; item_name: string; reference_id?: string; deleted_at?: string; variants: PosVariant[];
  description?: string; category_id?: string | null; track_stock?: boolean; sold_by_weight?: boolean;
  is_composite?: boolean; use_production?: boolean; components?: object[]; primary_supplier_id?: string;
  tax_ids?: string[]; modifiers_ids?: string[]; form?: string; color?: string; image_url?: string;
  option1_name?: string; option2_name?: string; option3_name?: string;
};

const emptyTotals = (): Totals => ({ collected: 0, refunded: 0, sales: 0, refunds: 0 });
const invalidResponse = () => new LoyverseError(502, "Loyverse returned an unexpected response.");

function mergeTotals(target: Totals, source: Totals) {
  target.collected += source.collected;
  target.refunded += source.refunded;
  target.sales += source.sales;
  target.refunds += source.refunds;
}

function displayTotals(totals: Totals) {
  const { collected, refunded, sales, refunds } = totals;
  return { collected: collected / 100, refunded: refunded / 100, net: (collected - refunded) / 100, sales, refunds };
}

export function createLoyverseClient(config: { token?: string; mapping?: string }, request: typeof fetch = fetch) {
  const token = config.token?.trim();
  const cached = new Map<string, { expires: number; days: DayTotals }>();
  const pending = new Map<string, Promise<DayTotals>>();

  async function json(url: URL, body?: object) {
    if (!token) throw new LoyverseError(503, "Set the Loyverse token in the backend environment.");
    let response: Response;
    try {
      response = await request(url.toString(), {
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: "Bearer " + token, Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new LoyverseError(502, "The backend could not reach Loyverse. Try again shortly.");
    }
    if (response.status === 401 || response.status === 403) {
      throw new LoyverseError(502, "Loyverse rejected the backend credential. Check its access and expiration.");
    }
    if (response.status === 429) throw new LoyverseError(503, "Loyverse is rate limiting requests. Try again in a few minutes.");
    if (!response.ok) throw new LoyverseError(502, `Loyverse could not complete the request (HTTP ${response.status}).`);
    return response.json().catch(() => { throw invalidResponse(); });
  }

  async function* pages(resource: Resource, fields: Record<string, string> = {}) {
    const url = new URL(resource, baseUrl);
    url.search = new URLSearchParams({ limit: "250", ...fields }).toString();
    const seen = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const result = await json(url);
      if (!result || !Array.isArray(result[resource])) throw invalidResponse();
      yield result[resource] as unknown[];
      const cursor: unknown = result.cursor;
      if (cursor == null || cursor === "") return;
      if (typeof cursor !== "string" || seen.has(cursor)) throw invalidResponse();
      seen.add(cursor);
      url.searchParams.set("cursor", cursor);
    }
    throw new LoyverseError(503, "Loyverse returned too many pages. Select a shorter date range.");
  }

  async function stores() {
    const result: { id: string; name: string }[] = [];
    for await (const page of pages("stores")) {
      for (const entry of page) {
        if (!entry || typeof entry !== "object" || !("id" in entry) || typeof entry.id !== "string"
          || !("name" in entry) || typeof entry.name !== "string") throw invalidResponse();
        if (!("deleted_at" in entry) || !entry.deleted_at) result.push({ id: entry.id, name: entry.name });
      }
    }
    return result;
  }

  async function readStore(store: string, period: Period) {
    const result: DayTotals = new Map();
    const seen = new Set<string>();
    for await (const page of pages("receipts", {
      store_id: store,
      created_at_min: new Date(period.start - 1).toISOString(),
      created_at_max: new Date(period.end).toISOString(),
    })) {
      for (const entry of page) {
        if (!entry || typeof entry !== "object" || !("store_id" in entry)) throw invalidResponse();
        if (entry.store_id !== store) continue;
        if ("cancelled_at" in entry && entry.cancelled_at) continue;
        if (!("receipt_number" in entry) || typeof entry.receipt_number !== "string"
          || !("created_at" in entry) || typeof entry.created_at !== "string"
          || !("receipt_type" in entry) || (entry.receipt_type !== "SALE" && entry.receipt_type !== "REFUND")
          || !("total_money" in entry) || typeof entry.total_money !== "number") throw invalidResponse();
        const time = Date.parse(entry.created_at);
        const amount = Math.round(entry.total_money * 100);
        if (!Number.isFinite(time) || !Number.isSafeInteger(amount)) throw invalidResponse();
        if (time < period.start || time >= period.end || seen.has(entry.receipt_number)) continue;
        seen.add(entry.receipt_number);
        const day = dateKey(time);
        const totals = result.get(day) ?? emptyTotals();
        if (entry.receipt_type === "REFUND") { totals.refunds++; totals.refunded += Math.abs(amount); }
        else { totals.sales++; totals.collected += amount; }
        result.set(day, totals);
      }
    }
    return result;
  }

  function storeSales(store: string, period: Period): Promise<DayTotals> {
    const key = JSON.stringify([store, period.start, period.end]);
    const hit = cached.get(key);
    if (hit && hit.expires > Date.now()) return Promise.resolve(hit.days);
    const existing = pending.get(key);
    if (existing) return existing;
    const incoming = readStore(store, period).then(days => {
      cached.set(key, { days, expires: Date.now() + cacheMs });
      if (cached.size > 128) cached.delete(cached.keys().next().value!);
      return days;
    }).finally(() => pending.delete(key));
    pending.set(key, incoming);
    return incoming;
  }

  async function sales(branches: Branch[], period: Period) {
    const mapping = storeMap(config.mapping);
    const totals = emptyTotals();
    const days: DayTotals = new Map();
    for (let time = period.start; time < period.end; time += dayMs) days.set(dateKey(time), emptyTotals());
    const rows = [];
    let linked = 0;
    for (const branch of branches) {
      const store = token ? mapping.get(branch.id) : undefined;
      if (!store) {
        rows.push({ ...branch, totals: null });
        continue;
      }
      linked++;
      const branchTotals = emptyTotals();
      for (const [day, value] of await storeSales(store, period)) {
        mergeTotals(branchTotals, value);
        const combined = days.get(day);
        if (combined) mergeTotals(combined, value);
      }
      mergeTotals(totals, branchTotals);
      rows.push({ ...branch, totals: displayTotals(branchTotals) });
    }
    return {
      from: period.from, to: period.to, linked, configured: Boolean(token && mapping.size),
      totals: linked ? displayTotals(totals) : null,
      daily: linked ? [...days].map(([day, value]) => ({ day, ...displayTotals(value) })) : [],
      branches: rows,
    };
  }

  function itemShape(value: unknown): PosItem {
    const item = value as PosItem | null;
    if (!item || typeof item.id !== "string" || typeof item.item_name !== "string" ||
      !Array.isArray(item.variants) || item.variants.some(v => !v || typeof v.variant_id !== "string")) throw invalidResponse();
    return item;
  }

  async function catalog() {
    const result: PosItem[] = [];
    for await (const page of pages("items")) result.push(...page.map(itemShape).filter(item => !item.deleted_at));
    return result;
  }

  return {
    stores, sales, catalog,
    mapping: () => storeMap(config.mapping),
    item: async (id: string) => itemShape(await json(new URL("items/" + encodeURIComponent(id), baseUrl))),
    saveItem: async (item: object) => itemShape(await json(new URL("items", baseUrl), item)),
    saveVariant: async (variant: object) => {
      const saved = await json(new URL("variants", baseUrl), variant);
      if (!saved || typeof saved.variant_id !== "string") throw invalidResponse();
      return saved.variant_id as string;
    },
    receiptPages: (store: string, from: string, to: string) => pages("receipts", { store_id: store, updated_at_min: from, updated_at_max: to }),
  };
}
