"use client";

import { ArrowLeft, Check, Loader2, Minus, PackagePlus, Plus, Search, ShoppingCart, Tag, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t, tn, type Key } from "@/lib/i18n";
import type { SellableItem } from "@/lib/marketplace";
import type { Category, Lang } from "@/lib/types";
import { cn, inr } from "@/lib/util";
import { api } from "./actions";
import { btn, input } from "./ui";

// A Hevy-style item picker: search or browse the catalog, tick several items, then set quantities
// (and price/expiry for stock) on one screen. Used for adding stock by hand and for adding items to a
// draft order, and (market mode) for listing any in-stock item on the neighbour market. Orders still only
// ever become drafts that the owner approves; listings go through the same checks as suggested ones.

const CATEGORIES: Category[] = [
  "staples",
  "oil_ghee",
  "spices",
  "dairy",
  "bakery",
  "snacks",
  "beverages",
  "instant_food",
  "sweets_dryfruits",
  "personal_care",
  "home_care",
  "pooja",
];

interface Hit {
  id: string;
  name: string;
  brand: string;
  category: Category;
  sub: string;
  pack: string;
  mrp: number;
  cost: number;
  case_qty: number;
  custom?: boolean;
  stocked: boolean;
  recent: boolean;
  last_cost: number | null;
  price_known: boolean;
  /** Where an order line goes unless the owner picks another supplier. */
  supplier_id: string | null;
}

export interface SupplierOption {
  id: string;
  name: string;
}

interface Line {
  hit: Hit;
  qty: number;
  price: string; // what the owner pays per piece, as typed
  expiry: string;
  supplier: string; // distributor id the line goes to (orders); "" when the shop has none
}

/** A brand-new item typed by the owner (stock only): goes through the bill path's new_item. */
interface NewLine {
  key: string;
  name: string;
  category: Category;
  qty: number;
  price: string;
  expiry: string;
}

type Mode = "stock" | "order" | "market";

const TITLE: Record<Mode, Key> = { stock: "ip_titleStock", order: "ip_titleOrder", market: "mk_title" };
const BLOCKED: Record<NonNullable<SellableItem["blocked"]>, Key> = { listed: "mk_listed", promised: "mk_promised", expiring: "mk_expiring" };

/** An in-stock item as a picker row (market mode filters these locally; there is no catalog search). */
function stockHit(i: SellableItem): Hit {
  return {
    id: i.sku_id,
    name: i.name,
    brand: i.brand,
    category: i.category,
    sub: "",
    pack: i.pack,
    mrp: i.mrp,
    cost: i.unit_cost,
    case_qty: 1,
    stocked: true,
    recent: false,
    last_cost: i.unit_cost,
    price_known: true,
    supplier_id: null,
  };
}

function matchesStock(i: SellableItem, q: string, cat: Category | null): boolean {
  if (cat && i.category !== cat) return false;
  const hay = `${i.name} ${i.brand}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export function ItemPickerButton({
  mode,
  lang: L = "en",
  suppliers = [],
  stockItems = [],
  className,
}: {
  mode: Mode;
  lang?: Lang;
  suppliers?: SupplierOption[];
  /** Market mode: the shop's in-stock items (from loadMarket). */
  stockItems?: SellableItem[];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const Icon = mode === "stock" ? PackagePlus : mode === "order" ? ShoppingCart : Tag;
  return (
    <>
      <button type="button" className={className ?? btn.secondary} onClick={() => setOpen(true)}>
        <Icon className="h-4 w-4" />
        {t(mode === "stock" ? "ip_addStock" : mode === "order" ? "ip_addItems" : "mk_addItem", L)}
      </button>
      {open && <ItemPicker mode={mode} lang={L} suppliers={suppliers} stockItems={stockItems} onClose={() => setOpen(false)} />}
    </>
  );
}

function ItemPicker({ mode, lang: L, suppliers, stockItems, onClose }: { mode: Mode; lang: Lang; suppliers: SupplierOption[]; stockItems: SellableItem[]; onClose: () => void }) {
  const router = useRouter();
  const [step, setStep] = useState<"pick" | "details">("pick");
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<Category | null>(null);
  const [sub, setSub] = useState<string | null>(null);
  const [aisles, setAisles] = useState<{ category: Category; subs: { sub: string; count: number }[] }[]>([]);
  const [hits, setHits] = useState<Hit[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Map<string, Line>>(new Map());
  const [fresh, setFresh] = useState<NewLine[]>([]);
  const [supplier, setSupplier] = useState(suppliers[0]?.name ?? "");
  const [otherSupplier, setOtherSupplier] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const reqId = useRef(0);
  const sellById = useMemo(() => new Map(stockItems.map((i) => [i.sku_id, i])), [stockItems]);

  const load = useCallback(
    async (offset: number) => {
      if (mode === "market") {
        // Only what's on the shelf: filtered here, no catalog search.
        const found = stockItems.filter((i) => matchesStock(i, q.trim(), cat)).map(stockHit);
        setHits(found);
        setTotal(found.length);
        return;
      }
      const id = ++reqId.current;
      setLoading(true);
      setError(null);
      const p = new URLSearchParams();
      if (q.trim()) p.set("q", q.trim());
      if (cat) p.set("category", cat);
      if (sub) p.set("sub", sub);
      if (offset) p.set("offset", String(offset));
      if (!aisles.length) p.set("aisles", "1");
      try {
        const res = await api<{
          items: Hit[];
          total: number;
          aisles?: typeof aisles;
        }>(`/api/catalog?${p}`, { method: "GET" });
        if (id !== reqId.current) return; // a newer search is on its way
        setHits((h) => (offset ? [...h, ...res.items] : res.items));
        setTotal(res.total);
        if (res.aisles) setAisles(res.aisles);
      } catch (e) {
        if (id === reqId.current) setError((e as Error).message);
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    // aisles is only needed once; leaving it out keeps typing from re-triggering on its arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [q, cat, sub, mode, stockItems],
  );

  useEffect(() => {
    const h = setTimeout(() => load(0), q ? 220 : 0);
    return () => clearTimeout(h);
  }, [load, q]);

  // Close on Escape; keep the page behind from scrolling.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [busy, onClose]);

  const toggle = (h: Hit) =>
    setPicked((m) => {
      const next = new Map(m);
      if (next.has(h.id)) next.delete(h.id);
      else {
        const known = h.last_cost ?? (h.cost > 0 ? h.cost : null);
        const sell = sellById.get(h.id);
        if (mode === "market" && (!sell || sell.blocked)) return m;
        next.set(h.id, {
          hit: h,
          qty: mode === "order" ? Math.max(1, h.case_qty) : 1,
          price: mode === "market" && sell ? String(sell.suggested_price) : known ? String(known) : "",
          expiry: "",
          supplier: h.supplier_id ?? "",
        });
      }
      return next;
    });

  const addFresh = () => {
    const name = q.trim().slice(0, 80);
    if (!name) return;
    setFresh((f) => [
      ...f,
      {
        key: `${Date.now()}`,
        name,
        category: cat ?? "staples",
        qty: 1,
        price: "",
        expiry: "",
      },
    ]);
    setQ("");
  };

  const lines = [...picked.values()];
  const count = lines.length + fresh.length;
  const num = (s: string) => {
    const n = Number(s.replace(/[^\d.]/g, ""));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  // Orders: a known price comes from the server (last bill or catalog); only unknown ones are typed.
  const needsPrice = (l: Line) => mode === "stock" || !l.hit.price_known;
  // Market: the price must sit between 40% of cost and cost, and the quantity within what's free to sell.
  const badListing = (l: Line) => {
    const sell = sellById.get(l.hit.id);
    const p = num(l.price);
    return !sell || p < sell.min_price || p > sell.max_price || l.qty < 1 || l.qty > sell.free;
  };
  const marketProblem = mode === "market" && lines.some(badListing);
  const missingPrice = mode !== "market" && (lines.some((l) => !l.hit.price_known && !num(l.price)) || fresh.some((f) => !num(f.price)));
  const sum = Math.round(lines.reduce((s, l) => s + l.qty * (num(l.price) || l.hit.last_cost || l.hit.cost || 0), 0) + fresh.reduce((s, f) => s + f.qty * num(f.price), 0));
  const subs = useMemo(() => aisles.find((a) => a.category === cat)?.subs ?? [], [aisles, cat]);
  const supplierName = supplier === "__other" ? otherSupplier.trim() : supplier;

  const setLine = (id: string, patch: Partial<Line>) =>
    setPicked((m) => {
      const next = new Map(m);
      const l = next.get(id);
      if (l) next.set(id, { ...l, ...patch });
      return next;
    });
  const setFreshLine = (key: string, patch: Partial<NewLine>) => setFresh((f) => f.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (mode === "market") {
        // One listing per item, through the same API and checks as suggested listings. Keep going past a
        // failure so one bad line doesn't block the rest; whatever failed stays in the list to fix.
        const failed: string[] = [];
        const listedIds: string[] = [];
        for (const l of lines) {
          try {
            await api("/api/market/listings", { body: { sku_id: l.hit.id, qty: l.qty, unit_price: num(l.price) } });
            listedIds.push(l.hit.id);
          } catch (e) {
            failed.push(`${l.hit.name}: ${(e as Error).message}`);
          }
        }
        if (failed.length) {
          setPicked((m) => {
            const next = new Map(m);
            for (const id of listedIds) next.delete(id);
            return next;
          });
          if (listedIds.length) router.refresh();
          throw new Error(failed.join("\n"));
        }
      } else if (mode === "stock") {
        await api("/api/scan/commit", {
          body: {
            kind: "distributor_bill",
            distributor_name: supplierName,
            lines: [
              ...lines.map((l) => ({
                raw_name: l.hit.name,
                sku_id: l.hit.id,
                qty: l.qty,
                unit_cost: num(l.price) || null,
                expiry_date: l.expiry || null,
              })),
              ...fresh.map((f) => ({
                raw_name: f.name,
                sku_id: null,
                new_item: { name: f.name, category: f.category },
                qty: f.qty,
                unit_cost: num(f.price) || null,
                expiry_date: f.expiry || null,
              })),
            ],
          },
        });
      } else {
        await api("/api/orders/draft", {
          body: {
            items: lines.map((l) => ({ sku_id: l.hit.id, qty: l.qty })),
            prices: lines.filter((l) => !l.hit.price_known && num(l.price)).map((l) => ({ sku_id: l.hit.id, unit_cost: num(l.price) })),
            // Only the lines where the owner changed the supplier; the rest follow the usual rule.
            suppliers: lines.filter((l) => l.supplier && l.supplier !== l.hit.supplier_id).map((l) => ({ sku_id: l.hit.id, distributor_id: l.supplier })),
          },
        });
      }
      setDone(true);
      router.refresh();
      setTimeout(onClose, 900);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[1000] flex items-end justify-center bg-black/50 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => !busy && onClose()}
      role="dialog"
      aria-modal="true"
      aria-label={t(TITLE[mode], L)}
    >
      <div
        className="rise flex h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border border-line bg-surface sm:h-[85vh] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        {/* Header */}
        <div className="flex items-center gap-2 p-4 pb-2">
          {step === "details" ? (
            <button
              type="button"
              onClick={() => setStep("pick")}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-xl text-ink-2 hover:bg-surface-2"
              aria-label={t("ip_back", L)}
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          ) : null}
          <div className="min-w-0 flex-1 truncate font-semibold">{t(TITLE[mode], L)}</div>
          <button type="button" onClick={onClose} disabled={busy} className="grid h-9 w-9 shrink-0 place-items-center rounded-xl text-ink-3 hover:bg-surface-2" aria-label="Close">
            <X className="h-5 w-5" />
          </button>
        </div>

        {step === "pick" ? (
          <>
            <div className="space-y-2 px-4 pb-2">
              <label className="flex items-center gap-2.5 rounded-2xl paper px-3.5 py-2.5 transition focus-within:bg-brand-soft">
                <Search className="h-4 w-4 shrink-0 text-ink-3" />
                <input
                  autoFocus
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder={t(mode === "market" ? "mk_search" : "ip_search", L)}
                  className="w-full bg-transparent outline-none placeholder:text-ink-3"
                  aria-label={t(mode === "market" ? "mk_search" : "ip_search", L)}
                />
                {loading && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-ink-3" />}
              </label>
              <div className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4">
                <Chip active={!cat} onClick={() => (setCat(null), setSub(null))}>
                  {t("all", L)}
                </Chip>
                {CATEGORIES.map((c) => (
                  <Chip key={c} active={cat === c} onClick={() => (setCat(cat === c ? null : c), setSub(null))}>
                    {t(`cat_${c}` as Key, L)}
                  </Chip>
                ))}
              </div>
              {cat && subs.length > 1 && (
                <div className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4">
                  {subs.map((s) => (
                    <Chip key={s.sub} small active={sub === s.sub} onClick={() => setSub(sub === s.sub ? null : s.sub)}>
                      {s.sub}
                    </Chip>
                  ))}
                </div>
              )}
            </div>

            <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
              {fresh.map((f) => (
                <li key={f.key} className="flex items-center gap-3 rounded-xl bg-brand-soft px-3 py-2.5">
                  <Check className="h-5 w-5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{f.name}</span>
                </li>
              ))}
              {hits.map((h) => {
                const on = picked.has(h.id);
                const sell = mode === "market" ? sellById.get(h.id) : undefined;
                const blocked = sell?.blocked ?? null;
                return (
                  <li key={h.id}>
                    <button
                      type="button"
                      onClick={() => toggle(h)}
                      aria-pressed={on}
                      disabled={!!blocked}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-50",
                        on ? "bg-brand-soft" : "hover:bg-surface-2",
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{h.name}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-3">
                          {sell ? (
                            <>
                              <span className="tabular">{t("mk_free", L, { n: sell.free })}</span>
                              <span className="tabular">{t("mk_cost", L, { x: inr(sell.unit_cost, { decimals: 2 }) })}</span>
                              {blocked && <span className="font-semibold text-warning-text">{t(BLOCKED[blocked], L)}</span>}
                            </>
                          ) : (
                            <>
                              <span className="tabular">{packLabel(h, L)}</span>
                              {h.stocked && <span className="font-semibold text-good-text">{t("ip_inStock", L)}</span>}
                              {!h.stocked && h.recent && <span className="font-semibold text-ink-2">{t("ip_orderedBefore", L)}</span>}
                            </>
                          )}
                        </div>
                      </div>
                      <span
                        className={cn(
                          "grid h-7 w-7 shrink-0 place-items-center rounded-full border-2 transition",
                          on ? "border-ink bg-brand text-ink" : "border-line text-transparent",
                        )}
                      >
                        <Check className="h-4 w-4" />
                      </span>
                    </button>
                  </li>
                );
              })}
              {!loading && hits.length === 0 && (
                <li className="px-3 py-8 text-center text-sm text-ink-3">{t(mode === "market" && !stockItems.length ? "mk_noStock" : "ip_noResults", L)}</li>
              )}
              {mode === "stock" && q.trim().length >= 2 && !loading && (
                <li>
                  <button
                    type="button"
                    onClick={addFresh}
                    className="flex w-full items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm font-semibold text-ink-2 hover:bg-surface-2"
                  >
                    <Plus className="h-4 w-4" /> {t("ip_newItem", L, { q: q.trim().slice(0, 40) })}
                  </button>
                </li>
              )}
              {hits.length < total && (
                <li className="py-2 text-center">
                  <button type="button" className={btn.ghost} disabled={loading} onClick={() => load(hits.length)}>
                    {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null} {t("ip_loadMore", L)}
                  </button>
                </li>
              )}
            </ul>
            {error && <p className="px-4 pb-2 text-sm text-critical">{error}</p>}

            <div className="border-t border-line p-4">
              <button type="button" className={btn.primary + " w-full"} disabled={!count} onClick={() => setStep("details")}>
                {count ? t("ip_selected", L, { n: count }) : t("ip_selected", L, { n: 0 })} · {t("ip_next", L)}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-3">
              {mode === "stock" && (
                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-ink-3">{t("ip_supplier", L)}</label>
                  <select className={input} value={supplier} onChange={(e) => setSupplier(e.target.value)}>
                    {suppliers.map(({ name: s }) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                    <option value="__other">{t("ip_supplierOther", L)}</option>
                  </select>
                  {supplier === "__other" && (
                    <input className={input} value={otherSupplier} onChange={(e) => setOtherSupplier(e.target.value)} placeholder={t("ip_supplierName", L)} maxLength={120} />
                  )}
                </div>
              )}

              {lines.map((l) => (
                <LineEditor
                  key={l.hit.id}
                  L={L}
                  name={l.hit.name}
                  meta={
                    mode === "market" && sellById.get(l.hit.id)
                      ? t("mk_range", L, {
                          n: sellById.get(l.hit.id)!.free,
                          a: inr(sellById.get(l.hit.id)!.min_price),
                          b: inr(sellById.get(l.hit.id)!.max_price, { decimals: 2 }),
                        })
                      : packLabel(l.hit, L)
                  }
                  qty={l.qty}
                  caseQty={l.hit.case_qty}
                  onQty={(qty) => setLine(l.hit.id, { qty: mode === "market" ? Math.min(qty, sellById.get(l.hit.id)?.free ?? qty) : qty })}
                  price={needsPrice(l) || mode === "market" ? l.price : null}
                  priceHint={mode === "order" ? undefined : l.hit.last_cost ? undefined : l.hit.cost > 0 ? undefined : t("ip_noPrice", L)}
                  fixedPrice={needsPrice(l) ? null : (l.hit.last_cost ?? l.hit.cost)}
                  priceMissing={mode === "market" ? badListing(l) : !l.hit.price_known && !num(l.price)}
                  onPrice={(price) => setLine(l.hit.id, { price })}
                  expiry={mode === "stock" ? l.expiry : null}
                  onExpiry={(expiry) => setLine(l.hit.id, { expiry })}
                  supplier={mode === "order" && suppliers.length > 1 ? l.supplier : null}
                  suppliers={suppliers}
                  onSupplier={(supplier) => setLine(l.hit.id, { supplier })}
                  onRemove={() =>
                    setPicked((m) => {
                      const next = new Map(m);
                      next.delete(l.hit.id);
                      return next;
                    })
                  }
                />
              ))}
              {fresh.map((f) => (
                <LineEditor
                  key={f.key}
                  L={L}
                  name={f.name}
                  meta={
                    <select
                      className="rounded-md border border-line bg-surface px-1.5 py-0.5 text-xs"
                      value={f.category}
                      onChange={(e) =>
                        setFreshLine(f.key, {
                          category: e.target.value as Category,
                        })
                      }
                      aria-label={t("ip_category", L)}
                    >
                      {CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {t(`cat_${c}` as Key, L)}
                        </option>
                      ))}
                    </select>
                  }
                  qty={f.qty}
                  caseQty={1}
                  onQty={(qty) => setFreshLine(f.key, { qty })}
                  price={f.price}
                  priceMissing={!num(f.price)}
                  onPrice={(price) => setFreshLine(f.key, { price })}
                  expiry={f.expiry}
                  onExpiry={(expiry) => setFreshLine(f.key, { expiry })}
                  onRemove={() => setFresh((x) => x.filter((y) => y.key !== f.key))}
                />
              ))}
              {mode === "order" && <p className="text-xs text-ink-3">{t("ip_orderNote", L)}</p>}
              {mode === "market" && <p className="text-xs text-ink-3">{t("mk_note", L)}</p>}
            </div>

            <div className="space-y-2 border-t border-line p-4">
              {missingPrice && <p className="text-xs font-medium text-warning-text">{t("ip_priceNeeded", L)}</p>}
              {marketProblem && <p className="text-xs font-medium text-warning-text">{t("mk_priceRule", L)}</p>}
              {error && <p className="text-sm whitespace-pre-line text-critical">{error}</p>}
              <div className="flex items-center justify-between text-sm">
                <span className="text-ink-3">{t("ip_total", L)}</span>
                <span className="tabular text-lg font-semibold">{inr(sum)}</span>
              </div>
              <button
                type="button"
                className={btn.primary + " w-full"}
                disabled={busy || done || !count || missingPrice || marketProblem || (mode === "stock" && !supplierName) || lines.some((l) => l.qty <= 0) || fresh.some((f) => f.qty <= 0)}
                onClick={save}
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                {done
                  ? t(mode === "stock" ? "ip_stockDone" : mode === "order" ? "ip_orderDone" : "mk_done", L)
                  : mode === "market"
                    ? tn(count, "mk_saveOne", "mk_save", L)
                    : t(mode === "stock" ? "ip_saveStock" : "ip_saveOrder", L)}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** "400g · MRP ₹45". Where the size is unknown the pack is named by its MRP, so say that once. */
function packLabel(h: Pick<Hit, "pack" | "mrp">, L: Lang): string {
  const mrp = h.mrp > 0 ? `MRP ${inr(h.mrp)}` : t("ip_noPrice", L);
  return h.pack.startsWith("₹") ? `${mrp} pack` : `${h.pack} · ${mrp}`;
}

function Chip({ active, onClick, children, small }: { active: boolean; onClick: () => void; children: React.ReactNode; small?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "shrink-0 rounded-md font-medium whitespace-nowrap transition",
        small ? "px-2.5 py-1 text-xs" : "px-3 py-1.5 text-sm",
        active ? "bg-navy text-white shadow-sm" : "paper text-ink-2 hover:bg-surface-2",
      )}
    >
      {children}
    </button>
  );
}

function LineEditor(props: {
  L: Lang;
  name: string;
  meta: React.ReactNode;
  qty: number;
  caseQty: number;
  onQty: (n: number) => void;
  /** Editable price, or null when the price is fixed (shown from `fixedPrice`). */
  price: string | null;
  fixedPrice?: number | null;
  priceHint?: string;
  priceMissing?: boolean;
  onPrice: (s: string) => void;
  /** Expiry input value, or null to hide it (orders). */
  expiry: string | null;
  onExpiry: (s: string) => void;
  /** Supplier id for this line, or null to hide the picker (stock, or a shop with one supplier). */
  supplier?: string | null;
  suppliers?: SupplierOption[];
  onSupplier?: (id: string) => void;
  onRemove: () => void;
}) {
  const { L, qty, onQty } = props;
  return (
    <div className="rounded-2xl paper p-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{props.name}</div>
          <div className="mt-0.5 text-xs text-ink-3">{props.meta}</div>
        </div>
        <button type="button" onClick={props.onRemove} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-ink-3 hover:bg-surface-2" aria-label={t("ip_remove", L)}>
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <button type="button" aria-label="less" className="grid h-9 w-9 place-items-center rounded-xl bg-surface-3" onClick={() => onQty(Math.max(0, qty - 1))}>
            <Minus className="h-4 w-4" />
          </button>
          <input
            inputMode="numeric"
            aria-label="quantity"
            className="tabular w-14 rounded-lg bg-transparent py-1 text-center text-lg font-semibold outline-none"
            value={qty}
            onChange={(e) => onQty(Math.min(5000, Number(e.target.value.replace(/\D/g, "")) || 0))}
          />
          <button type="button" aria-label="more" className="grid h-9 w-9 place-items-center rounded-xl bg-surface-3" onClick={() => onQty(Math.min(5000, qty + 1))}>
            <Plus className="h-4 w-4" />
          </button>
        </div>
        {props.caseQty > 1 && (
          <button type="button" className="rounded-lg px-2 py-1.5 text-xs font-semibold text-ink-2 hover:bg-surface-2" onClick={() => onQty(Math.min(5000, qty + props.caseQty))}>
            {t("ip_case", L, { n: props.caseQty })}
          </button>
        )}
        <div className="ml-auto text-right">
          {props.price !== null ? (
            <label className="flex items-center gap-1 text-xs text-ink-3">
              <span>{t("ip_price", L)} ₹</span>
              <input
                inputMode="decimal"
                className={cn(
                  "tabular w-20 rounded-lg border-2 bg-surface px-2 py-1 text-right text-sm font-semibold text-ink outline-none",
                  props.priceMissing ? "border-warning" : "border-line focus:border-ink",
                )}
                value={props.price}
                placeholder={props.priceHint ?? "0"}
                onChange={(e) => props.onPrice(e.target.value.replace(/[^\d.]/g, "").slice(0, 8))}
              />
            </label>
          ) : (
            <span className="tabular text-xs text-ink-3">
              {t("ip_price", L)} {inr(props.fixedPrice ?? 0)}
            </span>
          )}
        </div>
      </div>
      {props.supplier != null && props.suppliers && (
        <label className="mt-2 flex items-center gap-2 text-xs text-ink-3">
          <span className="shrink-0">{t("ip_orderFrom", L)}</span>
          <select
            className="min-w-0 flex-1 truncate rounded-lg border-2 border-line bg-surface px-2 py-1 text-sm text-ink outline-none focus:border-ink"
            value={props.supplier}
            onChange={(e) => props.onSupplier?.(e.target.value)}
          >
            {props.suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {props.expiry !== null && (
        <label className="mt-2 flex items-center gap-2 text-xs text-ink-3">
          <span>{t("ip_expiry", L)}</span>
          <input
            type="date"
            className="rounded-lg border-2 border-line bg-surface px-2 py-1 text-sm text-ink outline-none focus:border-ink"
            value={props.expiry}
            onChange={(e) => props.onExpiry(e.target.value)}
          />
        </label>
      )}
    </div>
  );
}
