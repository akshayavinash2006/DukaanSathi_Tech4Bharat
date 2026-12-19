import { isNeighbour, nearbySnapshots, type NearbySnapshot } from "./cluster";
import type { Store } from "./db/store";
import { GuardrailError, assertWithinBudget, budgetView } from "./guardrails";
import { logPaymentEvent } from "./payment-log";
import { withDealLock, withShopLock } from "./shop-lock";
import { buildSnapshot, type ShopSnapshot } from "./snapshot";
import { dealWeight, quoteVehicles } from "./transport";
import { MARKET_ORDER_NOTE, type Batch, type Category, type Listing, type ListingReason, type MarketDeal, type MarketPayment, type Order, type PaymentActor, type Shop, type StockEvent } from "./types";
import { DAY_MS, addDays, daysBetween, round, uid } from "./util";

// Neighbour market: a shop lists dead / slow / near-expiry stock at a discount,
// nearby shops that can actually sell it get it recommended, and the deal runs
// in-app. Both owners decide: the buyer requests, the seller accepts. The agent
// can only recommend. These are the only code paths that write listings/deals.

/** Lowest price a listing may ask, as a share of the seller's landed cost. */
export const MIN_PRICE_RATIO = 0.4;
const MAX_LISTING_DAYS = 14;
/** Too close to expiry to hand to someone else. */
const MIN_DAYS_TO_EXPIRY = 3;
/** How long a request may hold units before it lapses. */
export const HOLD_HOURS = 24;
/** Horizon for items without an expiry date. */
const NO_EXPIRY_HORIZON = 21;

// ---------------------------------------------------------------------------
// Seller side: what should I list?
// ---------------------------------------------------------------------------

export interface LikelyBuyer {
  shop_name: string;
  distance_km: number | null;
  qty: number;
}

export interface ListingSuggestion {
  sku_id: string;
  name: string;
  qty: number;
  unit_cost: number;
  unit_price: number;
  discount_pct: number;
  mrp: number;
  expiry_date: string | null;
  days_to_expiry: number | null;
  reason: Exclude<ListingReason, "manual">;
  why: string;
  why_hi: string;
  likely_buyers: LikelyBuyer[];
}

function discountFor(reason: ListingSuggestion["reason"], daysToExpiry: number | null): number {
  if (reason === "near_expiry") return daysToExpiry !== null && daysToExpiry <= 7 ? 25 : daysToExpiry !== null && daysToExpiry <= 30 ? 15 : 10;
  return reason === "dead" ? 20 : 10;
}

/** Neighbours who would sell `qty` of this item before `horizonDays` run out. */
function likelyBuyers(skuId: string, horizonDays: number, neighbours: NearbySnapshot[], meId: string): LikelyBuyer[] {
  return neighbours
    .filter((n) => n.shop.id !== meId)
    .map((n) => {
      const row = n.inventory.find((r) => r.sku.id === skuId);
      const v = row?.stats.velocity ?? 0;
      const room = v * Math.min(horizonDays, 30) - (row?.stats.stock ?? 0);
      return { shop_name: n.shop.name, distance_km: n.distance_km === null ? null : round(n.distance_km, 1), qty: Math.floor(room) };
    })
    .filter((b) => b.qty >= 1)
    .sort((a, b) => b.qty - a.qty);
}

/** Dead, slow and near-expiry stock worth offering to neighbours, with a suggested price. */
export function suggestListings(me: ShopSnapshot, neighbours: NearbySnapshot[], myActive: Listing[] = []): ListingSuggestion[] {
  const listed = new Set(myActive.filter((l) => l.status === "active").map((l) => l.sku_id));
  const out: ListingSuggestion[] = [];
  for (const row of me.inventory) {
    if (listed.has(row.sku.id)) continue;
    const stock = Math.floor(row.stats.stock);
    if (stock < 2) continue;
    const live = row.risks.filter((r) => !r.expired && r.units_at_risk > 0);
    const v = row.stats.velocity;

    let reason: ListingSuggestion["reason"] | null = null;
    let qty = 0;
    let expiry: string | null = null;
    let dte: number | null = null;
    let why = "";
    let whyHi = "";

    if (live.length) {
      const first = live.reduce((a, b) => (a.days_to_expiry <= b.days_to_expiry ? a : b));
      if (first.days_to_expiry < MIN_DAYS_TO_EXPIRY) continue;
      reason = "near_expiry";
      qty = live.reduce((s, r) => s + r.units_at_risk, 0);
      expiry = first.expiry_date;
      dte = first.days_to_expiry;
      why = `${qty} won't sell here before expiry in ${dte} days`;
      whyHi = `${qty} पीस ${dte} दिन में एक्सपायरी से पहले यहां नहीं बिकेंगे`;
    } else {
      const excess = Math.floor(row.stats.stock - v * 30);
      if (excess < 2 || (row.status !== "slow" && v >= 0.05)) continue;
      reason = v < 0.05 ? "dead" : "slow";
      qty = excess;
      const dated = row.risks.filter((r) => !r.expired).sort((a, b) => a.days_to_expiry - b.days_to_expiry)[0];
      expiry = dated?.expiry_date ?? null;
      dte = dated?.days_to_expiry ?? null;
      if (dte !== null && dte < MIN_DAYS_TO_EXPIRY) continue;
      why = reason === "dead" ? "No sales seen recently" : `More than a month of stock (${Math.round(row.stats.days_cover)} days of cover)`;
      whyHi = reason === "dead" ? "हाल में कोई बिक्री नहीं" : `एक महीने से ज़्यादा का स्टॉक (${Math.round(row.stats.days_cover)} दिन)`;
    }

    qty = Math.min(qty, stock);
    if (qty < 2) continue;
    const discount = discountFor(reason, dte);
    out.push({
      sku_id: row.sku.id,
      name: row.sku.name,
      qty,
      unit_cost: row.unit_cost,
      unit_price: round(row.unit_cost * (1 - discount / 100), 2),
      discount_pct: discount,
      mrp: row.sku.mrp,
      expiry_date: expiry,
      days_to_expiry: dte,
      reason,
      why,
      why_hi: whyHi,
      likely_buyers: likelyBuyers(row.sku.id, dte ?? NO_EXPIRY_HORIZON, neighbours, me.shop.id),
    });
  }
  return out.sort((a, b) => Number(b.likely_buyers.length > 0) - Number(a.likely_buyers.length > 0) || b.qty * b.unit_cost - a.qty * a.unit_cost);
}

// ---------------------------------------------------------------------------
// Buyer side: which listings should I buy?
// ---------------------------------------------------------------------------

/** Something in stock the owner may list by hand from the "Add item" picker (any item, not just suggestions). */
export interface SellableItem {
  sku_id: string;
  name: string;
  brand: string;
  category: Category;
  pack: string;
  mrp: number;
  unit_cost: number;
  /** Units in stock and not already promised to a buyer. */
  free: number;
  /** Starting price: the suggestion's price if there is one, else 10% under cost (as publishListing would use). */
  suggested_price: number;
  /** Allowed price range per unit (see checkPrice). */
  min_price: number;
  max_price: number;
  expiry_date: string | null;
  /** Why it can't be listed right now, or null if it can. */
  blocked: "listed" | "promised" | "expiring" | null;
}

/** Units of an item promised to buyers: the same count publishListing subtracts (accepted and not moved, or held by a request). */
function promisedFromDeals(deals: MarketDeal[], sellerShopId: string, skuId: string): number {
  return deals
    .filter((d) => d.seller_shop_id === sellerShopId && d.sku_id === skuId && !!d.reserved)
    .filter((d) => (d.status === "accepted" && !d.stock_moved) || d.status === "requested")
    .reduce((n, d) => n + d.qty, 0);
}

/**
 * Everything the shop has in stock, with how many it could list and at what prices. The server still
 * re-checks all of this in publishListing; this only lets the picker show it up front.
 */
export function sellableStock(me: ShopSnapshot, deals: MarketDeal[], myActive: Listing[], suggestions: ListingSuggestion[], now: Date = me.now): SellableItem[] {
  const listed = new Set(myActive.filter((l) => l.status === "active").map((l) => l.sku_id));
  const suggested = new Map(suggestions.map((sg) => [sg.sku_id, sg.unit_price]));
  const out: SellableItem[] = [];
  for (const row of me.inventory) {
    const stock = Math.round(row.stats.stock);
    if (stock < 1 || !(row.unit_cost > 0)) continue;
    const free = stock - promisedFromDeals(deals, me.shop.id, row.sku.id);
    const firstLive = row.risks.filter((r) => !r.expired).sort((a, b) => a.days_to_expiry - b.days_to_expiry)[0];
    const expiry = firstLive?.expiry_date ?? null;
    const cost = round(row.unit_cost, 2);
    out.push({
      sku_id: row.sku.id,
      name: row.sku.name,
      brand: row.sku.brand,
      category: row.sku.category,
      pack: row.sku.pack,
      mrp: row.sku.mrp,
      unit_cost: cost,
      free: Math.max(0, free),
      suggested_price: round(suggested.get(row.sku.id) ?? cost * 0.9, 2),
      min_price: Math.ceil(cost * MIN_PRICE_RATIO),
      max_price: cost,
      expiry_date: expiry,
      blocked: listed.has(row.sku.id) ? "listed" : free < 1 ? "promised" : expiry && daysBetween(now, expiry) < MIN_DAYS_TO_EXPIRY ? "expiring" : null,
    });
  }
  return out.sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked) || a.name.localeCompare(b.name));
}

export interface DealRecommendation {
  listing: Listing;
  seller_name: string;
  distance_km: number | null;
  suggested_qty: number;
  my_unit_cost: number;
  pct_off: number;
  saving: number;
  days_to_expiry: number | null;
  in_plan: boolean;
  why: string;
  why_hi: string;
  score: number;
  /** Price saving before delivery. `saving` is after the estimated delivery fare. */
  gross_saving: number;
  /** Cheapest vehicle that fits, for the estimated road distance; null when either shop has no location. */
  delivery_est: number | null;
}

/** Roads wind: straight-line distance times this is a fair road-distance guess (the booking uses the real route). */
const ROAD_FACTOR = 1.3;

/** Fare of the smallest vehicle that carries `qty` of this item over `km` (straight line). */
export function deliveryEstimate(km: number | null, qty: number, sku: { pack: string; name: string } | null): number | null {
  if (km === null) return null;
  const kg = dealWeight(qty, sku).total_kg;
  const v = quoteVehicles(km * ROAD_FACTOR, kg).find((q) => q.recommended);
  return v ? v.fare.total : null;
}

export function listingLive(l: Listing, now: Date): boolean {
  if (l.status !== "active" || l.qty_available <= 0) return false;
  if (Date.parse(l.expires_at) <= now.getTime()) return false;
  return !l.expiry_date || daysBetween(now, l.expiry_date) >= 1;
}

/**
 * Listings from neighbours that I can sell before they expire and that cost
 * less than I usually pay. Ranked by saving, boosted when the item is already
 * on my reorder list or I'm running low.
 */
export function recommendDeals(me: ShopSnapshot, listings: Listing[], sellers: Map<string, { name: string; distance_km: number | null }>, now: Date = me.now): DealRecommendation[] {
  const out: DealRecommendation[] = [];
  for (const l of listings) {
    if (l.seller_shop_id === me.shop.id || !listingLive(l, now)) continue;
    const seller = sellers.get(l.seller_shop_id);
    if (!seller) continue;
    const row = me.inventory.find((r) => r.sku.id === l.sku_id);
    const v = row?.stats.velocity ?? 0;
    if (v < 0.05) continue; // I can't sell it either
    const dte = l.expiry_date ? daysBetween(now, l.expiry_date) : null;
    const horizon = Math.min(dte !== null ? dte - 1 : NO_EXPIRY_HORIZON, 30);
    const room = Math.floor(v * horizon - (row?.stats.stock ?? 0));
    const planLine = me.plan.lines.find((p) => p.sku_id === l.sku_id);
    const want = Math.max(room, planLine && dte !== null && dte > 7 ? Math.min(planLine.qty, Math.floor(v * horizon)) : 0);
    const qty = Math.min(l.qty_available, want);
    if (qty < 1) continue;
    const myCost = me.lastCost.get(l.sku_id) ?? row?.sku.cost ?? l.seller_unit_cost;
    const gross = Math.round((myCost - l.unit_price) * qty);
    // A discount that the delivery eats isn't a deal: judge it after the cheapest vehicle's fare.
    const delivery = deliveryEstimate(seller.distance_km, qty, row?.sku ?? { pack: "", name: l.name });
    const saving = gross - (delivery ?? 0);
    if (saving <= 0) continue;
    const urgent = row?.status === "out" || row?.status === "low";
    const clears = Math.max(1, Math.round(((row?.stats.stock ?? 0) + qty) / v));
    const supplier = planLine?.distributor_name.split(" (")[0];
    // English for the agent and chat bots; Devanagari for Hindi screens.
    const parts = [`You sell ~${round(v * 7, 1)}/week, so ${qty} clears in ${clears} days`];
    const partsHi = [`आप हफ़्ते में ~${round(v * 7, 1)} बेचते हैं, ${qty} पीस ${clears} दिन में निकल जाएंगे`];
    if (planLine) {
      parts.push(`already on your reorder list from ${supplier}`);
      partsHi.push(`${supplier} के ऑर्डर में पहले से है`);
    }
    if (urgent) {
      parts.push(row?.status === "out" ? "you're out of it" : "you're running low");
      partsHi.push(row?.status === "out" ? "आपके पास खत्म है" : "आपके पास कम है");
    }
    if (delivery !== null) {
      parts.push(`after ~₹${delivery} delivery`);
      partsHi.push(`~₹${delivery} डिलीवरी के बाद`);
    }
    out.push({
      listing: l,
      seller_name: seller.name,
      gross_saving: gross,
      delivery_est: delivery,
      distance_km: seller.distance_km === null ? null : round(seller.distance_km, 1),
      suggested_qty: qty,
      my_unit_cost: round(myCost, 2),
      pct_off: Math.round((1 - l.unit_price / myCost) * 100),
      saving,
      days_to_expiry: dte,
      in_plan: !!planLine,
      why: parts.join("; "),
      why_hi: partsHi.join("; "),
      score: saving * (planLine ? 1.5 : 1) * (urgent ? 1.3 : 1),
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// Loading the market for one shop
// ---------------------------------------------------------------------------

/** Marks listings past their end date as expired. Returns the ones still live. */
async function expireStale(store: Store, listings: Listing[], now: Date): Promise<Listing[]> {
  const live: Listing[] = [];
  for (const l of listings) {
    if (l.status === "active" && !listingLive(l, now)) {
      await store.updateListing(l.id, { status: l.qty_available <= 0 ? "sold_out" : "expired" }, { status: "active" });
    } else live.push(l);
  }
  return live;
}

export interface MarketView {
  me: NearbySnapshot;
  neighbours: NearbySnapshot[];
  /** Live listings from neighbours (not mine). */
  listings: (Listing & { seller_name: string; distance_km: number | null })[];
  myListings: Listing[];
  recommendations: DealRecommendation[];
  suggestions: ListingSuggestion[];
  /** All in-stock items, for listing by hand. */
  sellable: SellableItem[];
  incoming: MarketDeal[];
  outgoing: MarketDeal[];
  pastDeals: MarketDeal[];
  shopNames: Map<string, string>;
}

export async function loadMarket(store: Store, shop: Shop, now: Date = new Date()): Promise<MarketView | null> {
  const snaps = await nearbySnapshots(store, shop, now);
  const me = snaps.find((s) => s.shop.id === shop.id);
  if (!me) return null;
  // Anyone can run a demo shop, so demo and real shops never see or trade with each other.
  const neighbours = snaps.filter((s) => s.shop.id !== shop.id && s.shop.is_demo === me.shop.is_demo);
  const sellers = new Map(neighbours.map((n) => [n.shop.id, { name: n.shop.name, distance_km: n.distance_km }]));
  await Promise.all([shop.id, ...sellers.keys()].map((id) => sweepHolds(store, id, now).catch((e) => console.error("hold sweep failed", id, e))));
  const [theirs, mine, deals, allShops] = await Promise.all([
    neighbours.length ? store.listListings({ sellerIds: [...sellers.keys()], status: "active" }) : Promise.resolve([]),
    store.listListings({ sellerIds: [shop.id] }),
    store.listDeals(shop.id),
    store.listShops(),
  ]);
  const live = await expireStale(store, theirs, now);
  const myLive = await expireStale(store, mine, now);
  const shopNames = new Map(allShops.map((s) => [s.id, s.name]));
  const outgoing = deals.filter((d) => d.buyer_shop_id === shop.id && d.status === "requested");
  const alreadyAsked = new Set(outgoing.map((d) => d.listing_id));
  const suggestions = suggestListings(me, [me, ...neighbours], myLive);
  return {
    me,
    neighbours,
    listings: live.map((l) => ({ ...l, seller_name: sellers.get(l.seller_shop_id)!.name, distance_km: sellers.get(l.seller_shop_id)!.distance_km })),
    myListings: myLive.filter((l) => l.status === "active" || Date.parse(l.created_at) >= now.getTime() - 7 * DAY_MS),
    recommendations: recommendDeals(me, live, sellers, now).filter((r) => !alreadyAsked.has(r.listing.id)),
    suggestions,
    sellable: sellableStock(me, deals, myLive, suggestions, now),
    incoming: deals.filter((d) => d.seller_shop_id === shop.id && d.status === "requested"),
    outgoing,
    pastDeals: deals.filter((d) => d.status !== "requested").slice(0, 15),
    shopNames,
  };
}

// ---------------------------------------------------------------------------
// Actions (owner only; called from API routes)
// ---------------------------------------------------------------------------

function listingEnd(expiry: string | null, now: Date): string {
  const cap = addDays(now, MAX_LISTING_DAYS).getTime();
  // Stop listing 2 days before expiry (end of that IST day).
  const beforeExpiry = expiry ? Date.parse(`${expiry}T00:00:00+05:30`) - 2 * DAY_MS : Infinity;
  return new Date(Math.min(cap, beforeExpiry)).toISOString();
}

function checkPrice(price: number, unitCost: number, name: string): number {
  const p = round(price, 2);
  if (!Number.isFinite(p) || p <= 0) throw new GuardrailError("Enter a price", "invalid_item");
  if (p > unitCost + 0.005) throw new GuardrailError(`Price for ${name} must be at or below your cost (₹${round(unitCost, 2)}). The market is for clearing stock.`, "invalid_item");
  if (p < unitCost * MIN_PRICE_RATIO) throw new GuardrailError(`₹${p} is too low for ${name}. Minimum is ₹${Math.ceil(unitCost * MIN_PRICE_RATIO)}.`, "invalid_item");
  return p;
}

function checkQty(qty: number, max: number, name: string): number {
  const q = Math.round(Number(qty));
  if (!Number.isFinite(q) || q < 1) throw new GuardrailError("Quantity must be at least 1", "invalid_item");
  if (q > max) throw new GuardrailError(`You have about ${max} of ${name}`, "invalid_item");
  return q;
}

export async function publishListing(
  store: Store,
  snap: ShopSnapshot,
  req: { sku_id: string; qty: number; unit_price?: number },
  now: Date = new Date(),
): Promise<Listing> {
  if (!snap.shop.open_to_joint_orders) throw new GuardrailError("Turn on 'Work with neighbour shops' in Settings to use the market", "not_allowed");
  const row = snap.inventory.find((r) => r.sku.id === req.sku_id);
  if (!row || row.stats.stock < 1) throw new GuardrailError("This item isn't in your stock", "invalid_item");
  const mine = await store.listListings({ sellerIds: [snap.shop.id], status: "active" });
  if (mine.some((l) => l.sku_id === req.sku_id)) throw new GuardrailError(`${row.sku.name} is already listed. Edit that listing instead.`, "invalid_item");

  const suggestion = suggestListings(snap, [], []).find((s) => s.sku_id === req.sku_id);
  const free = Math.round(row.stats.stock) - (await promisedQty(store, snap.shop.id, row.sku.id, { held: true }));
  if (free < 1) throw new GuardrailError(`All your ${row.sku.name} is already promised to buyers`, "invalid_item");
  const qty = checkQty(req.qty, free, row.sku.name);
  const unit_price = checkPrice(req.unit_price ?? suggestion?.unit_price ?? row.unit_cost * 0.9, row.unit_cost, row.sku.name);
  const firstLive = row.risks.filter((r) => !r.expired).sort((a, b) => a.days_to_expiry - b.days_to_expiry)[0];
  const expiry = firstLive?.expiry_date ?? null;
  if (expiry && daysBetween(now, expiry) < MIN_DAYS_TO_EXPIRY) throw new GuardrailError(`${row.sku.name} expires too soon to pass on. Discount it at the counter instead.`, "invalid_item");

  const listing: Listing = {
    id: uid("lst"),
    seller_shop_id: snap.shop.id,
    sku_id: row.sku.id,
    name: row.sku.name,
    qty_available: qty,
    unit_price,
    seller_unit_cost: round(row.unit_cost, 2),
    mrp: row.sku.mrp,
    expiry_date: expiry,
    reason: suggestion?.reason ?? "manual",
    status: "active",
    created_at: now.toISOString(),
    expires_at: listingEnd(expiry, now),
  };
  await store.addListing(listing);
  return listing;
}

/** Seller edits quantity/price, or withdraws (which declines any open requests). */
export async function updateMyListing(
  store: Store,
  shopId: string,
  listingId: string,
  change: { action: "withdraw" } | { action: "edit"; qty?: number; unit_price?: number },
  now: Date = new Date(),
  /** Called for each open request a withdrawal declines (so the buyer can be told). */
  onDeclined?: (d: MarketDeal) => void,
): Promise<Listing> {
  const l = await store.getListing(listingId);
  if (!l || l.seller_shop_id !== shopId) throw new GuardrailError("Listing not found", "not_allowed");
  if (l.status !== "active") throw new GuardrailError("This listing is no longer active", "bad_transition");
  if (change.action === "withdraw") {
    if (!(await store.updateListing(l.id, { status: "withdrawn" }, { status: "active" }))) throw new GuardrailError("Listing changed, try again", "bad_transition");
    for (const d of await store.listDeals(shopId)) {
      if (d.listing_id === l.id && d.status === "requested" && (await store.updateDeal(d.id, { status: "declined", decided_at: now.toISOString() }, "requested"))) {
        // The listing is gone, so there is nothing to give the held units back to.
        await store.flipDealFlag(d.id, "reserved", true);
        await cancelPendingPayments(store, d.id, { kind: "shop", id: shopId }, now.toISOString());
        onDeclined?.({ ...d, status: "declined", decided_at: now.toISOString() });
      }
    }
    return { ...l, status: "withdrawn" };
  }
  const snap = await buildSnapshot(store, shopId, now);
  const stock = Math.round(snap?.inventory.find((r) => r.sku.id === l.sku_id)?.stats.stock ?? l.qty_available);
  const free = stock - (await promisedQty(store, shopId, l.sku_id, { held: true }));
  const patch: Partial<Listing> = {};
  if (change.qty !== undefined) patch.qty_available = checkQty(change.qty, Math.max(free, l.qty_available), l.name);
  if (change.unit_price !== undefined) patch.unit_price = checkPrice(change.unit_price, l.seller_unit_cost, l.name);
  if (!(await store.updateListing(l.id, patch, { status: "active", qty_available: l.qty_available }))) throw new GuardrailError("Listing changed, try again", "bad_transition");
  return { ...l, ...patch };
}

/** An order that won't go ahead owes nothing: its still-pending payments are cancelled (and logged). */
async function cancelPendingPayments(store: Store, dealId: string, actor: PaymentActor, at: string, note = "Order cancelled"): Promise<void> {
  for (const p of await store.listPayments({ dealId })) {
    if (p.status === "pending" && (await store.updatePayment(p.id, { status: "cancelled" }, "pending"))) {
      await logPaymentEvent(store, p.id, "pending", "cancelled", actor, at, { note });
    }
  }
}

/**
 * Takes `qty` off a listing for one buyer, so two buyers can't both get the last units.
 * Conditional on the quantity just read; if someone else changed it first, read again.
 */
async function reserveUnits(store: Store, listingId: string, qty: number, now: Date): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const l = await store.getListing(listingId);
    if (!l || !listingLive(l, now)) throw new GuardrailError("This listing is no longer available", "bad_transition");
    if (l.qty_available < qty) throw new GuardrailError(`Only ${l.qty_available} of ${l.name} left on this listing`, "bad_transition");
    const left = l.qty_available - qty;
    if (await store.updateListing(l.id, { qty_available: left, status: left === 0 ? "sold_out" : "active" }, { status: "active", qty_available: l.qty_available })) return;
  }
  throw new GuardrailError("Lots of people are buying this right now. Try again.", "bad_transition");
}

/**
 * Puts held units back on the listing. A listing that sold out only because of holds becomes
 * active again; a withdrawn or expired one stays as it is.
 */
async function releaseUnits(store: Store, listingId: string, qty: number): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const l = await store.getListing(listingId);
    if (!l) return;
    const status = l.status === "sold_out" ? "active" : l.status;
    if (await store.updateListing(l.id, { qty_available: l.qty_available + qty, status }, { status: l.status, qty_available: l.qty_available })) return;
  }
  throw new Error(`could not release ${qty} units on listing ${listingId}`);
}

/**
 * Gives a closed request's held units back, once. If the listing can't be updated, the deal stays
 * marked as holding them and the next sweep tries again.
 */
async function returnHold(store: Store, deal: MarketDeal): Promise<void> {
  if (!(await store.flipDealFlag(deal.id, "reserved", true))) return;
  try {
    await releaseUnits(store, deal.listing_id, deal.qty);
  } catch (e) {
    console.error("held units not returned yet", deal.id, e);
    await store.flipDealFlag(deal.id, "reserved", false).catch((u) => console.error("hold not re-marked", deal.id, u));
  }
}

const holdExpired = (d: MarketDeal, now: Date) => d.status === "requested" && !!d.reserved && now.getTime() - Date.parse(d.created_at) > HOLD_HOURS * 3_600_000;

/** Lapses a seller's requests older than HOLD_HOURS, and returns units still held by closed ones. */
export async function sweepHolds(store: Store, sellerShopId: string, now: Date = new Date()): Promise<void> {
  for (const d of await store.listDeals(sellerShopId)) {
    if (d.seller_shop_id !== sellerShopId || !d.reserved) continue;
    if (holdExpired(d, now)) {
      const at = now.toISOString();
      if (!(await store.updateDeal(d.id, { status: "cancelled", decided_at: at }, "requested"))) continue;
      await returnHold(store, d);
      await cancelPendingPayments(store, d.id, { kind: "shop", id: d.buyer_shop_id }, at, `Request expired after ${HOLD_HOURS} hours`);
    } else if (d.status === "declined" || d.status === "cancelled") {
      await returnHold(store, d);
    }
  }
}

/**
 * Units of a SKU still counted on the seller's shelf but already spoken for: sold on accepted
 * orders awaiting payment, and with `held`, also set aside by open requests.
 */
async function promisedQty(store: Store, sellerShopId: string, skuId: string, opts: { held: boolean; except?: string }): Promise<number> {
  return (await store.listDeals(sellerShopId))
    .filter((d) => d.seller_shop_id === sellerShopId && d.sku_id === skuId && d.id !== opts.except && !!d.reserved)
    .filter((d) => (d.status === "accepted" && !d.stock_moved) || (opts.held && d.status === "requested"))
    .reduce((n, d) => n + d.qty, 0);
}

/** Buyer asks for `qty` of a listing. Price comes from the listing; budget is checked now and again on accept. */
export async function requestDeal(store: Store, buyerShopId: string, listingId: string, qty: number, now: Date = new Date()): Promise<MarketDeal> {
  const before = await store.getListing(listingId);
  if (before) await sweepHolds(store, before.seller_shop_id, now);
  const [snap, l] = await Promise.all([buildSnapshot(store, buyerShopId, now), store.getListing(listingId)]);
  if (!snap) throw new GuardrailError("Shop not found", "not_allowed");
  if (!l || !listingLive(l, now)) throw new GuardrailError("This listing is no longer available", "bad_transition");
  if (l.seller_shop_id === buyerShopId) throw new GuardrailError("You can't buy your own listing", "not_allowed");
  const seller = await store.getShop(l.seller_shop_id);
  if (!seller || !isNeighbour(snap.shop, seller)) throw new GuardrailError("This shop is outside your market radius", "not_allowed");
  // Anyone can open a demo shop: it must not tie up a real shop's stock or see its UPI ID, and a
  // real shop must not be asked to pay one.
  if (snap.shop.is_demo !== seller.is_demo) {
    throw new GuardrailError(snap.shop.is_demo ? "Demo shops can't buy from real shops. Sign up your own shop to buy this." : "That's a demo shop's listing; there's no real seller behind it.", "not_allowed");
  }
  const q = checkQty(qty, l.qty_available, l.name);

  const deals = await store.listDeals(buyerShopId);
  const open = deals.filter((d) => d.buyer_shop_id === buyerShopId && d.status === "requested");
  if (open.some((d) => d.listing_id === l.id)) throw new GuardrailError("You've already asked for this. Wait for the seller or cancel it.", "bad_transition");

  const total = Math.round(q * l.unit_price);
  const committed = snap.pending.reduce((s, o) => s + o.total, 0) + open.reduce((s, d) => s + d.total, 0);
  assertWithinBudget(total + committed, snap.budget, committed ? "This purchase plus your drafts and open requests" : "This purchase");

  const deal: MarketDeal = {
    id: uid("deal"),
    listing_id: l.id,
    seller_shop_id: l.seller_shop_id,
    buyer_shop_id: buyerShopId,
    sku_id: l.sku_id,
    name: l.name,
    qty: q,
    unit_price: l.unit_price,
    total,
    expiry_date: l.expiry_date,
    status: "requested",
    order_id: null,
    created_at: now.toISOString(),
    decided_at: null,
    reserved: true,
    stock_moved: false,
  };
  // What the buyer owes the seller. Amount and payee come from our records, never the browser;
  // the seller's UPI ID is copied now, so changing it later can't redirect this order's money.
  const payment: MarketPayment = {
    id: uid("pay"),
    deal_id: deal.id,
    kind: "goods",
    booking_id: null,
    payer_shop_id: buyerShopId,
    payee_kind: "shop",
    payee_id: seller.id,
    payee_name: seller.name,
    payee_upi: seller.upi_id ?? null,
    amount: total,
    status: "pending",
    utr: null,
    disputed: false,
    created_at: deal.created_at,
    claimed_at: null,
    confirmed_at: null,
  };
  await reserveUnits(store, l.id, q, now);
  let dealSaved = false;
  try {
    await store.addDeal(deal);
    dealSaved = true;
    await store.addPayment(payment);
    await logPaymentEvent(store, payment.id, null, "pending", { kind: "shop", id: buyerShopId }, payment.created_at);
  } catch (e) {
    // No transactions: undo by hand so a failed Buy doesn't keep units held.
    if (dealSaved) {
      // If the deal can't be closed now it still holds the units, and lapses with the others.
      const closed = await store.updateDeal(deal.id, { status: "cancelled", decided_at: now.toISOString() }, "requested").catch((u) => (console.error("deal rollback failed", deal.id, u), false));
      if (closed) await returnHold(store, deal).catch((u) => console.error("reservation rollback failed", l.id, u));
    } else {
      await releaseUnits(store, l.id, q).catch((u) => console.error("reservation rollback failed", l.id, u));
    }
    throw e;
  }
  return deal;
}

/**
 * Seller accepts/declines, buyer cancels. Accepting moves the stock: the
 * listing goes down, the buyer gets an approved order (so it counts against
 * their weekly budget) and a batch with the same expiry, and the seller's
 * stock drops by a transfer_out event.
 */
export async function decideDeal(
  store: Store,
  shopId: string,
  dealId: string,
  action: "accept" | "decline" | "cancel",
  now: Date = new Date(),
  /** Called for other buyers' requests this decision declines (so they can be told). */
  onDeclined?: (d: MarketDeal) => void,
): Promise<MarketDeal> {
  const deal = await store.getDeal(dealId);
  if (!deal || (deal.seller_shop_id !== shopId && deal.buyer_shop_id !== shopId)) throw new GuardrailError("Deal not found", "not_allowed");
  const mustBe = action === "cancel" ? deal.buyer_shop_id : deal.seller_shop_id;
  // An accepted order nobody has paid for can be called off by either side.
  const releasing = action === "cancel" && deal.status === "accepted";
  if (!releasing && shopId !== mustBe) throw new GuardrailError(action === "cancel" ? "Only the buyer can cancel a request" : "Only the seller can accept or decline", "not_allowed");
  if (releasing) return withShopLock(deal.buyer_shop_id, () => withDealLock(deal.id, () => cancelAcceptedDeal(store, deal.id, shopId, now)));
  if (deal.status !== "requested") throw new GuardrailError(`This request was already ${deal.status}`, "bad_transition");
  if (holdExpired(deal, now)) {
    await sweepHolds(store, deal.seller_shop_id, now);
    throw new GuardrailError(`This request expired after ${HOLD_HOURS} hours`, "bad_transition");
  }
  const at = now.toISOString();

  if (action !== "accept") {
    const status = action === "decline" ? "declined" : "cancelled";
    if (!(await store.updateDeal(deal.id, { status, decided_at: at }, "requested"))) throw new GuardrailError("This request was already decided", "bad_transition");
    await returnHold(store, deal);
    await cancelPendingPayments(store, deal.id, { kind: "shop", id: shopId }, at);
    return { ...deal, status, decided_at: at };
  }
  // Accepting commits the buyer's money: serialise with the buyer's own approvals (lib/orders.ts).
  // The second lock stops two accepts for different buyers both counting the same units.
  return withShopLock(deal.buyer_shop_id, () => withShopLock(`stock:${deal.seller_shop_id}`, () => acceptDeal(store, deal, now, onDeclined)));
}

/**
 * Accepting holds the buyer's budget (an approved market order). For a deal that holds its
 * units since Buy, nothing else moves now: the stock changes hands when the seller confirms
 * the goods payment (moveDealStock). Requests from before holds existed (`reserved` false)
 * have no payment to wait for, so they take the units and move the stock here, as they used to.
 */
async function acceptDeal(store: Store, deal: MarketDeal, now: Date, onDeclined?: (d: MarketDeal) => void): Promise<MarketDeal> {
  const at = now.toISOString();
  const legacy = !deal.reserved;
  const [l, buyer, sellerSnap] = await Promise.all([store.getListing(deal.listing_id), buildSnapshot(store, deal.buyer_shop_id, now), buildSnapshot(store, deal.seller_shop_id, now)]);
  if (!l) throw new GuardrailError("This listing is no longer active", "bad_transition");
  if (legacy && l.status !== "active") throw new GuardrailError("This listing is no longer active", "bad_transition");
  if (legacy && l.qty_available < deal.qty) throw new GuardrailError(`Only ${l.qty_available} left on this listing`, "bad_transition");
  if (!buyer || !sellerSnap) throw new GuardrailError("Shop not found", "not_allowed");
  // The listing may be older than what's really on the shelf (counter sales since). Don't hand over stock that isn't there.
  const shelf = Math.floor((sellerSnap.inventory.find((r) => r.sku.id === deal.sku_id)?.stats.stock ?? 0) + 0.5);
  const have = Math.max(0, shelf - (await promisedQty(store, deal.seller_shop_id, deal.sku_id, { held: false, except: deal.id })));
  if (have < deal.qty) {
    throw new GuardrailError(`You have about ${have} ${deal.name} left, fewer than the ${deal.qty} asked. Edit the listing or decline.`, "bad_transition");
  }
  if (deal.total > buyer.budget.available) {
    throw new GuardrailError(`${buyer.shop.name} has only ₹${buyer.budget.available.toLocaleString("en-IN")} left in this week's budget`, "over_budget");
  }

  if (!(await store.updateDeal(deal.id, { status: "accepted", decided_at: at }, "requested"))) throw new GuardrailError("This request was already decided", "bad_transition");
  const left = l.qty_available - deal.qty;
  if (legacy) {
    const claimed = await store.updateListing(l.id, { qty_available: left, status: left === 0 ? "sold_out" : "active" }, { status: "active", qty_available: l.qty_available });
    if (!claimed) {
      await store.updateDeal(deal.id, { status: "requested", decided_at: null }, "accepted");
      throw new GuardrailError("The listing changed while accepting. Try again.", "bad_transition");
    }
  }

  const order: Order = {
    id: uid("ord"),
    shop_id: deal.buyer_shop_id,
    distributor_id: null,
    distributor_name: `Neighbour: ${sellerSnap.shop.name}`,
    status: "approved",
    total: deal.total,
    items: [{ sku_id: deal.sku_id, name: deal.name, qty: deal.qty, unit_cost: deal.unit_price, reason: "Neighbour market" }],
    created_by: "owner",
    note: `${MARKET_ORDER_NOTE}${deal.id}`,
    joint_group_id: null,
    created_at: deal.created_at,
    decided_at: at,
  };
  let orderSaved = false;
  // Undo in reverse if any later step fails, so a half-done accept doesn't leave stock "moved"
  // with no order (the stores have no transactions). A buyer batch already written can't be
  // removed, so the stock writes come last.
  const undo = async () => {
    if (orderSaved) await store.updateOrder(order.id, { status: "cancelled" }, "approved");
    if (legacy) await store.updateListing(l.id, { qty_available: l.qty_available, status: "active" }, { qty_available: left });
    await store.updateDeal(deal.id, { status: "requested", decided_at: null }, "accepted");
  };
  try {
    await store.addOrder(order);
    orderSaved = true;
    // Same re-check as order approval: another commitment may have landed on another server.
    const [credit, orders] = await Promise.all([store.listCredit(deal.buyer_shop_id), store.listOrders(deal.buyer_shop_id)]);
    const after = budgetView(buyer.shop, credit, orders, now);
    if (after.committed_7d > after.usable) {
      await undo();
      throw new GuardrailError(`${buyer.shop.name} just approved other orders, and this one no longer fits this week's budget.`, "over_budget");
    }
    await store.updateDeal(deal.id, { order_id: order.id, ...(legacy ? { stock_moved: true } : {}) }, "accepted");
    if (legacy) await writeStockMove(store, deal, at);
  } catch (e) {
    if (!(e instanceof GuardrailError)) {
      console.error("deal accept failed, rolling back", deal.id, e);
      await undo().catch((u) => console.error("deal rollback failed", deal.id, u));
    }
    throw e;
  }

  // Old-style requests (no hold) that no longer fit what's left are declined, and their buyers told.
  // Held requests always fit: their units were set aside at Buy.
  if (legacy) {
    for (const d of await store.listDeals(deal.seller_shop_id)) {
      if (d.listing_id === l.id && d.status === "requested" && !d.reserved && d.qty > left && (await store.updateDeal(d.id, { status: "declined", decided_at: at }, "requested"))) {
        onDeclined?.({ ...d, status: "declined", decided_at: at });
      }
    }
  }
  return { ...deal, status: "accepted", decided_at: at, order_id: order.id };
}

/**
 * The buyer calls off an accepted order before paying. Runs under the buyer's shop lock, the
 * same lock "I've paid" takes, so a claim and a cancel can't both get through. Not possible once
 * any payment is claimed or confirmed (that's a dispute: Report a problem) or while a vehicle is
 * booked (cancel it first, so the porter isn't left with a job and no order).
 */
async function cancelAcceptedDeal(store: Store, dealId: string, byShopId: string, now: Date): Promise<MarketDeal> {
  const deal = await store.getDeal(dealId);
  if (!deal || deal.status !== "accepted") throw new GuardrailError("This order can't be cancelled now", "bad_transition");
  if (deal.transport?.status === "booked") throw new GuardrailError("A vehicle is booked for this order. Cancel the vehicle first.", "bad_transition");
  const payments = await store.listPayments({ dealId });
  // No payment row means the order predates in-app payments and its stock already moved.
  if (!payments.length) throw new GuardrailError("This order can't be cancelled now", "bad_transition");
  // The seller can't drop an order the buyer ever said they paid: the money may really have left.
  if (byShopId !== deal.buyer_shop_id) {
    const logs = await Promise.all(payments.map((p) => store.listPaymentEvents(p.id)));
    if (logs.flat().some((e) => e.to_status === "claimed")) throw new GuardrailError("The buyer said they paid, so you can't cancel this. Sort it out with them, or use Report a problem.", "bad_transition");
  }
  if (deal.stock_moved || payments.some((p) => p.status === "claimed" || p.status === "confirmed")) {
    throw new GuardrailError("You've already marked this as paid, so it can't be cancelled here. Use Report a problem if something is wrong.", "bad_transition");
  }
  const at = now.toISOString();
  if (!(await store.updateDeal(deal.id, { status: "cancelled", decided_at: at }, "accepted"))) throw new GuardrailError("This order just changed. Reload and try again.", "bad_transition");
  if (deal.order_id) await store.updateOrder(deal.order_id, { status: "cancelled" }, "approved");
  await returnHold(store, deal);
  await cancelPendingPayments(store, deal.id, { kind: "shop", id: byShopId }, at);
  return { ...deal, status: "cancelled", decided_at: at };
}

/**
 * Hands the deal's units to the buyer, once: called when the seller confirms the goods payment
 * (only one confirmation can win, see lib/payments.ts). Returns false if there was nothing to move.
 */
export async function moveDealStock(store: Store, dealId: string, now: Date = new Date()): Promise<boolean> {
  const deal = await store.getDeal(dealId);
  if (!deal || deal.status !== "accepted" || deal.stock_moved) return false;
  if (!(await store.flipDealFlag(deal.id, "stock_moved", false))) return false;
  try {
    await writeStockMove(store, deal, now.toISOString());
  } catch (e) {
    // Leave it visibly not moved (and logged) rather than marked done with no stock written.
    console.error("deal stock move failed", deal.id, e);
    await store.flipDealFlag(deal.id, "stock_moved", true).catch(() => {});
    throw e;
  }
  return true;
}

/** The buyer's new batch (same price and expiry) and the seller's transfer out. Not a sale or a write-off. */
async function writeStockMove(store: Store, deal: MarketDeal, at: string): Promise<void> {
  const batch: Batch = {
    id: `bat_${deal.id}`,
    shop_id: deal.buyer_shop_id,
    sku_id: deal.sku_id,
    qty_in: deal.qty,
    unit_cost: deal.unit_price,
    expiry_date: deal.expiry_date,
    purchased_at: at,
    bill_id: null,
    distributor_id: null,
  };
  // Ids come from the deal, so a retry after a half-done move writes only what's missing.
  const out: StockEvent = { id: `ev_${deal.id}`, shop_id: deal.seller_shop_id, sku_id: deal.sku_id, type: "transfer_out", qty: deal.qty, source: "web", ts: at };
  if (!(await store.listEvents(deal.seller_shop_id)).some((e) => e.id === out.id)) await store.addEvents([out]);
  if (!(await store.listBatches(deal.buyer_shop_id)).some((b) => b.id === batch.id)) await store.addBatches([batch]);
}

// ---------------------------------------------------------------------------
// Demo
// ---------------------------------------------------------------------------

/** Publishes each demo shop's top suggestions (that have likely buyers), so the market isn't empty. */
export async function seedDemoListings(store: Store, now: Date = new Date(), perShop = 2): Promise<number> {
  const shops = (await store.listShops()).filter((s) => s.is_demo);
  let n = 0;
  for (const shop of shops) {
    if ((await store.listListings({ sellerIds: [shop.id], status: "active" })).length) continue;
    const snaps = await nearbySnapshots(store, shop, now);
    const me = snaps.find((s) => s.shop.id === shop.id);
    if (!me) continue;
    const picks = suggestListings(me, snaps).filter((s) => s.likely_buyers.length > 0).slice(0, perShop);
    for (const p of picks) {
      try {
        await publishListing(store, me, { sku_id: p.sku_id, qty: p.qty, unit_price: p.unit_price }, now);
        n++;
      } catch {
        // A suggestion that fails validation is simply skipped.
      }
    }
  }
  return n;
}

