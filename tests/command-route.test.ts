import { beforeEach, describe, expect, it, vi } from "vitest";

// Buttons under chat and live Talk replies in the app: a tap runs the same command as on
// Telegram, for the session's own shop only, and never approves an order.
vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void Promise.resolve().then(fn) }));
const who: { shopId: string | null } = { shopId: null };
vi.mock("@/lib/session", () => ({
  shopOr401: async () => {
    const shop = who.shopId ? await getStore().getShop(who.shopId) : null;
    return shop ? { shop } : { error: Response.json({ error: "Please log in" }, { status: 401 }) };
  },
}));

import { POST as command } from "@/app/api/command/route";
import { POST as voiceTool } from "@/app/api/voice/tool/route";
import { getStore } from "@/lib/db";
import { MemoryStore } from "@/lib/db/memory";
import { newLiveSession } from "@/lib/live-session";
import { publishListing } from "@/lib/marketplace";
import { createDraftOrders } from "@/lib/orders";
import { generateSeed } from "@/lib/seed";
import { buildSnapshot } from "@/lib/snapshot";
import { shortCode, type WaRow } from "@/lib/wa-reply";

let store: MemoryStore;
let code: string;
const req = (body: unknown) => new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const tap = async (shopId: string, id: string) => {
  who.shopId = shopId;
  const res = await command(req({ command: id }));
  return { status: res.status, ...((await res.json()) as { text: string; actions: WaRow[]; error?: string }) };
};

beforeEach(async () => {
  const now = new Date();
  store = new MemoryStore();
  await store.resetDemo(generateSeed(now));
  (globalThis as { __dukaanStore?: unknown }).__dukaanStore = store;
  const seller = (await buildSnapshot(store, "shop-balaji", now))!;
  const buyer = (await buildSnapshot(store, "shop-lakshmi", now))!;
  const row = seller.inventory.find((r) => {
    const b = buyer.inventory.find((x) => x.sku.id === r.sku.id);
    return r.stats.stock >= 6 && (b ? b.stats.velocity * 20 - b.stats.stock : 0) >= 3 && !r.risks.some((k) => k.days_to_expiry < 25);
  })!;
  code = shortCode((await publishListing(store, seller, { sku_id: row.sku.id, qty: 5, unit_price: Math.ceil(row.unit_cost * 0.6) }, now)).id);
});

describe("tapped buttons in the app", { timeout: 20_000 }, () => {
  it("buys from a listing, and the seller accepts, by taps alone", async () => {
    const picked = await tap("shop-lakshmi", `PICK ${code}`);
    const buy = picked.actions.find((a) => a.id.startsWith("BUY "))!;
    const asked = await tap("shop-lakshmi", buy.id);
    expect(asked.status).toBe(200);
    expect(asked.text).toContain("Their answer will show in Market.");
    const deal = (await store.listDeals("shop-lakshmi")).find((d) => d.status === "requested" && shortCode(d.listing_id) === code)!;
    expect(deal.buyer_shop_id).toBe("shop-lakshmi");

    // A third shop can't answer it; the seller can.
    await tap("shop-sharma", `ACCEPT ${shortCode(deal.id)}`);
    expect((await store.listDeals("shop-lakshmi")).find((d) => d.id === deal.id)!.status).toBe("requested");
    await tap("shop-balaji", `ACCEPT ${shortCode(deal.id)}`);
    expect((await store.listDeals("shop-lakshmi")).find((d) => d.id === deal.id)!.status).toBe("accepted");
  });

  it("refuses logged-out taps and anything that isn't a command, including order approvals", async () => {
    await createDraftOrders(store, (await buildSnapshot(store, "shop-sharma"))!, "cron");
    const before = (await buildSnapshot(store, "shop-sharma"))!.pending.length;
    expect(before).toBeGreaterThan(0);
    for (const id of ["YES", "haan", "approve", "Maggi khatam"]) expect((await tap("shop-sharma", id)).status).toBe(400);
    expect((await buildSnapshot(store, "shop-sharma"))!.pending.length).toBe(before);
    who.shopId = null;
    expect((await command(req({ command: "DEALS" }))).status).toBe(401);
  });

  it("live Talk gets the buttons for the deals it read out", async () => {
    who.shopId = "shop-lakshmi";
    const res = await voiceTool(req({ session: newLiveSession("shop-lakshmi"), name: "find_market_deals", args: {} }));
    const { actions } = (await res.json()) as { actions: WaRow[] };
    expect(actions.map((a) => a.id)).toContain(`PICK ${code}`);
  });
});
