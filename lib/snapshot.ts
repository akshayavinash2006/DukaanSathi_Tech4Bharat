import { knownSkus } from "./catalog";
import type { Store } from "./db/store";
import {
  applicableFestivals,
  batchRisks,
  computeSkuStats,
  daysUntilVisit,
  forecastDemand,
  upcomingFestivals,
  type BatchRisk,
  type Forecast,
  type SkuStats,
} from "./forecast";
import { budgetView, type BudgetView } from "./guardrails";
import { planReorder, type ReorderPlan } from "./reorder";
import { SkuMatcher } from "./sku-match";
import { isMarketOrder, type Batch, type Category, type CreditEntry, type Distributor, type Festival, type Order, type Shop, type Sku, type SkuAlias, type StockEvent } from "./types";
import { DAY_MS, groupBy, round } from "./util";

/** Beyond this, unsold units are "slow stock", not an expiry emergency. */
export const EXPIRY_ALERT_DAYS = 60;

/** How long an approved order with no matching bill still counts as on its way. */
export const IN_TRANSIT_MAX_DAYS = 14;

export type StockStatus = "out" | "low" | "ok" | "slow" | "at_risk";

export interface InventoryRow {
  sku: Sku;
  stats: SkuStats;
  risks: BatchRisk[];
  distributor: Distributor | null;
  forecast7: Forecast;
  unit_cost: number;
  stock_value: number;
  status: StockStatus;
  /** Some units may expire unsold within EXPIRY_ALERT_DAYS. Independent of status: a low item can also have expiry risk. */
  expiry_alert: boolean;
  /** Days of cover from units that will actually sell (excludes units expiring unsold). Drives "low". */
  sellable_cover: number;
}

export interface ExpiryAction {
  kind: "return" | "discount" | "bundle" | "writeoff" | "transfer";
  label: string;
  /** Devanagari label for Hindi screens. `label` stays English for the agent and briefs. */
  label_hi: string;
  detail: string;
}

export interface ExpiryAlert {
  risk: BatchRisk;
  sku: Sku;
  action: ExpiryAction;
}

export interface ShopSnapshot {
  shop: Shop;
  now: Date;
  skus: Sku[];
  skuMap: Map<string, Sku>;
  distributors: Distributor[];
  inventory: InventoryRow[];
  expiring: ExpiryAlert[];
  budget: BudgetView;
  plan: ReorderPlan;
  orders: Order[];
  pending: Order[];
  festivals: (Festival & { days_away: number })[];
  lastCost: Map<string, number>;
  matcher: SkuMatcher;
  /** Nothing recorded yet: no bills, stock reports or khata. */
  is_empty: boolean;
  metrics: {
    stock_value: number;
    value_at_risk: number;
    slow_stock_value: number;
    out_count: number;
    low_count: number;
    stockouts_30d: number;
    writeoff_value_30d: number;
  };
}

export function suggestExpiryAction(risk: BatchRisk, sku: Sku, dist: Distributor | null, now: Date): ExpiryAction {
  const visitIn = dist ? daysUntilVisit(dist.visit_days, now, dist.lead_days) : null;
  if (risk.expired) {
    return dist?.accepts_returns
      ? { kind: "return", label: "Remove & claim credit", label_hi: "हटाएं, क्रेडिट लें", detail: `Expired. Take it off the shelf and ask ${dist.name} for a credit note on the next visit.` }
      : { kind: "writeoff", label: "Remove from shelf", label_hi: "शेल्फ़ से हटाएं", detail: "Expired. Take it off the shelf today, because selling it risks customers' trust." };
  }
  if (risk.days_to_expiry <= 7) {
    const pct = risk.days_to_expiry <= 3 ? 25 : 15;
    const price = Math.round(sku.mrp * (1 - pct / 100));
    return { kind: "discount", label: `Sell at ₹${price} (−${pct}%)`, label_hi: `₹${price} में बेचें (−${pct}%)`, detail: `Put it at the counter. ${risk.units_at_risk} units won't sell at the normal pace in ${risk.days_to_expiry} days.` };
  }
  if (dist?.accepts_returns && visitIn !== null && visitIn < risk.days_to_expiry - 2) {
    return { kind: "return", label: "Return to distributor", label_hi: "डिस्ट्रीब्यूटर को लौटाएं", detail: `Hand ${risk.units_at_risk} units back to ${dist.name} on ${visitIn === 0 ? "today's visit" : visitIn === 1 ? "tomorrow's visit" : `the visit in ${visitIn} days`}, before expiry.` };
  }
  return { kind: "bundle", label: "Bundle / small discount", label_hi: "बंडल / थोड़ी छूट", detail: `Offer ${risk.units_at_risk} units with a fast mover or at 10% off; ${risk.days_to_expiry} days left.` };
}

/**
 * The supplier a line goes to when the owner hasn't picked one: whoever the shop last bought it from,
 * else the first supplier that carries its category, else the wholesale market. Null when the shop
 * has no suppliers at all.
 */
export function defaultDistributor(distributors: Distributor[], category: Category, lastDistributorId?: string | null): Distributor | null {
  return (
    (lastDistributorId && distributors.find((d) => d.id === lastDistributorId)) ||
    distributors.find((d) => d.categories.includes(category)) ||
    distributors.find((d) => d.kind === "wholesale") ||
    null
  );
}

export async function buildSnapshot(store: Store, shopId: string, now: Date = new Date()): Promise<ShopSnapshot | null> {
  const shop = await store.getShop(shopId);
  if (!shop) return null;
  const [custom, aliases, distributors, batches, events, credit, orders] = await Promise.all([
    store.listCustomSkus(shopId),
    store.listAliases(shopId),
    store.listDistributors(shopId),
    store.listBatches(shopId),
    store.listEvents(shopId),
    store.listCredit(shopId),
    store.listOrders(shopId),
  ]);
  return computeSnapshot({ shop, custom, aliases, distributors, batches, events, credit, orders, now });
}

export function computeSnapshot(input: {
  shop: Shop;
  custom: Sku[];
  aliases: SkuAlias[];
  distributors: Distributor[];
  batches: Batch[];
  events: StockEvent[];
  credit: CreditEntry[];
  orders: Order[];
  now: Date;
}): ShopSnapshot {
  const { shop, custom, aliases, distributors, batches, events, credit, orders, now } = input;
  // Core + custom + the catalog items this shop has touched. Not the whole master catalog: this list
  // feeds the bill matcher, the planner and the photo-reading prompt.
  const touched = [...batches.map((b) => b.sku_id), ...events.map((e) => e.sku_id), ...orders.flatMap((o) => o.items.map((i) => i.sku_id)), ...aliases.map((a) => a.sku_id)];
  const allSkus: Sku[] = knownSkus(custom, touched);
  const skuMap = new Map(allSkus.map((s) => [s.id, s]));
  const batchesBySku = groupBy(batches, (b) => b.sku_id);
  const eventsBySku = groupBy(events, (e) => e.sku_id);

  const lastCost = new Map<string, number>();
  const lastDist = new Map<string, string>();
  for (const b of [...batches].sort((a, b) => a.purchased_at.localeCompare(b.purchased_at))) {
    lastCost.set(b.sku_id, b.unit_cost);
    if (b.distributor_id) lastDist.set(b.sku_id, b.distributor_id);
  }
  const distributorFor = (sku: Sku): Distributor | null => defaultDistributor(distributors, sku.category, lastDist.get(sku.id));

  const festivals = applicableFestivals(shop.region);
  const stats = new Map<string, SkuStats>();
  const risks = new Map<string, BatchRisk[]>();
  const inventory: InventoryRow[] = [];
  const skus = allSkus.filter((s) => batchesBySku.has(s.id));

  for (const sku of skus) {
    const bs = batchesBySku.get(sku.id) ?? [];
    const st = computeSkuStats(sku, bs, eventsBySku.get(sku.id) ?? [], now, festivals);
    const rk = batchRisks(bs, st, now);
    stats.set(sku.id, st);
    risks.set(sku.id, rk);
    const dist = distributorFor(sku);
    const lead = dist ? daysUntilVisit(dist.visit_days, now, dist.lead_days) : 2;
    const unit = lastCost.get(sku.id) ?? sku.cost;
    const expiryAlert = rk.some((x) => x.days_to_expiry <= EXPIRY_ALERT_DAYS);
    // Units that will expire unsold can't cover demand, so judge "low" on the rest.
    const usable = Math.max(0, st.stock - rk.reduce((s, x) => s + x.units_at_risk, 0));
    const usableCover = st.stock > 0 && Number.isFinite(st.days_cover) ? st.days_cover * (usable / st.stock) : st.days_cover;
    // Running out wins over expiry: the shelf going empty is the more urgent problem,
    // and the expiry cards still list the at-risk units separately.
    let status: StockStatus = "ok";
    if (st.stock < 0.5) status = "out";
    else if (usableCover <= lead + 2) status = "low";
    else if (expiryAlert) status = "at_risk";
    // One purchase and no counts yet: too early to call it slow (its rate is only a guess).
    else if (st.days_cover > 45 && (st.observations > 0 || bs.length >= 2)) status = "slow";
    inventory.push({
      sku,
      stats: st,
      risks: rk,
      distributor: dist,
      forecast7: forecastDemand(st.velocity, sku.category, now, 7, festivals),
      unit_cost: unit,
      stock_value: Math.round(st.stock * unit),
      status,
      expiry_alert: expiryAlert,
      sellable_cover: usableCover,
    });
  }

  const expiring: ExpiryAlert[] = inventory
    .flatMap((row) => row.risks.map((risk) => ({ risk, sku: row.sku, action: suggestExpiryAction(risk, row.sku, row.distributor, now) })))
    .filter((a) => a.risk.days_to_expiry <= EXPIRY_ALERT_DAYS)
    .sort((a, b) => a.risk.days_to_expiry - b.risk.days_to_expiry || b.risk.value_at_risk - a.risk.value_at_risk);

  const budget = budgetView(shop, credit, orders, now);
  const pending = orders.filter((o) => o.status === "pending_approval");
  const pendingQty = new Map<string, number>();
  // An approved order stays "on its way" until stock of that item actually arrives
  // (a scanned bill adds a batch after the approval), not for a fixed 3 days: otherwise
  // an unscanned delivery gets ordered a second time. After 14 days we assume it came.
  const inTransitSince = now.getTime() - IN_TRANSIT_MAX_DAYS * DAY_MS;
  const lastArrival = new Map<string, number>();
  for (const b of batches) lastArrival.set(b.sku_id, Math.max(lastArrival.get(b.sku_id) ?? 0, Date.parse(b.purchased_at)));
  for (const o of orders) {
    // Market purchases arrive as a batch at once, so they're never "in transit".
    if (isMarketOrder(o)) continue;
    const decided = Date.parse(o.decided_at ?? o.created_at);
    const open = o.status === "pending_approval" || (o.status === "approved" && decided >= inTransitSince);
    if (!open) continue;
    for (const it of o.items) {
      if (o.status === "approved" && (lastArrival.get(it.sku_id) ?? 0) >= decided) continue; // delivered
      pendingQty.set(it.sku_id, (pendingQty.get(it.sku_id) ?? 0) + it.qty);
    }
  }
  // Drafts waiting for approval aren't spent yet, but the plan shouldn't double-count them.
  const pendingValue = pending.reduce((s, o) => s + o.total, 0);

  const plan = planReorder({
    skus,
    stats,
    risks,
    distributorFor,
    lastCost,
    pendingQty,
    festivals,
    now,
    availableBudget: Math.max(0, budget.available - pendingValue),
  });

  const since30 = now.getTime() - 30 * DAY_MS;
  const writeoff_value_30d = Math.round(
    events
      .filter((e) => e.type === "writeoff" && Date.parse(e.ts) >= since30)
      .reduce((s, e) => s + e.qty * (lastCost.get(e.sku_id) ?? skuMap.get(e.sku_id)?.cost ?? 0), 0),
  );

  return {
    shop,
    now,
    skus,
    skuMap,
    distributors,
    inventory: inventory.sort((a, b) => a.stats.days_cover - b.stats.days_cover),
    expiring,
    budget,
    plan,
    orders,
    pending,
    festivals: upcomingFestivals(now, 30, festivals),
    lastCost,
    matcher: new SkuMatcher(allSkus, aliases),
    is_empty: batches.length === 0 && events.length === 0 && credit.length === 0,
    metrics: {
      stock_value: inventory.reduce((s, r) => s + r.stock_value, 0),
      value_at_risk: expiring.reduce((s, a) => s + a.risk.value_at_risk, 0),
      slow_stock_value: inventory.filter((r) => r.status === "slow").reduce((s, r) => s + r.stock_value, 0),
      out_count: inventory.filter((r) => r.status === "out").length,
      low_count: inventory.filter((r) => r.status === "low").length,
      stockouts_30d: inventory.reduce((s, r) => s + r.stats.stockouts_30d, 0),
      writeoff_value_30d,
    },
  };
}

export function velocityLabel(v: number): string {
  if (v >= 1) return `${round(v, 1)}/day`;
  if (v > 0) return `${round(v * 7, 1)}/week`;
  return "no sales seen";
}
