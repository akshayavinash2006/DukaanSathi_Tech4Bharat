import type { Store } from "./db/store";
import {
  GuardrailError,
  approveOrder,
  assertTransition,
  assertWithinBudget,
  budgetView,
  initialStatus,
  orderTotal,
  priceItems,
} from "./guardrails";
import { catalogSku, withCatalogItems } from "./catalog";
import { isMissingSchema } from "./db";
import { PublicError } from "./errors";
import { buildSnapshot, defaultDistributor, type ShopSnapshot } from "./snapshot";
import { isMarketOrder, type Actor, type Batch, type Order, type OrderItem, type Sku } from "./types";
import { withShopLock } from "./shop-lock";
import { addDays, groupBy, istDate, round, uid } from "./util";

/** Sum quantities per item, keeping the newest price and the first reason. */
function mergeItems(a: OrderItem[], b: OrderItem[]): OrderItem[] {
  const m = new Map<string, OrderItem>();
  for (const it of [...a, ...b]) {
    const prev = m.get(it.sku_id);
    m.set(it.sku_id, prev ? { ...prev, qty: prev.qty + it.qty, unit_cost: it.unit_cost } : { ...it });
  }
  return [...m.values()];
}

// The only code paths that create or change orders. Every caller (web, agent,
// WhatsApp, cron) goes through here so the guardrails can't be skipped.

export interface DraftRequest {
  items?: { sku_id: string; qty: number; reason?: string }[]; // omit to use the planner's lines
  note?: string;
  /** Owner-typed unit prices, from the app only, for items with no known price. Never overrides one. */
  prices?: { sku_id: string; unit_cost: number }[];
  /** The supplier the owner picked for a line, from the app only. Must be one of the shop's suppliers. */
  suppliers?: { sku_id: string; distributor_id: string }[];
}

function distributorKey(snap: ShopSnapshot, skus: Map<string, Sku>, skuId: string, chosen: Map<string, string>): string {
  const picked = chosen.get(skuId);
  if (picked) return picked;
  const row = snap.inventory.find((r) => r.sku.id === skuId);
  if (row) return row.distributor?.id ?? "wholesale";
  const sku = skus.get(skuId);
  return (sku && defaultDistributor(snap.distributors, sku.category)?.id) || "wholesale";
}

/**
 * Creates one pending_approval order per distributor. Never places anything.
 * If a draft for that supplier is already waiting, the new lines are added to it
 * instead of starting a second draft for the same visit.
 */
export function createDraftOrders(store: Store, snap: ShopSnapshot, actor: Actor, req: DraftRequest = {}): Promise<Order[]> {
  return withShopLock(snap.shop.id, async () => {
    const planned = req.items?.length ? req.items : snap.plan.lines.map((l) => ({ sku_id: l.sku_id, qty: l.qty, reason: l.reason }));
    if (!planned.length) return [];
    // Owner-picked suppliers: only from the owner, and only the shop's own suppliers.
    const chosen = new Map<string, string>();
    for (const c of req.suppliers ?? []) {
      if (actor !== "owner") throw new GuardrailError("Only the owner can choose a supplier", "not_allowed");
      if (!snap.distributors.some((d) => d.id === c.distributor_id)) throw new GuardrailError("That supplier isn't one of yours. Pick another.", "not_allowed");
      chosen.set(c.sku_id, c.distributor_id);
    }

    // Items picked from the catalog may be new to this shop.
    const skus = withCatalogItems(snap.skuMap, planned.map((p) => p.sku_id));
    const priced = priceItems(planned, skus, snap.lastCost, new Map((req.prices ?? []).map((p) => [p.sku_id, p.unit_cost])));
    const total = orderTotal(priced);
    // Re-read drafts inside the lock: the snapshot may predate a draft made a moment ago.
    const pendingNow = (await store.listOrders(snap.shop.id)).filter((o) => o.status === "pending_approval");
    // Drafts that already exist count against the budget too, so a draft is only
    // ever something the owner could actually afford to approve.
    const pendingValue = pendingNow.reduce((s, o) => s + o.total, 0);
    assertWithinBudget(total + pendingValue, snap.budget, pendingValue ? "This order plus your other drafts" : "This order");

    const byDist = groupBy(priced, (it) => distributorKey(snap, skus, it.sku_id, chosen));
    const now = new Date().toISOString();
    const orders: Order[] = [];
    for (const [distId, items] of byDist) {
      const dist = snap.distributors.find((d) => d.id === distId) ?? null;
      const existing = pendingNow.find((o) => !isMarketOrder(o) && !o.joint_group_id && (o.distributor_id ?? "wholesale") === (dist?.id ?? "wholesale"));
      if (existing) {
        const mergedItems = mergeItems(existing.items, items);
        const merged = { ...existing, items: mergedItems, total: orderTotal(mergedItems) };
        if (await store.updateOrder(existing.id, { items: merged.items, total: merged.total }, "pending_approval")) {
          orders.push(merged);
          continue;
        }
      }
      const order: Order = {
        id: uid("ord"),
        shop_id: snap.shop.id,
        distributor_id: dist?.id ?? null,
        distributor_name: dist?.name ?? "Wholesale market",
        status: initialStatus(actor),
        total: orderTotal(items),
        items,
        created_by: actor,
        note: req.note ?? null,
        joint_group_id: null,
        created_at: now,
        decided_at: null,
      };
      await store.addOrder(order);
      orders.push(order);
    }
    return orders;
  });
}

export function decideOrder(store: Store, shopId: string, orderId: string, decision: "approve" | "reject" | "cancel", actor: Actor): Promise<Order> {
  return withShopLock(shopId, () => decideOrderLocked(store, shopId, orderId, decision, actor));
}

async function decideOrderLocked(store: Store, shopId: string, orderId: string, decision: "approve" | "reject" | "cancel", actor: Actor): Promise<Order> {
  const order = await store.getOrder(orderId);
  if (!order || order.shop_id !== shopId) throw new GuardrailError("Order not found", "not_allowed");
  const now = new Date();
  let next: Order;
  if (decision === "approve") {
    const snap = await buildSnapshot(store, shopId, now);
    if (!snap) throw new GuardrailError("Shop not found", "not_allowed");
    next = approveOrder(order, actor, snap.budget, now);
  } else {
    const to = decision === "reject" ? "rejected" : "cancelled";
    assertTransition(order, to, actor);
    next = { ...order, status: to, decided_at: now.toISOString() };
  }
  const ok = await store.updateOrder(order.id, { status: next.status, total: next.total, decided_at: next.decided_at }, "pending_approval");
  if (!ok) throw new GuardrailError("This order was already decided", "bad_transition");
  if (decision === "approve") {
    // Re-check with what's saved now: another approval (e.g. on another server) may have landed
    // between our check and our write. If together they break the budget, undo ours.
    const [shop, credit, orders] = await Promise.all([store.getShop(shopId), store.listCredit(shopId), store.listOrders(shopId)]);
    const after = shop ? budgetView(shop, credit, orders, now) : null;
    if (after && after.committed_7d > after.usable) {
      await store.updateOrder(order.id, { status: "pending_approval", decided_at: null, total: order.total }, "approved");
      throw new GuardrailError(`Another order was approved at the same time, and together they're over this week's budget. This one is still a draft.`, "over_budget");
    }
  }
  return next;
}

/** Owner edits quantities on a draft. Prices are re-derived; budget re-checked. */
export function editDraft(store: Store, shopId: string, orderId: string, items: { sku_id: string; qty: number }[], prices: { sku_id: string; unit_cost: number }[] = []): Promise<Order> {
  return withShopLock(shopId, () => editDraftLocked(store, shopId, orderId, items, prices));
}

async function editDraftLocked(store: Store, shopId: string, orderId: string, items: { sku_id: string; qty: number }[], prices: { sku_id: string; unit_cost: number }[]): Promise<Order> {
  const order = await store.getOrder(orderId);
  if (!order || order.shop_id !== shopId) throw new GuardrailError("Order not found", "not_allowed");
  if (order.status !== "pending_approval") throw new GuardrailError("Only drafts can be edited", "bad_transition");
  const snap = await buildSnapshot(store, shopId);
  if (!snap) throw new GuardrailError("Shop not found", "not_allowed");
  const reasons = new Map(order.items.map((i) => [i.sku_id, i.reason]));
  const kept = items.filter((i) => i.qty > 0);
  if (!kept.length) return decideOrderLocked(store, shopId, orderId, "cancel", "owner");
  // A price the owner typed earlier for a no-price item stays with the draft; a new one can be given.
  const ownerPrices = new Map(order.items.map((i) => [i.sku_id, i.unit_cost]));
  for (const p of prices) if (!ownerPrices.has(p.sku_id)) ownerPrices.set(p.sku_id, p.unit_cost);
  const skus = withCatalogItems(snap.skuMap, kept.map((i) => i.sku_id));
  const priced = priceItems(kept.map((i) => ({ ...i, reason: reasons.get(i.sku_id) ?? "added by owner" })), skus, snap.lastCost, ownerPrices);
  const total = orderTotal(priced);
  const otherPending = snap.pending.filter((o) => o.id !== orderId).reduce((s, o) => s + o.total, 0);
  assertWithinBudget(total + otherPending, snap.budget, otherPending ? "This draft plus your other drafts" : "This draft");
  const ok = await store.updateOrder(orderId, { items: priced, total }, "pending_approval");
  if (!ok) throw new GuardrailError("This order was already decided", "bad_transition");
  return { ...order, items: priced, total };
}

/** How long after approval an order keeps asking "did this arrive?". */
export const RECEIVE_WINDOW_DAYS = 21;

/**
 * Approved orders the owner hasn't marked as arrived yet, oldest first. Market orders are left
 * out: their stock moves on its own when the goods payment is confirmed (lib/payments.ts).
 */
export function awaitingReceipt(orders: Order[], now = new Date()): Order[] {
  const since = now.getTime() - RECEIVE_WINDOW_DAYS * 86_400_000;
  return orders
    .filter((o) => o.status === "approved" && !o.received_at && !isMarketOrder(o) && Date.parse(o.decided_at ?? o.created_at) >= since)
    .sort((a, b) => (a.decided_at ?? a.created_at).localeCompare(b.decided_at ?? b.created_at));
}

/**
 * The owner says an approved order arrived. `items` is what actually came (defaults to the order
 * as placed); each becomes a stock batch at the order's price, with expiry estimated from the
 * item's shelf life, the same way a scanned bill without dates is handled. `items: []` or
 * `skip` marks the order answered without adding anything ("already added" / "didn't come").
 */
export function receiveOrder(
  store: Store,
  shopId: string,
  orderId: string,
  opts: { items?: { sku_id: string; qty: number }[]; skip?: boolean } = {},
  now = new Date(),
): Promise<{ order: Order; added: number; units: number }> {
  return withShopLock(shopId, async () => {
    const order = await store.getOrder(orderId);
    if (!order || order.shop_id !== shopId) throw new GuardrailError("Order not found", "not_allowed");
    if (order.status !== "approved") throw new GuardrailError("Only approved orders can be received", "bad_transition");
    if (isMarketOrder(order)) throw new GuardrailError("Neighbour market stock is added when you confirm the payment", "bad_transition");
    if (order.received_at) throw new GuardrailError("This order was already marked as received", "bad_transition");

    const ordered = new Map(order.items.map((i) => [i.sku_id, i]));
    const got = opts.skip ? [] : (opts.items ?? order.items.map((i) => ({ sku_id: i.sku_id, qty: i.qty })));
    const custom = new Map((await store.listCustomSkus(shopId)).map((s) => [s.id, s]));
    const purchasedAt = now.toISOString();
    const batches: Batch[] = [];
    for (const g of got) {
      const line = ordered.get(g.sku_id);
      const qty = Math.round(g.qty);
      if (!line || !Number.isFinite(qty) || qty <= 0) continue;
      const sku = custom.get(g.sku_id) ?? catalogSku(g.sku_id);
      batches.push({
        id: uid("bat"),
        shop_id: shopId,
        sku_id: g.sku_id,
        qty_in: qty,
        unit_cost: round(line.unit_cost > 0 ? line.unit_cost : (sku?.cost ?? 0)),
        expiry_date: sku ? istDate(addDays(now, sku.shelf_life_days)) : null,
        purchased_at: purchasedAt,
        bill_id: null,
        distributor_id: order.distributor_id,
      });
    }
    const receipt = batches.length ? "added" : "skipped";
    // Mark first, so a failed write can never add the same goods twice.
    let ok: boolean;
    try {
      ok = await store.updateOrder(order.id, { received_at: purchasedAt, receipt }, "approved");
    } catch (e) {
      if (isMissingSchema(e)) throw new PublicError("Receiving orders needs the database update in supabase/migrations/0012_order_receipts.sql");
      throw e;
    }
    if (!ok) throw new GuardrailError("This order changed. Refresh and try again.", "bad_transition");
    if (batches.length) await store.addBatches(batches);
    return { order: { ...order, received_at: purchasedAt, receipt }, added: batches.length, units: batches.reduce((n, b) => n + b.qty_in, 0) };
  });
}
