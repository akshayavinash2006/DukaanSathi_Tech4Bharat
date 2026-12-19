import { vi, describe, expect, it } from "vitest";

vi.mock("server-only", () => ({}));
import { CATALOG } from "@/data/catalog";
import { MASTER_CATALOG } from "@/data/catalog-master";
import { catalogAisles, knownSkus, masterSku, searchCatalog } from "@/lib/catalog";
import { MemoryStore } from "@/lib/db/memory";
import { GuardrailError, budgetView } from "@/lib/guardrails";
import { commitBill } from "@/lib/ingest";
import { createDraftOrders, decideOrder, editDraft } from "@/lib/orders";
import { generateSeed } from "@/lib/seed";
import { buildSnapshot, defaultDistributor } from "@/lib/snapshot";
import type { Category } from "@/lib/types";

const CATEGORIES: Category[] = [
  "staples",
  "oil_ghee",
  "dairy",
  "bakery",
  "snacks",
  "beverages",
  "instant_food",
  "spices",
  "sweets_dryfruits",
  "pooja",
  "personal_care",
  "home_care",
];

// A priced master item and a no-price one (Open Food Facts only), picked from the data so the
// tests survive a catalog rebuild.
const priced = MASTER_CATALOG.find((r) => r.category === "home_care" && r.mrp > 0 && r.mrp < 200)!;
const noPrice = MASTER_CATALOG.find((r) => r.mrp === 0)!;

async function fresh() {
  const store = new MemoryStore();
  await store.resetDemo(generateSeed());
  const shop = (await store.listShops()).find((s) => s.is_demo)!;
  return { store, shop };
}

describe("master catalog data", () => {
  it("is large, with unique, short ids that never clash with the core catalog", () => {
    expect(MASTER_CATALOG.length).toBeGreaterThan(5000);
    const ids = new Set(MASTER_CATALOG.map((r) => r.id));
    expect(ids.size).toBe(MASTER_CATALOG.length);
    for (const c of CATALOG) expect(ids.has(c.id)).toBe(false);
    for (const r of MASTER_CATALOG) {
      // The order and stock routes accept ids up to 80 characters.
      expect(r.id.length).toBeLessThanOrEqual(80);
      expect(r.id.startsWith("m-")).toBe(true);
    }
  });
  it("uses only known categories and sane prices", () => {
    for (const r of MASTER_CATALOG) {
      expect(CATEGORIES).toContain(r.category);
      expect(r.name.length).toBeGreaterThan(2);
      expect(r.pack.length).toBeGreaterThan(0);
      expect(r.cost).toBeLessThanOrEqual(r.mrp);
      expect(r.mrp).toBeGreaterThanOrEqual(0);
      expect(r.case_qty).toBeGreaterThan(0);
      expect(r.shelf_life_days).toBeGreaterThan(0);
    }
  });
  it("covers every category, with aisles for the picker", () => {
    const aisles = catalogAisles();
    expect(new Set(aisles.map((a) => a.category))).toEqual(new Set(CATEGORIES));
    expect(aisles.every((a) => a.subs.length > 0)).toBe(true);
  });
});

describe("catalog search", () => {
  it("finds core items by local names first", () => {
    expect(searchCatalog({ q: "atta" }).items[0].id).toBe("aashirvaad-atta-5kg");
    expect(searchCatalog({ q: "parle" }).items.some((i) => i.id === "parle-g-80g")).toBe(true);
  });
  it("maps everyday words to catalog words", () => {
    const rice = searchCatalog({ q: "chawal", limit: 10 }).items;
    expect(rice[0].id).toBe("loose-rice-sona-1kg");
    // Rice itself ranks above things that only have "rice" in the name (rice bran oil, rice paper).
    expect(rice.slice(1, 6).every((i) => i.sub === "Rice")).toBe(true);
  });
  it("needs every typed word to match, and filters by category and aisle", () => {
    const res = searchCatalog({ q: "surf excel" }).items;
    expect(res.length).toBeGreaterThan(0);
    expect(res.every((i) => /surf/i.test(`${i.brand} ${i.name}`) && /excel/i.test(`${i.brand} ${i.name}`))).toBe(true);
    const dals = searchCatalog({ category: "staples", sub: "Dals & pulses", limit: 60 });
    expect(dals.total).toBeGreaterThan(10);
    expect(dals.items.every((i) => i.category === "staples" && i.sub === "Dals & pulses")).toBe(true);
  });
  it("puts the shop's own items first when browsing", () => {
    const boosted = searchCatalog({ category: "home_care", boost: new Set([priced.id]) }).items[0];
    expect(boosted.id).toBe(priced.id);
  });
  it("pages through results", () => {
    const a = searchCatalog({ category: "snacks", limit: 20 });
    const b = searchCatalog({ category: "snacks", limit: 20, offset: 20 });
    expect(a.items.map((i) => i.id)).not.toEqual(b.items.map((i) => i.id));
    expect(a.total).toBe(b.total);
  });
});

describe("shop-known items stay small", () => {
  it("only adds master items the shop has touched", () => {
    expect(knownSkus([], []).length).toBe(CATALOG.length);
    const k = knownSkus([], [priced.id, "nope"]);
    expect(k.length).toBe(CATALOG.length + 1);
    expect(k.at(-1)?.id).toBe(priced.id);
  });
  it("a snapshot doesn't carry the whole master catalog", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    expect(snap.skuMap.size).toBeLessThan(CATALOG.length + 20);
  });
});

describe("adding stock by hand", () => {
  it("stocks a catalog item the shop never had, and it shows in inventory", async () => {
    const { store, shop } = await fresh();
    await commitBill(store, shop.id, { distributor_name: "Wholesale market", lines: [{ raw_name: priced.name, sku_id: priced.id, qty: 6, unit_cost: 40 }] });
    const snap = (await buildSnapshot(store, shop.id))!;
    const row = snap.inventory.find((r) => r.sku.id === priced.id);
    expect(row?.stats.stock).toBe(6);
    expect(snap.lastCost.get(priced.id)).toBe(40);
    expect(snap.skuMap.has(priced.id)).toBe(true);
  });
});

describe("adding catalog items to orders by hand", () => {
  it("drafts a never-stocked item at the catalog price, as a draft only", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const orders = await createDraftOrders(store, snap, "owner", { items: [{ sku_id: priced.id, qty: 3 }] });
    expect(orders).toHaveLength(1);
    expect(orders[0].status).toBe("pending_approval");
    expect(orders[0].items[0]).toEqual(expect.objectContaining({ sku_id: priced.id, qty: 3, unit_cost: masterSku(priced.id)!.cost }));
    // Routed to a supplier that carries the category, when the shop has one.
    const carrier = snap.distributors.find((d) => d.categories.includes(priced.category));
    if (carrier) expect(orders[0].distributor_id).toBe(carrier.id);
  });
  it("refuses an item with no known price unless the owner types one", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    await expect(createDraftOrders(store, snap, "agent", { items: [{ sku_id: noPrice.id, qty: 2 }] })).rejects.toThrow(GuardrailError);
    const [o] = await createDraftOrders(store, snap, "owner", { items: [{ sku_id: noPrice.id, qty: 2 }], prices: [{ sku_id: noPrice.id, unit_cost: 25 }] });
    expect(o.items[0].unit_cost).toBe(25);
    expect(o.total).toBe(50);
  });
  it("a typed price never overrides a known one", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const [o] = await createDraftOrders(store, snap, "owner", { items: [{ sku_id: priced.id, qty: 1 }], prices: [{ sku_id: priced.id, unit_cost: 1 }] });
    expect(o.items[0].unit_cost).toBe(masterSku(priced.id)!.cost);
  });
  it("keeps the owner's price when the draft is edited later", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const [o] = await createDraftOrders(store, snap, "owner", { items: [{ sku_id: noPrice.id, qty: 2 }], prices: [{ sku_id: noPrice.id, unit_cost: 25 }] });
    const edited = await editDraft(
      store,
      shop.id,
      o.id,
      o.items.map((i) => ({ sku_id: i.sku_id, qty: i.sku_id === noPrice.id ? 4 : i.qty })),
    );
    expect(edited.items.find((i) => i.sku_id === noPrice.id)?.unit_cost).toBe(25);
  });
  it("still can't go over the weekly budget", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const qty = Math.min(5000, Math.ceil((snap.budget.available + 1) / priced.cost) + 1);
    await expect(createDraftOrders(store, snap, "owner", { items: [{ sku_id: priced.id, qty }] })).rejects.toMatchObject({ code: "over_budget" });
  });
  it("approval re-checks the budget as before", async () => {
    const { store, shop } = await fresh();
    const [o] = await createDraftOrders(store, (await buildSnapshot(store, shop.id))!, "owner", { items: [{ sku_id: priced.id, qty: 2 }] });
    const approved = await decideOrder(store, shop.id, o.id, "approve", "owner");
    expect(approved.status).toBe("approved");
    const after = budgetView((await store.getShop(shop.id))!, await store.listCredit(shop.id), await store.listOrders(shop.id));
    expect(after.committed_7d).toBeGreaterThanOrEqual(o.total);
  });
});

describe("owner picks the supplier for an order line", () => {
  it("the default is last supplier, then whoever carries the category, then wholesale", async () => {
    const { store, shop } = await fresh();
    const dists = await store.listDistributors(shop.id);
    const wholesale = dists.find((d) => d.kind === "wholesale")!;
    const dairy = dists.find((d) => d.categories.includes("dairy"))!;
    expect(defaultDistributor(dists, "dairy")?.id).toBe(dairy.id);
    expect(defaultDistributor(dists, "dairy", wholesale.id)?.id).toBe(wholesale.id);
    expect(
      defaultDistributor(
        dists.filter((d) => d.id !== dairy.id),
        "dairy",
      )?.id,
    ).toBe(wholesale.id);
    expect(defaultDistributor([], "dairy")).toBeNull();
  });
  it("sends a line to the supplier the owner chose", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const other = snap.distributors.find((d) => !d.categories.includes(priced.category))!;
    const [o] = await createDraftOrders(store, snap, "owner", { items: [{ sku_id: priced.id, qty: 2 }], suppliers: [{ sku_id: priced.id, distributor_id: other.id }] });
    expect(o.distributor_id).toBe(other.id);
    expect(o.distributor_name).toBe(other.name);
  });
  it("splits lines with different suppliers into separate drafts", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const [a, b] = snap.distributors;
    const second = MASTER_CATALOG.find((r) => r.category === "snacks" && r.mrp > 0)!;
    const orders = await createDraftOrders(store, snap, "owner", {
      items: [
        { sku_id: priced.id, qty: 1 },
        { sku_id: second.id, qty: 1 },
      ],
      suppliers: [
        { sku_id: priced.id, distributor_id: a.id },
        { sku_id: second.id, distributor_id: b.id },
      ],
    });
    expect(orders.map((o) => o.distributor_id).sort()).toEqual([a.id, b.id].sort());
    expect(orders.every((o) => o.status === "pending_approval")).toBe(true);
  });
  it("refuses a supplier that isn't the shop's own", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const elsewhere = (await store.listShops()).find((x) => x.id !== shop.id)!;
    const foreign = (await store.listDistributors(elsewhere.id))[0];
    await expect(
      createDraftOrders(store, snap, "owner", { items: [{ sku_id: priced.id, qty: 1 }], suppliers: [{ sku_id: priced.id, distributor_id: foreign.id }] }),
    ).rejects.toMatchObject({ code: "not_allowed" });
    await expect(
      createDraftOrders(store, snap, "owner", { items: [{ sku_id: priced.id, qty: 1 }], suppliers: [{ sku_id: priced.id, distributor_id: "made-up" }] }),
    ).rejects.toMatchObject({ code: "not_allowed" });
  });
  it("only the owner can choose; the agent can't", async () => {
    const { store, shop } = await fresh();
    const snap = (await buildSnapshot(store, shop.id))!;
    const d = snap.distributors[0];
    await expect(
      createDraftOrders(store, snap, "agent", { items: [{ sku_id: priced.id, qty: 1 }], suppliers: [{ sku_id: priced.id, distributor_id: d.id }] }),
    ).rejects.toMatchObject({ code: "not_allowed" });
  });
});
