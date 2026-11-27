import assert from "node:assert/strict";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLoyverseClient } from "../dist/loyverse.js";
import { createPosCatalog } from "../dist/pos-catalog.js";
import { createReceiptSync } from "../dist/pos-receipts.js";
import { openStore } from "../dist/store.js";

test("POS catalog publishes per store and receipt revisions reconcile exact ingredients once", async () => {
  const cwd = process.cwd();
  const originalUrl = process.env.DATABASE_URL;
  const originalPath = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), "495-pos-"));
  process.chdir(dir);
  delete process.env.DATABASE_URL;
  process.env.DATABASE_PATH = ":memory:";
  const db = await openStore();
  try {
    await db.prepare("INSERT INTO branches (id, name) VALUES ('south', 'South branch')").run();
    const ingredient = db.prepare("INSERT INTO items (name, category, unit, minimum, branch_id) VALUES ('Coffee', 'Bases', 'kg', 10, ?) RETURNING id");
    const main = Number((await ingredient.get("main")).id);
    const south = Number((await ingredient.get("south")).id);
    const milk = Number((await db.prepare(`INSERT INTO items (name, category, unit, minimum, branch_id)
      VALUES ('Milk', 'Bases', 'L', 0, 'main') RETURNING id`).get()).id);
    const stores = [{ id: "a", name: "Main" }, { id: "b", name: "South" }, { id: "other", name: "Other" }];
    let catalogItems = [{
      id: "pos-drink", item_name: "Coffee", variants: [{
        variant_id: "v-coffee", sku: "COFFEE", default_pricing_type: "FIXED", default_price: 120,
        stores: [{ store_id: "a", available_for_sale: true }, { store_id: "b", available_for_sale: true }],
      }],
    }];
    const writes = [];
    let receipts = [];
    const client = createLoyverseClient({ token: "test", mapping: JSON.stringify({ main: "a", south: "b" }) }, async (url, options) => {
      const location = new URL(url);
      const endpoint = location.pathname.split("/").at(-1);
      if (options.method === "POST") {
        const body = JSON.parse(options.body);
        writes.push({ endpoint, body });
        if (endpoint === "variants") return Response.json({ variant_id: body.variant_id });
        if (body.id) return Response.json({ ...catalogItems.find(item => item.id === body.id), ...body });
        const item = { id: "pos-new", ...body, variants: [{ ...body.variants[0], variant_id: "v-new" }] };
        catalogItems = [...catalogItems, item];
        return Response.json(item);
      }
      if (endpoint === "stores") return Response.json({ stores });
      if (endpoint === "items") return Response.json({ items: catalogItems });
      if (endpoint === "receipts") {
        assert.ok(location.searchParams.has("updated_at_min"));
        return Response.json({ receipts: receipts.filter(receipt => receipt.store_id === location.searchParams.get("store_id")) });
      }
      return Response.json(catalogItems.find(item => item.id === endpoint));
    });
    const catalog = createPosCatalog(db, client);
    assert.deepEqual(await catalog.importCatalog(), { imported: 1, linked: 0 });
    assert.deepEqual(await catalog.importCatalog(), { imported: 0, linked: 0 });
    const product = (await catalog.list()).products[0];
    assert.equal(product.variantId, "v-coffee");
    const newProduct = await catalog.save(undefined, { name: "Milk Tea", sku: "NEW", price: 160, branches: ["south"] });
    assert.equal(newProduct.warning, null);
    assert.deepEqual(writes[0].body.variants[0].stores.map(store => [store.store_id, store.available_for_sale]),
      [["a", false], ["b", true], ["other", false]]);
    assert.equal((await catalog.save(newProduct.id, { name: "Milk Tea", sku: "NEW", price: 165, branches: ["south"] })).warning, null);
    assert.equal(writes[1].endpoint, "variants");

    await assert.rejects(catalog.saveRecipe(product.id, "main", { lines: [{ ingredientId: south, quantity: 0.018 }] }), /selected branch/);
    const recipe = (id, kg) => ({ ingredientId: id, quantity: kg });
    await catalog.saveRecipe(product.id, "main", { lines: [recipe(main, 0.018), recipe(milk, 0.14)] });
    const now = Date.now();
    const iso = ms => new Date(now + ms).toISOString();
    const line = (id, quantity) => ({ id, quantity, variant_id: "v-coffee", item_name: "Coffee" });
    const sale = { receipt_number: "a-sale", receipt_type: "SALE", store_id: "a", created_at: iso(-30000), updated_at: iso(-30000),
      line_items: [line("a-line1", 1.5), line("a-line2", 0.5)] };
    const southSale = { ...sale, receipt_number: "b-sale", store_id: "b" };
    const refund = { ...sale, receipt_number: "a-refund", receipt_type: "REFUND", refund_for: "a-sale", created_at: iso(-25000), updated_at: iso(-25000),
      line_items: [line("refund-line", 0.5)] };
    const sync = createReceiptSync(db, client, iso(-60000));
    const balance = async id => Number((await db.prepare("SELECT COALESCE(SUM(quantity), 0) AS quantity FROM movements WHERE item = ?").get(id)).quantity);
    const movementCount = async () => Number((await db.prepare("SELECT COUNT(*) AS count FROM movements").get()).count);
    receipts = [sale, southSale];
    await Promise.all([sync.sync(), sync.sync()]);
    assert.equal(await balance(main), -36000);
    assert.equal(await balance(milk), -280000);
    assert.equal(await balance(south), 0);
    assert.equal(await movementCount(), 4);
    assert.equal((await catalog.list()).review[0].receipt, "b-sale");
    assert.ok(await db.prepare("SELECT id FROM activity WHERE title = 'POS ingredient stock warning' AND branch_id = 'main'").get());
    await sync.sync();
    assert.equal(await movementCount(), 4);

    await catalog.saveRecipe(product.id, "main", { lines: [recipe(main, 0.05)] });
    await catalog.saveRecipe(product.id, "south", { lines: [recipe(south, 0.02)] });
    receipts = [refund, sale, southSale];
    await sync.sync();
    assert.equal(await balance(main), -27000);
    assert.equal(await balance(milk), -210000);
    assert.equal(await balance(south), -40000);
    assert.equal((await catalog.list()).review.length, 0);
    assert.ok(await db.prepare("SELECT id FROM movements WHERE pos_receipt = 'a-refund' AND quantity = 9000").get());

    receipts = [{ ...sale, cancelled_at: iso(-20000), updated_at: iso(-20000) }, refund, southSale];
    await sync.sync();
    assert.equal(await balance(main), 0);
    assert.equal(await balance(milk), 0);
    const count = await movementCount();
    await sync.sync();
    assert.equal(await movementCount(), count);
    assert.equal(await balance(south), -40000);
  } finally {
    await db.close();
    process.chdir(cwd);
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
    if (originalPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = originalPath;
    await rmdir(dir);
  }
});
