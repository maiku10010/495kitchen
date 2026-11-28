import { randomUUID } from "node:crypto";
import { LoyverseError, type createLoyverseClient, type PosItem, type PosVariant } from "./loyverse.js";
import type { Store } from "./store.js";

export type LoyverseClient = ReturnType<typeof createLoyverseClient>;
export class PosError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PosError(400, "A JSON object is required.");
  return value as Record<string, unknown>;
}
export function thousandths(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100000 ||
    Math.abs(value * 1000 - Math.round(value * 1000)) > 0.000001) throw new PosError(400, "Use a positive quantity with up to three decimal places.");
  return Math.round(value * 1000);
}
const normalize = (name: string) => name.trim().toLowerCase();
function matches(items: PosItem[]) {
  return items.flatMap(item => item.variants.filter(v => !v.deleted_at).map(variant => ({ item, variant })));
}

export function createPosCatalog(db: Store, client: LoyverseClient) {
  const all = db.prepare("SELECT id, name, sku, price, publish_pending FROM pos_products ORDER BY LOWER(name), sku");
  const byId = db.prepare("SELECT * FROM pos_products WHERE id = ?");
  const links = db.prepare("SELECT * FROM loyverse_product_mappings");
  const link = db.prepare("SELECT * FROM loyverse_product_mappings WHERE product_id = ?");
  const bind = db.prepare("INSERT INTO loyverse_product_mappings (product_id, loyverse_item_id, variant_id, sku, multi_variant) VALUES (?, ?, ?, ?, ?)");
  const assignments = db.prepare("SELECT branch_id, available FROM pos_product_branches WHERE product_id = ?");
  const setBranch = db.prepare(`INSERT INTO pos_product_branches (product_id, branch_id, available) VALUES (?, ?, 1)
    ON CONFLICT (product_id, branch_id) DO UPDATE SET available = 1`);
  const active = db.prepare("SELECT id, name FROM branches WHERE active = 1 ORDER BY LOWER(name)");

  async function list() {
    const mapping = client.mapping();
    return db.transaction(async () => {
      const products = await all.all();
      const found = new Map((await links.all()).map(row => [row.product_id, row]));
      const branches = await db.prepare("SELECT product_id, branch_id FROM pos_product_branches WHERE available = 1").all();
      const recipes = await db.prepare("SELECT DISTINCT product_id, branch_id FROM product_recipes").all();
      return {
        branches: (await active.all()).map(row => ({ ...row, mapped: mapping.has(String(row.id)) })),
        review: await db.prepare(`SELECT family AS receipt, branch_id AS "branchId", checked_at AS "checkedAt", detail
          FROM loyverse_receipt_review ORDER BY checked_at DESC LIMIT 100`).all(),
        products: products.map(p => ({
          id: p.id, name: p.name, sku: p.sku, price: p.price === null ? null : Number(p.price) / 100,
          pending: p.publish_pending === 1, variantId: found.get(p.id)?.variant_id ?? null,
          multiVariant: found.get(p.id)?.multi_variant === 1,
          branches: branches.filter(row => row.product_id === p.id).map(row => row.branch_id),
          recipeBranches: recipes.filter(row => row.product_id === p.id).map(row => row.branch_id),
        })),
      };
    }, "read");
  }

  async function importCatalog() {
    const [catalog, branches] = await Promise.all([client.catalog(), active.all()]);
    const remote = matches(catalog);
    const map = [...client.mapping()].filter(([id]) => branches.some(row => row.id === id));
    return db.transaction(async () => {
      const local = await all.all();
      const existing = await links.all();
      const claimed = new Set(existing.map(row => row.product_id));
      const linkedVariants = new Map(existing.map(row => [row.variant_id, row.product_id]));
      let imported = 0;
      let linked = 0;
      for (const { item, variant } of remote) {
        const available = map.filter(([, store]) => variant.stores?.some(row => row.store_id === store && row.available_for_sale));
        const price = variant.default_pricing_type === "FIXED" && variant.default_price != null ? Math.round(variant.default_price * 100) : null;
        const knownId = linkedVariants.get(variant.variant_id);
        if (knownId) {
          const known = local.find(row => row.id === knownId);
          if (known?.publish_pending !== 1) {
            await db.prepare("UPDATE pos_product_branches SET available = 0 WHERE product_id = ?").run(knownId);
            for (const [branch] of available) await setBranch.run(knownId, branch);
            await db.prepare("UPDATE pos_products SET price = ? WHERE id = ?").run(price, knownId);
          }
          continue;
        }
        if (!available.length) continue;
        const candidates = local.filter(row => !claimed.has(row.id));
        let target = candidates.find(row => variant.reference_variant_id === "495:" + row.id || (variant.sku && row.sku === variant.sku));
        if (!target && remote.filter(row => normalize(row.item.item_name) === normalize(item.item_name)).length === 1) {
          const names = candidates.filter(row => normalize(String(row.name)) === normalize(item.item_name));
          if (names.length === 1) target = names[0];
        }
        const id = target ? String(target.id) : randomUUID();
        if (!target) {
          const option = [variant.option1_value, variant.option2_value, variant.option3_value].filter(Boolean).join(" / ");
          const name = [item.item_name, option].filter(Boolean).join(" · ");
          const sku = variant.sku && !local.some(row => row.sku === variant.sku) ? variant.sku : "LV-" + variant.variant_id;
          await db.prepare("INSERT INTO pos_products (id, name, sku, price) VALUES (?, ?, ?, ?)").run(id, name, sku, price);
          local.push({ id, name, sku, price });
          imported++;
        } else {
          linked++;
          if (target.publish_pending !== 1) {
            await db.prepare("UPDATE pos_product_branches SET available = 0 WHERE product_id = ?").run(id);
            await db.prepare("UPDATE pos_products SET price = ? WHERE id = ?").run(price, id);
          }
        }
        await bind.run(id, item.id, variant.variant_id, variant.sku ?? null, matches([item]).length > 1 ? 1 : 0);
        claimed.add(id);
        for (const [branch] of available) await setBranch.run(id, branch);
      }
      return { imported, linked };
    });
  }

  let publishing: Promise<unknown> = Promise.resolve();
  function publish(id: string) {
    const result = publishing.then(() => publishOne(id));
    publishing = result.catch(() => {});
    return result;
  }

  async function publishOne(id: string) {
    const product = await byId.get(id);
    if (!product) throw new PosError(404, "Product not found.");
    if (product.price === null) throw new PosError(400, "Enter a selling price before publishing.");
    const mapping = await link.get(id);
    const branches = (await assignments.all(id)).filter(row => row.available === 1).map(row => row.branch_id);
    const mapped = client.mapping();
    const desired = new Set([...mapped].filter(([branch]) => branches.includes(branch)).map(([, store]) => store));
    if (!desired.size) throw new PosError(400, "Select at least one mapped store.");
    const allStores = await client.stores();
    if ([...desired].some(id => !allStores.some(store => store.id === id))) throw new PosError(409, "A mapped Loyverse store no longer exists.");
    const remoteItems = mapping ? [] : matches(await client.catalog());
    const matched = mapping
      ? matches([await client.item(String(mapping.loyverse_item_id))]).filter(row => row.variant.variant_id === mapping.variant_id && !row.item.deleted_at)
      : remoteItems.filter(row => row.variant.reference_variant_id === "495:" + id || row.variant.sku === product.sku);
    if (matched.length > 1 || (mapping && !matched.length)) throw new PosError(409, "The Loyverse mapping is ambiguous or deleted.");
    let found = matched[0];
    if (!found) {
      const sameName = remoteItems.filter(row => normalize(row.item.item_name) === normalize(String(product.name)));
      if (sameName.length) throw new PosError(409, "A Loyverse item has this name. Import the catalog to link it before publishing.");
    }
    if (found) {
      const owner = await db.prepare("SELECT product_id FROM loyverse_product_mappings WHERE variant_id = ?").get(found.variant.variant_id);
      if (owner && owner.product_id !== id) throw new PosError(409, "That Loyverse variant is already linked.");
    }
    const price = Number(product.price) / 100;
    const scope = new Set(mapped.values());
    const stores = allStores.flatMap(store => {
      const prior = found?.variant.stores?.find(entry => entry.store_id === store.id);
      if (found && !scope.has(store.id)) return prior ? [prior] : [];
      return [{ ...prior, store_id: store.id, available_for_sale: desired.has(store.id), ...(desired.has(store.id) && { pricing_type: "FIXED", price }) }];
    });
    const pricing = { default_pricing_type: "FIXED", default_price: price, stores };
    if (found) {
      const { item, variant } = found;
      if (matches([item]).length === 1 && item.item_name !== product.name) {
        await client.saveItem({
          id: item.id, item_name: product.name, description: item.description, reference_id: item.reference_id,
          category_id: item.category_id, track_stock: item.track_stock, sold_by_weight: item.sold_by_weight,
          is_composite: item.is_composite, use_production: item.use_production, components: item.components,
          primary_supplier_id: item.primary_supplier_id, tax_ids: item.tax_ids, modifiers_ids: item.modifiers_ids,
          form: item.form, color: item.color, image_url: item.image_url,
          option1_name: item.option1_name, option2_name: item.option2_name, option3_name: item.option3_name,
        });
      }
      const variantId = await client.saveVariant({
        variant_id: variant.variant_id, item_id: item.id, sku: variant.sku, reference_variant_id: variant.reference_variant_id,
        option1_value: variant.option1_value, option2_value: variant.option2_value, option3_value: variant.option3_value,
        barcode: variant.barcode, cost: variant.cost, purchase_cost: variant.purchase_cost, ...pricing,
      });
      if (variantId !== variant.variant_id) throw new LoyverseError(502, "Loyverse returned a different variant after the update.");
    } else {
      const item = await client.saveItem({ item_name: product.name, reference_id: "495:" + id, variants: [{
        sku: product.sku, reference_variant_id: "495:" + id, ...pricing,
      }] });
      const variant = item.variants.find(row => row.sku === product.sku || row.reference_variant_id === "495:" + id);
      if (!variant) throw new LoyverseError(502, "Retry publishing to recover the new Loyverse variant.");
      found = { item, variant };
    }
    const { item, variant } = found as { item: PosItem; variant: PosVariant };
    await db.transaction(async () => {
      if (!await link.get(id)) await bind.run(id, item.id, variant.variant_id, variant.sku ?? null, matches([item]).length > 1 ? 1 : 0);
      const current = await byId.get(id);
      const currentBranches = (await assignments.all(id)).filter(row => row.available === 1).map(row => row.branch_id);
      if (current?.name === product.name && current?.price === product.price && branches.length === currentBranches.length &&
        branches.every(branch => currentBranches.includes(branch))) await db.prepare("UPDATE pos_products SET publish_pending = 0 WHERE id = ?").run(id);
    });
  }

  async function save(productId: string | undefined, body: unknown) {
    const { name, sku, price, branches } = record(body);
    if (typeof name !== "string" || !name.trim() || name.length > 160 || typeof sku !== "string" || !sku.trim() || sku.length > 40) {
      throw new PosError(400, "Enter a product name and SKU.");
    }
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0 || price > 1000000 ||
      Math.abs(price * 100 - Math.round(price * 100)) > 0.000001) throw new PosError(400, "Enter a fixed selling price with up to two decimal places.");
    if (!Array.isArray(branches) || !branches.length || branches.some(branch => typeof branch !== "string")) throw new PosError(400, "Choose mapped store branches.");
    const id = productId ?? randomUUID();
    await db.transaction(async () => {
      const current = await byId.get(id);
      if (productId && !current) throw new PosError(404, "Product not found.");
      if (current && current.sku !== sku) throw new PosError(409, "A product SKU cannot change.");
      const mappedProduct = await link.get(id);
      if (mappedProduct?.multi_variant === 1 && current?.name !== name.trim()) throw new PosError(409, "Rename multi-variant items in Loyverse Back Office.");
      if (mappedProduct?.multi_variant !== 1 && name.trim().length > 64) throw new PosError(400, "Loyverse item names support up to 64 characters.");
      const available = new Set((await active.all()).map(row => row.id));
      const mapped = client.mapping();
      if (branches.some(branch => !available.has(branch) || !mapped.has(branch))) throw new PosError(400, "Choose active branches mapped to Loyverse.");
      if (await db.prepare("SELECT id FROM pos_products WHERE sku = ? AND id <> ?").get(sku.trim(), id)) throw new PosError(409, "That SKU is in use.");
      await db.prepare(`INSERT INTO pos_products (id, name, sku, price, publish_pending) VALUES (?, ?, ?, ?, 1)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, price = excluded.price, publish_pending = 1`).run(id, name.trim(), sku.trim(), Math.round(price * 100));
      await db.prepare("UPDATE pos_product_branches SET available = 0 WHERE product_id = ?").run(id);
      for (const branch of new Set<string>(branches)) await setBranch.run(id, branch);
    });
    try { await publish(id); return { id, warning: null }; }
    catch (error) {
      if (!(error instanceof LoyverseError || error instanceof PosError)) throw error;
      return { id, warning: error.message };
    }
  }

  async function recipe(id: string, branch: string) {
    return db.transaction(async () => {
      if (!await db.prepare("SELECT 1 FROM pos_product_branches WHERE product_id = ? AND branch_id = ?").get(id, branch)) {
        throw new PosError(404, "Product does not belong to this branch.");
      }
      const ingredients = await db.prepare("SELECT id, name, unit FROM items WHERE branch_id = ? AND is_ingredient = 1 ORDER BY LOWER(name), id").all(branch);
      const rows = await db.prepare("SELECT ingredient_id, quantity FROM product_recipes WHERE product_id = ? AND branch_id = ? ORDER BY ingredient_id").all(id, branch);
      return { ingredients, lines: rows.map(row => ({ ingredientId: Number(row.ingredient_id), quantity: Number(row.quantity) / 1000 })) };
    }, "read");
  }

  async function saveRecipe(id: string, branch: string, body: unknown) {
    const { lines } = record(body);
    if (!Array.isArray(lines) || !lines.length || lines.length > 50) throw new PosError(400, "Enter between 1 and 50 ingredients.");
    const seen = new Set<number>();
    const valid = lines.map(value => {
      const { ingredientId, quantity } = record(value);
      if (typeof ingredientId !== "number" || !Number.isSafeInteger(ingredientId) || ingredientId <= 0 || seen.has(ingredientId)) {
        throw new PosError(400, "Select a different ingredient for each recipe row.");
      }
      seen.add(ingredientId);
      return { ingredientId, quantity: thousandths(quantity) };
    });
    await db.transaction(async () => {
      if (!await db.prepare("SELECT 1 FROM pos_product_branches WHERE product_id = ? AND branch_id = ?").get(id, branch)) {
        throw new PosError(404, "Product does not belong to this branch.");
      }
      const ids = valid.map(line => line.ingredientId);
      const present = await db.prepare(`SELECT COUNT(*) AS total FROM items WHERE branch_id = ?
        AND is_ingredient = 1 AND id IN (${ids.map(() => "?").join(", ")})`).get(branch, ...ids);
      if (Number(present?.total) !== ids.length) {
        throw new PosError(400, "Choose active ingredients from the selected branch.");
      }
      await db.prepare("DELETE FROM product_recipes WHERE product_id = ? AND branch_id = ?").run(id, branch);
      await db.prepare(`INSERT INTO product_recipes (product_id, branch_id, ingredient_id, quantity)
        VALUES ${valid.map(() => "(?, ?, ?, ?)").join(", ")}`)
        .run(...valid.flatMap(line => [id, branch, line.ingredientId, line.quantity]));
    });
    return recipe(id, branch);
  }

  return { list, importCatalog, save, publish, recipe, saveRecipe };
}
