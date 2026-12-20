import { CATALOG } from "@/data/catalog";
import { knownSkus, masterSku } from "./catalog";
import type { Store } from "./db/store";
import { GuardrailError } from "./guardrails";
import { canonicalCustomer, cleanCustomerName, customerKey, knownCustomers } from "./khata";
import { normalizeName, similarity, SkuMatcher, type MatchResult } from "./sku-match";
import type { Batch, Bill, Category, CreditEntry, Distributor, Sku, StockEvent, StockEventType } from "./types";
import { addDays, istDate, round, uid } from "./util";

export interface BillLineInput {
  raw_name: string;
  sku_id: string | null; // null + new_item → create a shop-specific SKU
  new_item?: { name: string; category: Category; mrp?: number | null };
  qty: number;
  unit_cost: number | null;
  mrp?: number | null;
  expiry_date?: string | null;
}

export interface BillInput {
  distributor_name: string;
  bill_date?: string | null;
  lines: BillLineInput[];
  image_path?: string | null;
  parsed?: unknown;
}

/**
 * Starting assumptions for an item created from a bill, from the median of
 * catalog items in the same category: a new paneer shouldn't get a six-month
 * shelf life, and a new snack shouldn't start as a dead mover.
 */
const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : NaN;
};
export function categoryDefaults(category: Category): { shelf_life_days: number; base_velocity: number } {
  const peers = CATALOG.filter((c) => c.category === category);
  const life = median(peers.map((c) => c.shelf_life_days));
  const vel = median(peers.map((c) => c.base_velocity));
  return { shelf_life_days: Number.isFinite(life) ? life : 180, base_velocity: Number.isFinite(vel) ? vel : 0.3 };
}

/** Midday IST on the bill's date, or now if the bill is from today (or the date is missing/odd). Never in the future. */
export function purchaseTime(billDate: string | null | undefined, now = new Date()): Date {
  if (!billDate || !/^\d{4}-\d{2}-\d{2}$/.test(billDate) || billDate >= istDate(now)) return now;
  const t = new Date(`${billDate}T12:00:00+05:30`);
  return Number.isNaN(t.getTime()) || t > now ? now : t;
}

/** Core + custom + catalog items the shop has stocked or named (see knownSkus). */
async function allSkus(store: Store, shopId: string): Promise<Sku[]> {
  const [custom, batches, aliases] = await Promise.all([store.listCustomSkus(shopId), store.listBatches(shopId), store.listAliases(shopId)]);
  return knownSkus(custom, [...batches.map((b) => b.sku_id), ...aliases.map((a) => a.sku_id)]);
}

export async function getMatcher(store: Store, shopId: string): Promise<SkuMatcher> {
  const [skus, aliases] = await Promise.all([allSkus(store, shopId), store.listAliases(shopId)]);
  return new SkuMatcher(skus, aliases);
}

async function resolveDistributor(store: Store, shopId: string, name: string): Promise<Distributor> {
  const dists = await store.listDistributors(shopId);
  const n = normalizeName(name || "Unknown supplier");
  let best: Distributor | null = null;
  let bestScore = 0;
  for (const d of dists) {
    const sc = similarity(n, normalizeName(d.name));
    if (sc > bestScore) {
      best = d;
      bestScore = sc;
    }
  }
  if (best && bestScore >= 0.35) return best;
  const created: Distributor = {
    id: uid("dist"),
    shop_id: shopId,
    name: name || "Unknown supplier",
    phone: null,
    kind: /market|wholesale|mandi|apmc/i.test(name) ? "wholesale" : "distributor",
    visit_days: [],
    lead_days: 2,
    accepts_returns: false,
    categories: [],
  };
  await store.addDistributor(created);
  return created;
}

export interface CommitResult {
  bill_id: string;
  distributor: string;
  total: number;
  lines: { name: string; qty: number; expiry_date: string | null; expiry_estimated: boolean }[];
  learned_aliases: number;
  new_items: number;
}

export async function commitBill(store: Store, shopId: string, input: BillInput, now = new Date()): Promise<CommitResult> {
  // Nothing to add: don't create an empty bill or an "Unknown supplier".
  if (!input.lines.some((l) => Math.round(Number(l.qty)) > 0 && (l.sku_id || l.new_item))) {
    throw new GuardrailError("No items to add. Pick at least one item with a quantity.", "invalid_item");
  }
  const skus = await allSkus(store, shopId);
  const skuMap = new Map(skus.map((s) => [s.id, s]));
  const dist = await resolveDistributor(store, shopId, input.distributor_name);
  const billId = uid("bill");
  const billDate = input.bill_date && /^\d{4}-\d{2}-\d{2}$/.test(input.bill_date) && input.bill_date <= istDate(now) ? input.bill_date : istDate(now);
  // Stock arrived on the bill's date, not when it was scanned; the forecaster depends on this.
  const purchased = purchaseTime(billDate, now);
  const purchasedAt = purchased.toISOString();

  const batches: Batch[] = [];
  const aliases: { id: string; shop_id: string; sku_id: string; alias: string }[] = [];
  const lines: CommitResult["lines"] = [];
  let newItems = 0;

  for (const line of input.lines) {
    const qty = Math.round(Number(line.qty));
    if (!Number.isFinite(qty) || qty <= 0) continue;
    // A catalog item picked by hand may be new to this shop.
    let sku = line.sku_id ? (skuMap.get(line.sku_id) ?? masterSku(line.sku_id)) : undefined;
    if (!sku && line.new_item) {
      const unit = line.unit_cost ?? 0;
      sku = {
        id: uid("sku"),
        shop_id: shopId,
        name: line.new_item.name.slice(0, 80),
        brand: "",
        category: line.new_item.category,
        pack: "",
        mrp: line.new_item.mrp ?? line.mrp ?? round(unit * 1.15),
        cost: unit,
        case_qty: 1,
        ...categoryDefaults(line.new_item.category),
        aliases: [line.raw_name],
      };
      await store.addCustomSku(sku);
      skuMap.set(sku.id, sku);
      newItems++;
    }
    if (!sku) continue;

    // The owner confirmed this raw name means this SKU, so remember it.
    if (line.raw_name && normalizeName(line.raw_name) !== normalizeName(sku.name)) {
      aliases.push({ id: uid("al"), shop_id: shopId, sku_id: sku.id, alias: line.raw_name.slice(0, 80) });
    }
    let expiry = line.expiry_date && /^\d{4}-\d{2}-\d{2}$/.test(line.expiry_date) ? line.expiry_date : null;
    const estimated = !expiry;
    if (!expiry) expiry = istDate(addDays(purchased, sku.shelf_life_days));
    batches.push({
      id: uid("bat"),
      shop_id: shopId,
      sku_id: sku.id,
      qty_in: qty,
      unit_cost: line.unit_cost && line.unit_cost > 0 ? round(line.unit_cost) : sku.cost,
      expiry_date: expiry,
      purchased_at: purchasedAt,
      bill_id: billId,
      distributor_id: dist.id,
    });
    lines.push({ name: sku.name, qty, expiry_date: expiry, expiry_estimated: estimated });
  }

  const total = Math.round(batches.reduce((s, b) => s + b.qty_in * b.unit_cost, 0));
  const bill: Bill = {
    id: billId,
    shop_id: shopId,
    distributor_id: dist.id,
    distributor_name: dist.name,
    bill_date: billDate,
    total,
    image_path: input.image_path ?? null,
    parsed: input.parsed ?? null,
    created_at: purchasedAt,
  };
  await store.addBill(bill);
  await store.addBatches(batches);
  await store.addAliases(aliases);
  return { bill_id: billId, distributor: dist.name, total, lines, learned_aliases: aliases.length, new_items: newItems };
}

export interface StockEventInput {
  name: string;
  sku_id?: string | null;
  type: StockEventType;
  qty?: number | null;
  /** Sales only: the price per unit on the customer's bill. */
  unit_price?: number | null;
}

export interface RecordedEvent {
  input: string;
  type: StockEventType;
  qty: number;
  matched: { sku_id: string; name: string } | null;
  confidence: MatchResult["confidence"];
  alternatives: string[];
  /** Why nothing was recorded even though the item may be known. */
  problem?: "missing_qty" | "zero_qty";
}

/** Records only confident matches; returns the rest so the agent can ask the owner. */
export async function recordStockEvents(
  store: Store,
  shopId: string,
  items: StockEventInput[],
  source: StockEvent["source"],
  now = new Date(),
): Promise<RecordedEvent[]> {
  const matcher = await getMatcher(store, shopId);
  const skus = new Map((await allSkus(store, shopId)).map((s) => [s.id, s]));
  const events: StockEvent[] = [];
  const out: RecordedEvent[] = [];
  for (const it of items) {
    // A count, sale or write-off needs a number. Treating a missing one as 0 would
    // silently mark the shelf empty, so report it back instead of guessing.
    const rawQty = it.qty === null || it.qty === undefined ? NaN : Number(it.qty);
    if (it.type !== "stockout" && !Number.isFinite(rawQty)) {
      out.push({ input: it.name, type: it.type, qty: 0, matched: null, confidence: "low", alternatives: [], problem: "missing_qty" });
      continue;
    }
    const qty = it.type === "stockout" ? 0 : Math.max(0, Math.round(rawQty));
    if ((it.type === "sale" || it.type === "writeoff" || it.type === "transfer_out") && qty === 0) {
      out.push({ input: it.name, type: it.type, qty: 0, matched: null, confidence: "low", alternatives: [], problem: "zero_qty" });
      continue;
    }
    let sku = it.sku_id ? (skus.get(it.sku_id) ?? masterSku(it.sku_id)) : undefined;
    let res: MatchResult | null = null;
    // A caller that names a sku_id already picked the item. If that id is gone, don't guess a
    // different item from the raw name: report it unmatched instead.
    if (!sku && !it.sku_id) {
      res = matcher.match(it.name);
      if (res.best && res.confidence !== "low") sku = skus.get(res.best.sku_id);
    }
    const confidence = it.sku_id && sku ? "high" : res?.confidence ?? "low";
    if (sku && confidence !== "low") {
      const price = it.type === "sale" && it.unit_price != null && Number.isFinite(it.unit_price) && it.unit_price > 0 ? round(it.unit_price) : null;
      events.push({ id: uid("ev"), shop_id: shopId, sku_id: sku.id, type: it.type, qty, source, ts: now.toISOString(), ...(price !== null && { unit_price: price }) });
    }
    out.push({
      input: it.name,
      type: it.type,
      qty,
      matched: sku && confidence !== "low" ? { sku_id: sku.id, name: sku.name } : null,
      confidence,
      alternatives: (res?.candidates ?? []).slice(0, 3).map((c) => c.name),
    });
  }
  await store.addEvents(events);
  return out;
}

export async function recordCredit(
  store: Store,
  shopId: string,
  entries: { customer: string; amount: number; kind: "given" | "repaid"; date?: string | null }[],
  source: CreditEntry["source"],
  now = new Date(),
): Promise<number> {
  const valid = entries.filter((e) => typeof e.customer === "string" && cleanCustomerName(e.customer) && Number.isFinite(Number(e.amount)) && Math.round(Number(e.amount)) > 0);
  if (!valid.length) return 0;
  // "ramesh" and "Ramesh" are one customer: reuse the spelling already in the khata.
  const known = knownCustomers(await store.listCredit(shopId));
  const rows: CreditEntry[] = valid.map((e) => {
    const customer = canonicalCustomer(e.customer, known);
    if (!known.has(customerKey(customer))) known.set(customerKey(customer), customer);
    return {
      id: uid("cr"),
      shop_id: shopId,
      customer,
      amount: Math.round(Number(e.amount)) * (e.kind === "repaid" ? -1 : 1),
      ts: e.date && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? new Date(e.date + "T12:00:00+05:30").toISOString() : now.toISOString(),
      source,
    };
  });
  await store.addCredit(rows);
  return rows.length;
}
