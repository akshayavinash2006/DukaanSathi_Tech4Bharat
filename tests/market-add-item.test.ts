import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { MASTER_CATALOG } from "@/data/catalog-master";
import { MemoryStore } from "@/lib/db/memory";
import { loadMarket, publishListing, requestDeal, sellableStock } from "@/lib/marketplace";
import { generateSeed } from "@/lib/seed";
import { buildSnapshot } from "@/lib/snapshot";

// The Market "Add item" picker: any in-stock item can be listed by hand, not only the suggested ones.

const NOW = new Date("2026-11-18T06:00:00Z");

async function fresh() {
  const store = new MemoryStore();
  await store.resetDemo(generateSeed(NOW));
  return store;
}

const market = async (store: MemoryStore, id: string) => (await loadMarket(store, (await store.getShop(id))!, NOW))!;

/** An in-stock item that isn't a suggestion and isn't close to expiry. */
async function plainItem(store: MemoryStore, shopId: string) {
  const m = await market(store, shopId);
  const suggested = new Set(m.suggestions.map((s) => s.sku_id));
  return m.sellable.find((i) => !suggested.has(i.sku_id) && !i.blocked && i.free >= 6)!;
}

describe("what the picker offers", () => {
  it("lists every in-stock item, not just the suggested ones", async () => {
    const store = await fresh();
    const m = await market(store, "shop-sharma");
    const inStock = m.me.inventory.filter((r) => Math.round(r.stats.stock) >= 1 && r.unit_cost > 0);
    expect(m.sellable.map((i) => i.sku_id).sort()).toEqual(inStock.map((r) => r.sku.id).sort());
    expect(m.sellable.length).toBeGreaterThan(m.suggestions.length);
  });
  it("never offers anything that isn't on the shelf", async () => {
    const store = await fresh();
    const m = await market(store, "shop-sharma");
    const out = m.me.inventory.filter((r) => Math.round(r.stats.stock) < 1).map((r) => r.sku.id);
    expect(out.length).toBeGreaterThan(0);
    for (const id of out) expect(m.sellable.some((i) => i.sku_id === id)).toBe(false);
  });
  it("gives each item the allowed price range and a starting price inside it", async () => {
    const store = await fresh();
    const m = await market(store, "shop-sharma");
    for (const i of m.sellable) {
      expect(i.max_price).toBe(i.unit_cost);
      expect(i.min_price).toBe(Math.ceil(i.unit_cost * 0.4));
      expect(i.suggested_price).toBeLessThanOrEqual(i.max_price);
      expect(i.suggested_price).toBeGreaterThanOrEqual(i.min_price);
    }
  });
  it("uses the suggestion's price for a suggested item", async () => {
    const store = await fresh();
    const m = await market(store, "shop-sharma");
    const s = m.suggestions[0];
    expect(s).toBeDefined();
    expect(m.sellable.find((i) => i.sku_id === s.sku_id)?.suggested_price).toBe(s.unit_price);
  });
});

describe("listing an item by hand", () => {
  it("publishes a non-suggested item as a manual listing", async () => {
    const store = await fresh();
    const item = await plainItem(store, "shop-sharma");
    const snap = (await buildSnapshot(store, "shop-sharma", NOW))!;
    const l = await publishListing(store, snap, { sku_id: item.sku_id, qty: 3, unit_price: item.suggested_price }, NOW);
    expect(l.reason).toBe("manual");
    expect(l.qty_available).toBe(3);
    // Now it shows as already listed, and can't be picked again.
    const after = (await market(store, "shop-sharma")).sellable.find((i) => i.sku_id === item.sku_id)!;
    expect(after.blocked).toBe("listed");
  });
  it("counts units held by a buyer's request as not free", async () => {
    const store = await fresh();
    // Find a listing Lakshmi can request from Sharma, as the market tests do.
    const seller = (await buildSnapshot(store, "shop-sharma", NOW))!;
    const buyer = (await buildSnapshot(store, "shop-lakshmi", NOW))!;
    const row = seller.inventory.find((r) => {
      const b = buyer.inventory.find((x) => x.sku.id === r.sku.id);
      const room = b ? b.stats.velocity * 20 - b.stats.stock : 0;
      return r.stats.stock >= 6 && room >= 3 && !r.risks.some((k) => k.days_to_expiry < 25);
    })!;
    const l = await publishListing(store, seller, { sku_id: row.sku.id, qty: 5, unit_price: Math.ceil(row.unit_cost * 0.6) }, NOW);
    const before = (await market(store, "shop-sharma")).sellable.find((i) => i.sku_id === row.sku.id)!;
    await requestDeal(store, "shop-lakshmi", l.id, 3, NOW);
    const after = (await market(store, "shop-sharma")).sellable.find((i) => i.sku_id === row.sku.id)!;
    expect(after.free).toBe(before.free - 3);
  });
  it("still refuses items not in stock, and prices outside the range", async () => {
    const store = await fresh();
    const snap = (await buildSnapshot(store, "shop-sharma", NOW))!;
    const notStocked = MASTER_CATALOG[0].id;
    await expect(publishListing(store, snap, { sku_id: notStocked, qty: 1, unit_price: 10 }, NOW)).rejects.toThrow(/isn't in your stock/);
    const item = await plainItem(store, "shop-sharma");
    await expect(publishListing(store, snap, { sku_id: item.sku_id, qty: 1, unit_price: item.max_price + 1 }, NOW)).rejects.toThrow(/at or below your cost/);
    await expect(publishListing(store, snap, { sku_id: item.sku_id, qty: 1, unit_price: Math.max(0.01, item.min_price - 1) }, NOW)).rejects.toThrow(/too low/);
    await expect(publishListing(store, snap, { sku_id: item.sku_id, qty: item.free + 1, unit_price: item.suggested_price }, NOW)).rejects.toThrow(/You have about/);
  });
  it("marks items too close to expiry as not listable", async () => {
    const store = await fresh();
    const snap = (await buildSnapshot(store, "shop-sharma", NOW))!;
    // Move the clock to two days before the first live expiry of some item.
    const row = snap.inventory.find((r) => Math.round(r.stats.stock) >= 1 && r.risks.some((k) => !k.expired && k.expiry_date))!;
    const expiry = row.risks.filter((k) => !k.expired).sort((a, b) => a.days_to_expiry - b.days_to_expiry)[0].expiry_date!;
    const late = new Date(Date.parse(`${expiry}T06:00:00+05:30`) - 2 * 86_400_000);
    const lateSnap = (await buildSnapshot(store, "shop-sharma", late))!;
    const item = sellableStock(lateSnap, [], [], [], late).find((i) => i.sku_id === row.sku.id);
    expect(item).toBeDefined();
    expect(item!.blocked).toBe("expiring");
  });
});
