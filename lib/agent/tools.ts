import "server-only";
import { findJointOpportunities, findTransferOffers, nearbySnapshots } from "../cluster";
import type { Store } from "../db/store";
import { forecastDemand } from "../forecast";
import { GuardrailError } from "../guardrails";
import { recordCredit, recordStockEvents } from "../ingest";
import { customerKey, findCustomers, khataBalances, resolveCustomer, type KhataCustomer } from "../khata";
import { loadMarket } from "../marketplace";
import { createDraftOrders } from "../orders";
import { buildSnapshot, type ShopSnapshot } from "../snapshot";
import type { AgentRun } from "../types";
import { inr, istDate, round } from "../util";
import { parseCommand, runCommand } from "../wa-commands";
import { itemCode, shortCode, type WaRow } from "../wa-reply";

// Tools the agent can call. Deliberately absent: approving, placing or
// paying for orders, and changing the budget. Those belong to the owner.

export interface ToolContext {
  store: Store;
  shopId: string;
  now: Date;
  channel: AgentRun["channel"];
  createdOrderIds: string[];
  snap?: ShopSnapshot;
  /** Buttons for the owner from the latest tool that offered any (WhatsApp shows them under the reply). */
  actions?: WaRow[];
  /** Sender isn't the shop's linked owner: tools that save anything refuse. */
  readOnly?: boolean;
}

const WRITE_TOOLS = new Set(["create_draft_order", "record_stock_update", "record_credit"]);

async function snapshot(ctx: ToolContext): Promise<ShopSnapshot> {
  if (!ctx.snap) {
    const s = await buildSnapshot(ctx.store, ctx.shopId, ctx.now);
    if (!s) throw new Error("Shop not found");
    ctx.snap = s;
  }
  return ctx.snap;
}
const invalidate = (ctx: ToolContext) => {
  ctx.snap = undefined;
};

const cover = (d: number) => (Number.isFinite(d) ? round(d, 1) : null);

type Handler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

export const TOOL_DECLARATIONS = [
  {
    name: "get_shop_overview",
    description: "Today's picture: weekly budget and what's left after khata reserve and approved orders, money at risk of expiry, items out/low, pending draft orders, upcoming festivals.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "get_inventory",
    description: "Estimated stock per item, sell rate and days of cover. Stock is inferred from bills and owner updates, so it is an estimate.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Item name or local name to look up (optional)" },
        status: { type: "string", enum: ["out", "low", "at_risk", "slow", "ok"] },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "get_expiry_risks",
    description: "Batches likely to expire before they sell, with value at risk and a suggested action (return, discount, bundle, transfer to a neighbour shop).",
    parametersJsonSchema: { type: "object", properties: { within_days: { type: "number" } } },
  },
  {
    name: "forecast_demand",
    description: "Festival-aware demand forecast for named items (or the top sellers if none are given).",
    parametersJsonSchema: {
      type: "object",
      properties: { items: { type: "array", items: { type: "string" } }, horizon_days: { type: "number" } },
    },
  },
  {
    name: "get_reorder_plan",
    description: "The suggested reorder list that fits the remaining weekly budget, grouped by distributor, plus what was deferred for budget and what was held back because of expiry risk.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "create_draft_order",
    description: "Save a DRAFT order for the owner to approve. Without items it drafts the current reorder plan. It cannot place or approve orders, and it is refused if over budget.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: { type: "object", properties: { item: { type: "string" }, qty: { type: "number" } }, required: ["item", "qty"] },
        },
        note: { type: "string" },
      },
    },
  },
  {
    name: "record_stock_update",
    description: "Record what the owner reports: an item ran out (stockout), how many are left (level), units sold (sale), or units thrown away/expired (writeoff).",
    parametersJsonSchema: {
      type: "object",
      properties: {
        updates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              item: { type: "string" },
              type: { type: "string", enum: ["stockout", "level", "sale", "writeoff"] },
              qty: { type: "number" },
            },
            required: ["item", "type"],
          },
        },
      },
      required: ["updates"],
    },
  },
  {
    name: "get_khata",
    description:
      "Read the khata (customer credit book). With a customer name: that customer's balance and recent entries (name match ignores case; partial names list the candidates). Without: total outstanding and the customers who owe the most.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        customer: { type: "string", description: "Customer name as the owner said it. Omit for the whole khata." },
        include_settled: { type: "boolean", description: "Also list customers who owe nothing. Default false." },
      },
    },
  },
  {
    name: "record_credit",
    description:
      "Record khata entries: credit given to a customer or money they repaid. A partial name (\"Ramesh\") is saved under the one existing customer it fits (\"Ramesh (Flat 302)\"); if it fits several, or a repayment names nobody in the khata, nothing is saved for it and you must ask the owner.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              customer: { type: "string" },
              amount: { type: "number" },
              kind: { type: "string", enum: ["given", "repaid"] },
              new_customer: { type: "boolean", description: "Only after the owner confirmed this is a new customer not yet in the khata: save under this exact name, with no matching." },
            },
            required: ["customer", "amount", "kind"],
          },
        },
      },
      required: ["entries"],
    },
  },
  {
    name: "find_joint_orders",
    description: "Check whether neighbouring shops in the same area need the same items, so a combined order would earn a bulk discount. Also finds neighbours who could take near-expiry stock.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "find_market_deals",
    description:
      "Neighbour market (shops within the owner's radius): discounted spare stock other shops have listed that this shop can sell before expiry, with suggested qty and saving; plus requests from other shops waiting for the owner. Read-only: only the owner can request, accept or decline, in the Market screen.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "suggest_market_listings",
    description:
      "Dead, slow or near-expiry stock this shop could list on the neighbour market, with a suggested discount price and which nearby shops sell it faster. Read-only: the owner publishes listings in the Market screen.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "get_directions",
    description: "Road distance, travel time and a Google Maps link to the other shop in a market deal or listing. Pass the 4-character code from find_market_deals.",
    parametersJsonSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
  {
    name: "quote_transport",
    description:
      "Goods vehicle for a market deal or listing: load weight, distance, price for each vehicle and the best fit. For an accepted deal the owner gets buttons to book; you cannot book. Pass the deal or listing code.",
    parametersJsonSchema: { type: "object", properties: { code: { type: "string" }, qty: { type: "number", description: "Units, for a listing estimate" } }, required: ["code"] },
  },
  {
    name: "get_transport_status",
    description: "Status of the vehicle booked for a market deal: stage, driver, vehicle number, times and final fare. Pass the deal code.",
    parametersJsonSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
  {
    name: "match_item",
    description: "Find which catalog item a local or abbreviated name refers to.",
    parametersJsonSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
];

const handlers: Record<string, Handler> = {
  async get_shop_overview(_a, ctx) {
    const s = await snapshot(ctx);
    return {
      shop: s.shop.name,
      today: s.now.toISOString().slice(0, 10),
      budget: {
        weekly_budget: s.budget.weekly_budget,
        held_back_for_khata: s.budget.credit_reserve,
        already_approved_this_week: s.budget.committed_7d,
        left_to_spend_this_week: s.budget.available,
        customer_credit_outstanding: s.budget.credit_outstanding,
      },
      metrics: s.metrics,
      pending_drafts: s.pending.map((o) => ({ id: o.id, distributor: o.distributor_name, total: o.total, items: o.items.length })),
      reorder_plan_total: s.plan.total,
      reorder_lines: s.plan.lines.length,
      expiring_soon: s.expiring.slice(0, 5).map((e) => ({ item: e.sku.name, units: e.risk.units_at_risk, days: e.risk.days_to_expiry, value: e.risk.value_at_risk, action: e.action.label })),
      festivals: s.festivals.slice(0, 3).map((f) => ({ name: f.name, in_days: f.days_away, approx_date: f.approx ?? false })),
    };
  },

  async get_inventory(a, ctx) {
    const s = await snapshot(ctx);
    let rows = s.inventory;
    if (typeof a.query === "string" && a.query.trim()) {
      const m = s.matcher.match(a.query);
      const ids = new Set(m.candidates.filter((c) => c.score >= 0.25).map((c) => c.sku_id));
      rows = rows.filter((r) => ids.has(r.sku.id));
    }
    if (typeof a.status === "string") rows = rows.filter((r) => r.status === a.status);
    const limit = Math.min(40, Number(a.limit) || 20);
    return rows.slice(0, limit).map((r) => ({
      item: r.sku.name,
      est_stock: Math.round(r.stats.stock),
      per_day: round(r.stats.velocity, 2),
      days_cover: cover(r.stats.days_cover),
      status: r.status,
      estimate_confidence: r.stats.confidence,
      supplier: r.distributor?.name ?? null,
    }));
  },

  async get_expiry_risks(a, ctx) {
    const s = await snapshot(ctx);
    const within = Number(a.within_days) || 30;
    const neighbours = await nearbySnapshots(ctx.store, s.shop, ctx.now);
    return {
      alerts: s.expiring
        .filter((e) => e.risk.days_to_expiry <= within)
        .map((e) => ({ item: e.sku.name, expiry: e.risk.expiry_date, days_left: e.risk.days_to_expiry, units_at_risk: e.risk.units_at_risk, value_at_risk: e.risk.value_at_risk, suggested: e.action.label, detail: e.action.detail })),
      neighbour_transfer_offers: findTransferOffers(s, neighbours),
      total_value_at_risk: s.metrics.value_at_risk,
    };
  },

  async forecast_demand(a, ctx) {
    const s = await snapshot(ctx);
    const horizon = Math.min(30, Math.max(1, Number(a.horizon_days) || 7));
    let rows = s.inventory;
    if (Array.isArray(a.items) && a.items.length) {
      const ids = new Set(a.items.map((n) => s.matcher.match(String(n)).best?.sku_id).filter(Boolean));
      rows = rows.filter((r) => ids.has(r.sku.id));
    } else {
      rows = [...rows].sort((x, y) => y.stats.velocity * y.unit_cost - x.stats.velocity * x.unit_cost).slice(0, 12);
    }
    return rows.map((r) => {
      const f = forecastDemand(r.stats.velocity, r.sku.category, ctx.now, horizon);
      return { item: r.sku.name, horizon_days: horizon, forecast_units: Math.round(f.units), normal_units: Math.round(f.baseline), festival: f.festival, est_stock: Math.round(r.stats.stock) };
    });
  },

  async get_reorder_plan(_a, ctx) {
    const s = await snapshot(ctx);
    return {
      available_budget: s.plan.available_budget,
      total: s.plan.total,
      lines: s.plan.lines.slice(0, 30).map((l) => ({ item: l.name, qty: l.qty, cost: l.line_total, supplier: l.distributor_name, urgency: l.urgency, why: l.reason })),
      more_lines: Math.max(0, s.plan.lines.length - 30),
      deferred_for_budget: s.plan.deferred.slice(0, 10).map((l) => ({ item: l.name, qty: l.qty, cost: l.line_total })),
      held_back_expiry_risk: s.plan.held_back,
    };
  },

  async create_draft_order(a, ctx) {
    const s = await snapshot(ctx);
    let items: { sku_id: string; qty: number; reason?: string }[] | undefined;
    const unmatched: string[] = [];
    // Only sure matches go into a draft. "Chai patti" could be two teas: ask instead of guessing.
    const unsure: { said: string; did_you_mean: string[] }[] = [];
    if (Array.isArray(a.items) && a.items.length) {
      items = [];
      for (const raw of a.items as { item?: string; qty?: number }[]) {
        const m = s.matcher.match(String(raw.item ?? ""));
        if (m.best && m.confidence === "high") items.push({ sku_id: m.best.sku_id, qty: Number(raw.qty), reason: "requested by owner" });
        else if (m.best && m.confidence === "medium") unsure.push({ said: String(raw.item), did_you_mean: m.candidates.slice(0, 3).map((c) => c.name) });
        else unmatched.push(String(raw.item));
      }
      if (!items.length) return { error: "Not sure which items these are. Ask the owner to pick one.", need_clarification: unsure, unmatched };
    }
    try {
      const orders = await createDraftOrders(ctx.store, s, ctx.channel === "cron" ? "cron" : "agent", { items, note: typeof a.note === "string" ? a.note : undefined });
      invalidate(ctx);
      ctx.createdOrderIds.push(...orders.map((o) => o.id));
      if (!orders.length) return { message: "Nothing needs reordering right now." };
      return {
        status: "DRAFT, waiting for owner approval (not sent to any distributor)",
        // A waiting draft for the same supplier is added to, not duplicated: say so, with the draft's full contents.
        orders: orders.map((o) => ({
          id: o.id,
          supplier: o.distributor_name,
          added_to_existing_draft: s.pending.some((p) => p.id === o.id),
          total: o.total,
          items: o.items.map((i) => `${i.name} × ${i.qty}`),
        })),
        grand_total: orders.reduce((x, o) => x + o.total, 0),
        unmatched,
        // Left out of the draft: ask the owner which one they meant, then draft again.
        need_clarification: unsure,
      };
    } catch (e) {
      if (e instanceof GuardrailError) return { refused: e.message, code: e.code };
      throw e;
    }
  },

  async record_stock_update(a, ctx) {
    const ups = Array.isArray(a.updates) ? (a.updates as { item: string; type: string; qty?: number }[]) : [];
    const valid = ups.filter((u) => ["stockout", "level", "sale", "writeoff"].includes(u.type));
    const res = await recordStockEvents(
      ctx.store,
      ctx.shopId,
      valid.map((u) => ({ name: String(u.item), type: u.type as "stockout", qty: u.qty })),
      ctx.channel === "whatsapp" ? "whatsapp" : "web",
      ctx.now,
    );
    invalidate(ctx);
    return {
      recorded: res.filter((r) => r.matched).map((r) => ({ said: r.input, item: r.matched!.name, type: r.type, qty: r.qty })),
      need_clarification: res
        .filter((r) => !r.matched)
        .map((r) => (r.problem ? { said: r.input, problem: r.problem === "missing_qty" ? "ask how many" : "quantity was 0, nothing recorded" } : { said: r.input, did_you_mean: r.alternatives })),
    };
  },

  async record_credit(a, ctx) {
    type In = { customer: string; amount: number; kind: "given" | "repaid"; new_customer?: boolean };
    const entries = Array.isArray(a.entries) ? (a.entries as In[]) : [];
    // Resolve each name against the khata first: "Deepak ne 200 diye" must reduce what
    // "Deepak Verma" owes, not open a second account for "Deepak" with a ₹200 advance.
    const known = khataBalances(await ctx.store.listCredit(ctx.shopId));
    const save: In[] = [];
    const matched: { said: string; saved_as: string }[] = [];
    const ask: { said: string; kind: string; amount: number; reason: string; candidates?: string[] }[] = [];
    for (const e of entries) {
      const said = typeof e.customer === "string" ? e.customer : "";
      if (e.new_customer === true) {
        save.push(e);
        continue;
      }
      const r = resolveCustomer(known, said);
      if (r.status === "ambiguous") {
        ask.push({ said: r.said, kind: e.kind, amount: e.amount, reason: "Several customers match. Ask which one.", candidates: r.candidates.slice(0, 8).map((c) => c.customer) });
      } else if (r.status === "new" && e.kind === "repaid") {
        ask.push({ said: r.customer, kind: e.kind, amount: e.amount, reason: "Nobody by this name is in the khata. Ask who paid; if it really is a new customer paying in advance, call again with new_customer: true." });
      } else {
        if (r.status === "matched") matched.push({ said: r.said, saved_as: r.customer });
        save.push({ ...e, customer: r.customer });
      }
    }
    const n = save.length ? await recordCredit(ctx.store, ctx.shopId, save, ctx.channel === "whatsapp" ? "whatsapp" : "web", ctx.now) : 0;
    invalidate(ctx);
    const [s, credit] = await Promise.all([snapshot(ctx), ctx.store.listCredit(ctx.shopId)]);
    const balances = khataBalances(credit);
    const touched = [...new Set(save.map((e) => customerKey(String(e.customer ?? ""))))];
    return {
      recorded: n,
      customer_balances_now: balances.filter((c) => touched.includes(c.key)).map((c) => ({ customer: c.customer, owes: c.balance })),
      ...(matched.length ? { saved_under_existing_customer: matched, note: "Tell the owner the full name it was saved under." } : {}),
      ...(ask.length ? { not_saved_ask_owner: ask } : {}),
      credit_outstanding: s.budget.credit_outstanding,
      budget_reserve_now: s.budget.credit_reserve,
    };
  },

  async get_khata(a, ctx) {
    const credit = await ctx.store.listCredit(ctx.shopId);
    const balances = khataBalances(credit);
    const owing = balances.filter((c) => c.balance > 0);
    const outstanding = owing.reduce((x, c) => x + c.balance, 0);
    const row = (c: KhataCustomer) => ({ customer: c.customer, owes: c.balance, last_entry: istDate(c.last_ts) });
    const name = typeof a.customer === "string" ? a.customer.trim() : "";
    if (name) {
      const found = findCustomers(balances, name);
      if (found.length === 0) return { customer: name, found: false, message: "No khata entries for this name.", known_customers: balances.slice(0, 15).map((c) => c.customer) };
      if (found.length > 1) return { customer: name, found: false, message: "Several customers match. Ask which one.", candidates: found.slice(0, 8).map(row) };
      const c = found[0];
      const history = credit
        .filter((e) => customerKey(e.customer) === c.key)
        .sort((x, y) => y.ts.localeCompare(x.ts))
        .slice(0, 10)
        .map((e) => ({ date: istDate(e.ts), kind: e.amount >= 0 ? "udhaar given" : "repaid", amount: Math.abs(e.amount) }));
      return {
        customer: c.customer,
        found: true,
        owes: c.balance,
        meaning: c.balance > 0 ? "customer owes the shop" : c.balance < 0 ? "customer has paid in advance" : "settled",
        total_given: c.given,
        total_repaid: c.repaid,
        recent_entries: history,
      };
    }
    const list = a.include_settled === true ? balances : owing;
    return {
      total_outstanding: outstanding,
      customers_owing: owing.length,
      customers: list.slice(0, 20).map(row),
      more_not_shown: Math.max(0, list.length - 20),
      note: "The full list with history is on the app's Khata screen.",
    };
  },

  async find_joint_orders(_a, ctx) {
    const s = await snapshot(ctx);
    const neighbours = await nearbySnapshots(ctx.store, s.shop, ctx.now);
    const lines = s.pending.length
      ? s.pending.flatMap((o) => o.items.map((i) => ({ sku_id: i.sku_id, name: i.name, qty: i.qty, unit_cost: i.unit_cost, distributor_name: o.distributor_name })))
      : s.plan.lines.map((l) => ({ sku_id: l.sku_id, name: l.name, qty: l.qty, unit_cost: l.unit_cost, distributor_name: l.distributor_name }));
    const joint = findJointOpportunities(s, neighbours, lines);
    return {
      based_on: s.pending.length ? "pending drafts" : "reorder plan",
      joint_orders: joint.slice(0, 8),
      total_possible_saving: joint.reduce((x, j) => x + j.est_saving, 0),
      transfer_offers: findTransferOffers(s, neighbours),
    };
  },

  async find_market_deals(_a, ctx) {
    const s = await snapshot(ctx);
    const m = await loadMarket(ctx.store, s.shop, ctx.now);
    if (!m) return { error: "Shop not found" };
    if (!s.shop.open_to_joint_orders) return { message: "The neighbour market is off for this shop. The owner can turn on 'Work with neighbour shops' in Settings." };
    const recs = m.recommendations.slice(0, 8);
    return {
      neighbour_shops: m.neighbours.map((n) => ({ shop: n.shop.name, km: n.distance_km === null ? null : round(n.distance_km, 1) })),
      recommended: recs.map((r) => ({
        code: shortCode(r.listing.id),
        item: r.listing.name,
        seller: r.seller_name,
        km: r.distance_km,
        price_each: r.listing.unit_price,
        your_usual_cost: r.my_unit_cost,
        pct_off: r.pct_off,
        suggested_qty: r.suggested_qty,
        available: r.listing.qty_available,
        saving: r.saving,
        days_to_expiry: r.days_to_expiry,
        why: r.why,
      })),
      requests_waiting_for_owner: m.incoming.map((d) => ({ code: shortCode(d.id), buyer: m.shopNames.get(d.buyer_shop_id), item: d.name, qty: d.qty, total: d.total })),
      my_open_requests: m.outgoing.map((d) => ({ code: shortCode(d.id), seller: m.shopNames.get(d.seller_shop_id), item: d.name, qty: d.qty, total: d.total })),
      accepted_recently: m.pastDeals
        .filter((d) => d.status === "accepted")
        .slice(0, 5)
        .map((d) => ({ code: shortCode(d.id), item: d.name, qty: d.qty, role: d.buyer_shop_id === s.shop.id ? "bought" : "sold", vehicle: d.transport?.status === "booked" ? d.transport.vehicle : null })),
      how_to_act: "The owner acts by tapping the buttons shown under your reply on WhatsApp, or in the app's Market screen. You can't request, accept or decline.",
      actions: [
        ...m.incoming.map((d) => ({ id: `DEAL ${shortCode(d.id)}`, title: `Review ${d.qty} ${d.name}`, description: `${m.shopNames.get(d.buyer_shop_id) ?? ""} · ${inr(d.total)}` })),
        ...recs.map((r) => ({ id: `PICK ${shortCode(r.listing.id)}`, title: `${r.listing.name} ${inr(r.listing.unit_price)}`, description: `${r.seller_name} · save ${inr(r.saving)}` })),
      ],
    };
  },

  async suggest_market_listings(_a, ctx) {
    const s = await snapshot(ctx);
    const m = await loadMarket(ctx.store, s.shop, ctx.now);
    if (!m) return { error: "Shop not found" };
    return {
      suggestions: m.suggestions.slice(0, 8).map((x) => ({
        code: itemCode(x.sku_id),
        item: x.name,
        qty: x.qty,
        why: x.why,
        your_cost: x.unit_cost,
        suggested_price: x.unit_price,
        discount_pct: x.discount_pct,
        days_to_expiry: x.days_to_expiry,
        nearby_shops_that_sell_it_faster: x.likely_buyers.slice(0, 3),
      })),
      already_listed: m.myListings.filter((l) => l.status === "active").map((l) => ({ item: l.name, qty_left: l.qty_available, price: l.unit_price })),
      how_to_act: "The owner lists an item by tapping it under your reply on WhatsApp, or from the app's Market screen. You can't publish listings.",
      actions: m.suggestions.slice(0, 8).map((x) => ({ id: `SELLPICK ${itemCode(x.sku_id)}`, title: `List ${x.name}`, description: `${x.qty} spare · ${x.why}` })),
    };
  },

  get_directions: (a, ctx) => viaCommand(`ROUTE ${String(a.code ?? "")}`, ctx),
  quote_transport: (a, ctx) => viaCommand(`VAN ${String(a.code ?? "")}${Number(a.qty) > 0 ? ` ${Math.round(Number(a.qty))}` : ""}`, ctx),
  get_transport_status: (a, ctx) => viaCommand(`TRACK ${String(a.code ?? "")}`, ctx),

  async match_item(a, ctx) {
    const s = await snapshot(ctx);
    const m = s.matcher.match(String(a.name ?? ""));
    return { confidence: m.confidence, candidates: m.candidates.map((c) => ({ item: c.name, score: round(c.score, 2) })) };
  },
};

/**
 * Read-only market/transport lookups reuse the WhatsApp command layer, run as an
 * unlinked sender so they can never write or reveal the pickup OTP.
 */
async function viaCommand(text: string, ctx: ToolContext) {
  const cmd = parseCommand(text.toUpperCase());
  if (!cmd || !["ROUTE", "VAN", "TRACK"].includes(cmd.verb)) return { error: "Give the 4-character code of the deal or listing (from find_market_deals)." };
  const shop = (await snapshot(ctx)).shop;
  const r = await runCommand(ctx.store, shop, cmd, { verifiedOwner: false, now: ctx.now });
  return { summary: r.text, actions: r.list?.rows ?? r.buttons ?? [] };
}

export async function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const h = handlers[name];
  if (!h) return { error: `Unknown tool ${name}` };
  if (ctx.readOnly && WRITE_TOOLS.has(name)) {
    return { refused: "This chat isn't linked to the shop, so nothing can be saved. Tell the owner to link it in Settings (WhatsApp or Telegram)." };
  }
  try {
    const out = await h(args ?? {}, ctx);
    const actions = (out as { actions?: unknown } | null)?.actions;
    if (Array.isArray(actions) && actions.length) ctx.actions = actions as WaRow[];
    return out;
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
