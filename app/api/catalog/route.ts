import { z } from "zod";
import { catalogAisles, searchCatalog } from "@/lib/catalog";
import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { shopOr401 } from "@/lib/session";
import { defaultDistributor } from "@/lib/snapshot";

const CATEGORY = z.enum(["staples", "oil_ghee", "dairy", "bakery", "snacks", "beverages", "instant_food", "spices", "sweets_dryfruits", "pooja", "personal_care", "home_care"]);

const Query = z.object({
  q: z.string().max(80).optional(),
  category: CATEGORY.optional(),
  sub: z.string().max(60).optional(),
  offset: z.coerce.number().int().min(0).max(10000).optional(),
  aisles: z.literal("1").optional(),
});

/**
 * Search the item catalog for the picker (add stock, add to order). Items this shop already
 * stocks or ordered recently come first, with the price it last paid.
 */
export async function GET(req: Request) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  try {
    const params = Object.fromEntries(new URL(req.url).searchParams);
    const q = Query.parse(params);
    const store = getStore();
    const [custom, batches, orders, distributors] = await Promise.all([
      store.listCustomSkus(s.shop.id),
      store.listBatches(s.shop.id),
      store.listOrders(s.shop.id, 30),
      store.listDistributors(s.shop.id),
    ]);

    const lastCost = new Map<string, number>();
    const lastDist = new Map<string, string>();
    const stocked = new Set<string>();
    for (const b of [...batches].sort((a, b) => a.purchased_at.localeCompare(b.purchased_at))) {
      lastCost.set(b.sku_id, b.unit_cost);
      if (b.distributor_id) lastDist.set(b.sku_id, b.distributor_id);
      stocked.add(b.sku_id);
    }
    const recent = new Set(orders.flatMap((o) => o.items.map((i) => i.sku_id)));
    const boost = new Set([...recent, ...stocked]);

    const res = searchCatalog({
      q: q.q,
      category: q.category,
      sub: q.sub,
      offset: q.offset,
      limit: 40,
      custom,
      boost,
    });
    const items = res.items.map((it) => {
      const last = lastCost.get(it.id);
      return {
        ...it,
        stocked: stocked.has(it.id),
        recent: recent.has(it.id),
        last_cost: last ?? null,
        price_known: (last ?? it.cost) > 0,
        // Where an order line goes unless the owner picks another supplier (same rule as the server's).
        supplier_id: defaultDistributor(distributors, it.category, lastDist.get(it.id))?.id ?? null,
      };
    });
    return Response.json({
      items,
      total: res.total,
      ...(q.aisles ? { aisles: catalogAisles() } : {}),
    });
  } catch (e) {
    return errorResponse(e);
  }
}
