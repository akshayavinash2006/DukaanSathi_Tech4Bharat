import type { Store } from "./db/store";
import type { MarketDeal, Sku, StockEvent } from "./types";

// No "server-only": the home page meter (components/ui.tsx) imports the channel list.
const DAY_MS = 86_400_000;

/** Where a sale came from, as the home page groups them. */
export type SaleChannel = "counter" | "chat" | "bill" | "upi" | "market";
export const SALE_CHANNELS: SaleChannel[] = ["counter", "chat", "bill", "upi", "market"];

export interface SalesSummary {
  total: number;
  units: number;
  by: Record<SaleChannel, { value: number; units: number }>;
}

const CHANNEL_OF: Record<StockEvent["source"], SaleChannel> = {
  web: "counter",
  seed: "counter",
  whatsapp: "chat", // WhatsApp and Telegram both arrive as "whatsapp"
  scan: "bill",
  upi: "upi",
};

/**
 * Sales the owner logged over the last 7 days, by where they came from.
 * Customer sales use the price on a scanned sale bill when there is one, and MRP otherwise.
 * Neighbour market sales use the agreed deal total.
 */
export function summarizeSales(events: StockEvent[], deals: MarketDeal[], shopId: string, skuMap: Map<string, Pick<Sku, "mrp">>, now: Date, days = 7): SalesSummary {
  const since = now.getTime() - days * DAY_MS;
  const until = now.getTime();
  const by = Object.fromEntries(SALE_CHANNELS.map((c) => [c, { value: 0, units: 0 }])) as SalesSummary["by"];
  const inWindow = (ts: string | null) => {
    if (!ts) return false;
    const t = Date.parse(ts);
    return t >= since && t <= until;
  };
  for (const e of events) {
    if (e.type !== "sale" || e.shop_id !== shopId || !inWindow(e.ts)) continue;
    const b = by[CHANNEL_OF[e.source] ?? "counter"];
    b.units += e.qty;
    // The bill's price when the sale was scanned with one; otherwise MRP.
    b.value += e.qty * (e.unit_price != null && e.unit_price > 0 ? e.unit_price : (skuMap.get(e.sku_id)?.mrp ?? 0));
  }
  for (const d of deals) {
    if (d.seller_shop_id !== shopId || d.status !== "accepted" || !inWindow(d.decided_at ?? d.created_at)) continue;
    by.market.units += d.qty;
    by.market.value += d.total;
  }
  for (const c of SALE_CHANNELS) by[c].value = Math.round(by[c].value);
  return {
    total: SALE_CHANNELS.reduce((s, c) => s + by[c].value, 0),
    units: SALE_CHANNELS.reduce((s, c) => s + by[c].units, 0),
    by,
  };
}

export async function loadWeeklySales(store: Store, shopId: string, skuMap: Map<string, Pick<Sku, "mrp">>, now = new Date()): Promise<SalesSummary> {
  const [events, deals] = await Promise.all([store.listEvents(shopId), store.listDeals(shopId)]);
  return summarizeSales(events, deals, shopId, skuMap, now);
}
