import { vi, describe, expect, it } from "vitest";

vi.mock("server-only", () => ({}));
import { MemoryStore } from "@/lib/db/memory";
import { GuardrailError } from "@/lib/guardrails";
import { awaitingReceipt, createDraftOrders, decideOrder, receiveOrder, RECEIVE_WINDOW_DAYS } from "@/lib/orders";
import { generateSeed } from "@/lib/seed";
import { buildSnapshot } from "@/lib/snapshot";
import { MARKET_ORDER_NOTE, type Order } from "@/lib/types";

async function approvedOrder() {
  const store = new MemoryStore();
  await store.resetDemo(generateSeed());
  const shop = (await store.listShops()).find((s) => s.id === "shop-lakshmi")!;
  const snap = (await buildSnapshot(store, shop.id))!;
  const [draft] = await createDraftOrders(store, snap, "owner", {
    items: [
      { sku_id: "tata-salt-1kg", qty: 5 },
      { sku_id: "aashirvaad-atta-5kg", qty: 2 },
    ],
  });
  await decideOrder(store, shop.id, draft.id, "approve", "owner");
  return { store, shop, order: (await store.getOrder(draft.id))! };
}

const stockOf = async (store: MemoryStore, shopId: string, skuId: string) =>
  (await buildSnapshot(store, shopId))!.inventory.find((r) => r.sku.id === skuId)?.stats.stock ?? 0;

describe("receiving an approved order", () => {
  it("asks about the approved order until it is answered", async () => {
    const { store, shop, order } = await approvedOrder();
    expect(awaitingReceipt(await store.listOrders(shop.id)).map((o) => o.id)).toEqual([order.id]);
    await receiveOrder(store, shop.id, order.id);
    expect(awaitingReceipt(await store.listOrders(shop.id))).toEqual([]);
  });

  it("adds what came to stock at the order's price, with the owner's counts", async () => {
    const { store, shop, order } = await approvedOrder();
    const saltBefore = await stockOf(store, shop.id, "tata-salt-1kg");
    const attaBefore = await stockOf(store, shop.id, "aashirvaad-atta-5kg");
    const batchesBefore = (await store.listBatches(shop.id)).length;

    // Only 4 salt came, and no atta.
    const res = await receiveOrder(store, shop.id, order.id, { items: [{ sku_id: "tata-salt-1kg", qty: 4 }, { sku_id: "aashirvaad-atta-5kg", qty: 0 }] });
    expect(res).toMatchObject({ added: 1, units: 4 });
    expect(res.order.receipt).toBe("added");

    const batches = await store.listBatches(shop.id);
    expect(batches.length).toBe(batchesBefore + 1);
    const b = batches.at(-1)!;
    expect(b).toMatchObject({ sku_id: "tata-salt-1kg", qty_in: 4, unit_cost: order.items.find((i) => i.sku_id === "tata-salt-1kg")!.unit_cost, distributor_id: order.distributor_id, bill_id: null });
    expect(b.expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    expect(await stockOf(store, shop.id, "tata-salt-1kg")).toBeCloseTo(saltBefore + 4, 0);
    expect(await stockOf(store, shop.id, "aashirvaad-atta-5kg")).toBeCloseTo(attaBefore, 0);
  });

  it("takes the order as placed when no counts are given", async () => {
    const { store, shop, order } = await approvedOrder();
    const res = await receiveOrder(store, shop.id, order.id);
    expect(res.units).toBe(7);
  });

  it("never adds the same order twice", async () => {
    const { store, shop, order } = await approvedOrder();
    await receiveOrder(store, shop.id, order.id);
    await expect(receiveOrder(store, shop.id, order.id)).rejects.toBeInstanceOf(GuardrailError);
    const results = await Promise.allSettled([receiveOrder(store, shop.id, order.id), receiveOrder(store, shop.id, order.id)]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
  });

  it("lets the owner dismiss it without adding stock", async () => {
    const { store, shop, order } = await approvedOrder();
    const before = (await store.listBatches(shop.id)).length;
    const res = await receiveOrder(store, shop.id, order.id, { skip: true });
    expect(res).toMatchObject({ added: 0, units: 0 });
    expect((await store.getOrder(order.id))!.receipt).toBe("skipped");
    expect((await store.listBatches(shop.id)).length).toBe(before);
  });

  it("refuses drafts and other shops' orders", async () => {
    const store = new MemoryStore();
    await store.resetDemo(generateSeed());
    const snap = (await buildSnapshot(store, "shop-lakshmi"))!;
    const [draft] = await createDraftOrders(store, snap, "owner", { items: [{ sku_id: "tata-salt-1kg", qty: 1 }] });
    await expect(receiveOrder(store, "shop-lakshmi", draft.id)).rejects.toThrow(/approved/);
    await expect(receiveOrder(store, "shop-sharma", draft.id)).rejects.toThrow(/not found/);
  });
});

describe("awaitingReceipt", () => {
  const now = new Date("2026-12-20T10:00:00Z");
  const o = (over: Partial<Order>): Order => ({
    id: "o", shop_id: "s", distributor_id: null, distributor_name: "D", status: "approved", total: 1, items: [], created_by: "owner",
    note: null, joint_group_id: null, created_at: "2026-12-18T10:00:00Z", decided_at: "2026-12-18T10:00:00Z", ...over,
  });

  it("leaves out market orders, old orders, answered orders and drafts", () => {
    const old = new Date(now.getTime() - (RECEIVE_WINDOW_DAYS + 1) * 86_400_000).toISOString();
    const list = [
      o({ id: "keep" }),
      o({ id: "market", note: `${MARKET_ORDER_NOTE}d1` }),
      o({ id: "old", decided_at: old }),
      o({ id: "done", received_at: "2026-12-19T10:00:00Z", receipt: "added" }),
      o({ id: "draft", status: "pending_approval", decided_at: null }),
    ];
    expect(awaitingReceipt(list, now).map((x) => x.id)).toEqual(["keep"]);
  });
});
