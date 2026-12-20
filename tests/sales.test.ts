import { vi, describe, it, expect } from "vitest";
vi.mock("server-only", () => ({}));
import { summarizeSales } from "@/lib/sales";
import type { MarketDeal, StockEvent } from "@/lib/types";

const NOW = new Date("2026-12-20T10:00:00Z");
const ago = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const skus = new Map([
  ["maggi", { mrp: 14 }],
  ["milk", { mrp: 30 }],
]);
const ev = (over: Partial<StockEvent>): StockEvent => ({ id: Math.random().toString(), shop_id: "me", sku_id: "maggi", type: "sale", qty: 1, source: "web", ts: ago(1), ...over });
const deal = (over: Partial<MarketDeal>): MarketDeal => ({
  id: "d1", listing_id: "l1", seller_shop_id: "me", buyer_shop_id: "them", sku_id: "milk", name: "Milk", qty: 4, unit_price: 25, total: 100,
  expiry_date: null, status: "accepted", order_id: null, created_at: ago(2), decided_at: ago(2), ...over,
});

describe("summarizeSales", () => {
  it("groups this week's sales by where they came from, at MRP", () => {
    const s = summarizeSales(
      [ev({ qty: 5 }), ev({ qty: 2, source: "whatsapp" }), ev({ qty: 3, sku_id: "milk", source: "scan" })],
      [deal({})],
      "me", skus, NOW,
    );
    expect(s.by.counter).toEqual({ value: 70, units: 5 });
    expect(s.by.chat).toEqual({ value: 28, units: 2 });
    expect(s.by.bill).toEqual({ value: 90, units: 3 });
    expect(s.by.market).toEqual({ value: 100, units: 4 });
    expect(s.total).toBe(288);
    expect(s.units).toBe(14);
  });

  it("leaves out old sales, non-sale events, purchases and unaccepted deals", () => {
    const s = summarizeSales(
      [ev({ ts: ago(8) }), ev({ type: "writeoff" }), ev({ type: "level", qty: 20 }), ev({ shop_id: "other" })],
      [deal({ status: "requested", decided_at: null }), deal({ seller_shop_id: "them", buyer_shop_id: "me" }), deal({ decided_at: ago(9) })],
      "me", skus, NOW,
    );
    expect(s.total).toBe(0);
    expect(s.units).toBe(0);
  });
});
