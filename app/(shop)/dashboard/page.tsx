import { ArrowRight, BookOpen, PackageCheck, ChevronDown, ChevronRight, Flame, Handshake, Hourglass, MessageCircle, PackageX, Sparkles, Tag, Turtle } from "lucide-react";
import { locale } from "@/lib/lang";
import Link from "next/link";
import { CreateDraftButton } from "@/components/actions";
import { CountUp } from "@/components/count-up";
import { GettingStarted } from "@/components/getting-started";
import { Card, BudgetMeter, Empty, SalesMeter, SectionTitle } from "@/components/ui";
import { briefMarket, composeBrief } from "@/lib/brief";
import { getStore } from "@/lib/db";
import { t, tn } from "@/lib/i18n";
import { loadMarket, type MarketView } from "@/lib/marketplace";
import { awaitingReceipt } from "@/lib/orders";
import { loadWeeklySales } from "@/lib/sales";
import { requireShop } from "@/lib/session";
import { buildSnapshot } from "@/lib/snapshot";
import type { Lang } from "@/lib/types";
import { cn, inr } from "@/lib/util";

const ACTION_STYLE: Record<string, string> = {
  return: "bg-[#dbe3ff] text-series-1",
  discount: "bg-warning-soft text-warning-text",
  bundle: "bg-brand text-ink",
  writeoff: "bg-critical-soft text-critical",
  transfer: "bg-brand text-ink",
};

export default async function Dashboard() {
  const shop = await requireShop();
  const store = getStore();
  // The market view already contains this shop's snapshot, so build it only once.
  const market = shop.open_to_joint_orders ? await loadMarket(store, shop) : null;
  const snap = market?.me ?? (await buildSnapshot(store, shop.id));
  if (!snap) return null;
  // Brand-new shop with nothing recorded yet: guide them to the first bill.
  // (Khata or stock reports without a bill still get the real dashboard.)
  if (snap.is_empty) return <GettingStarted shop={shop} />;
  const L = shop.language;
  const m = snap.metrics;
  const sales = await loadWeeklySales(store, shop.id, snap.skuMap, snap.now);
  const fest = snap.festivals.find((f) => f.days_away <= 14);
  const short = snap.inventory
    .filter((r) => r.status === "out" || r.status === "low")
    .sort((a, b) => b.stats.velocity * b.unit_cost - a.stats.velocity * a.unit_cost);
  const toReceive = awaitingReceipt(snap.orders, snap.now);
  const pendingTotal = snap.pending.reduce((s, o) => s + o.total, 0);
  const suppliers = new Set(snap.plan.lines.map((l) => l.distributor_name)).size;
  const hour = Number(new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", hour12: false }));
  const hello = L !== "en" ? t("hello", L) : hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  return (
    <div className="space-y-4">
      {/* Greeting */}
      <div className="rise flex items-end justify-between gap-3">
        <div>
          <p className="mono text-[10.5px] font-bold text-ink-3">{new Date().toLocaleDateString(locale(L), { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "short" })}</p>
          <h1 className="mt-1 text-[2rem]">
            {hello}, {shop.owner_name.split(" ")[0]}
          </h1>
        </div>
        {fest && (
          <span className="paper inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-bold">
            🪔 <span className="max-w-[9rem] truncate">{fest.name.split(" / ")[0]}</span>
            <span className="font-semibold text-brand">{fest.days_away}d</span>
          </span>
        )}
      </div>

      {/* Hero: the day's khata page */}
      <section className="rise khata overflow-hidden rounded-md p-5" style={{ ["--d" as string]: "40ms" }}>
        <div className="mono flex items-center gap-2 text-[11px] font-bold text-brand">
          <span className={cn("h-2 w-2 bg-critical", m.value_at_risk > 0 && "pulse-dot")} />
          {t("moneyAtRisk", L)}
        </div>
        <div className="tabular mt-3 font-display text-[3.4rem] font-black leading-none tracking-[-0.04em]">
          <CountUp value={m.value_at_risk} prefix="₹" />
        </div>
        <p className="mt-3 max-w-[30ch] text-sm text-ink-2">
          {snap.expiring.length > 0
            ? `${tn(snap.expiring.length, "item", "items", L)} ${t("actBelow", L)}`
            : t("nothingExpiring", L)}
        </p>
      </section>

      {/* Neighbour market: right under the headline, it's the fastest way to turn dead stock into cash */}
      {market ? <MarketSpotlight market={market} L={L} /> : <MarketOff L={L} />}

      {/* Shelf check: one tap into each problem list */}
      <section className="rise" style={{ ["--d" as string]: "80ms" }}>
        <SectionTitle>{t("shelfCheck", L)}</SectionTitle>
        <div className="grid grid-cols-4 gap-2.5">
          <ShelfTile icon={PackageX} label={t("out", L)} value={m.out_count} tone="bg-critical-soft text-critical" href="/inventory?status=out" />
          <ShelfTile icon={Flame} label={t("low", L)} value={m.low_count} tone="bg-warning-soft text-warning-text" href="/inventory?status=low" />
          <ShelfTile icon={Hourglass} label={t("expiringShort", L)} value={snap.expiring.length} tone="bg-series-2/15 text-[#c2551a]" href="/inventory?status=at_risk" />
          <ShelfTile icon={Turtle} label={t("slow", L)} value={inr(m.slow_stock_value)} tone="bg-surface-3 text-ink-2" href="/inventory?status=slow" />
        </div>
      </section>

      {/* Approved orders that may have arrived: one tap on the Orders page adds them to stock */}
      {toReceive.length > 0 && (
        <Link href="/orders#receive" className="rise lift flex items-center gap-3 paper rounded-md bg-good-soft p-4 transition-transform" style={{ ["--d" as string]: "90ms" }}>
          <span className="grid h-10 w-10 place-items-center rounded-md border-2 border-ink bg-white text-good-text">
            <PackageCheck className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-semibold">{tn(toReceive.length, "rc_bannerOne", "rc_bannerMany", L)}</span>
            <span className="block truncate text-sm text-ink-2">{t("rc_bannerSub", L)}</span>
          </span>
          <ArrowRight className="h-5 w-5 text-good-text" />
        </Link>
      )}

      {/* Drafts waiting */}
      {snap.pending.length > 0 && (
        <Link href="/orders" className="rise lift flex items-center gap-3 paper rounded-md bg-warning-soft p-4 transition-transform" style={{ ["--d" as string]: "100ms" }}>
          <span className="grid h-10 w-10 place-items-center rounded-md border-2 border-ink bg-white text-lg">🧾</span>
          <span className="min-w-0 flex-1">
            <span className="block font-semibold">{tn(snap.pending.length, "draftToApprove", "draftsToApprove", L)}</span>
            <span className="tabular block text-sm text-ink-2">{inr(pendingTotal)}</span>
          </span>
          <ArrowRight className="h-5 w-5 text-warning-text" />
        </Link>
      )}

      {/* Act now: expiry carousel */}
      <section className="rise" style={{ ["--d" as string]: "120ms" }}>
        <SectionTitle right={snap.expiring.length > 0 && <span className="text-xs text-ink-3">{tn(snap.expiring.length, "item", "items", L)}</span>}>{t("expiring", L)}</SectionTitle>
        {snap.expiring.length === 0 ? (
          <Empty>{t("allClear", L)}</Empty>
        ) : (
          <div className="no-scrollbar -mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-1">
            {snap.expiring.slice(0, 8).map((e) => {
              const urgent = e.risk.days_to_expiry <= 7;
              return (
                <div key={e.risk.batch_id} className="paper w-[15rem] shrink-0 snap-start rounded-md p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className={cn("grid h-11 w-11 shrink-0 place-items-center rounded-md", urgent ? "bg-critical-soft text-critical" : "bg-warning-soft text-warning-text")}>
                      <div className="text-center leading-none">
                        <div className="tabular text-lg font-bold">{e.risk.expired ? "!" : e.risk.days_to_expiry}</div>
                        <div className="text-[9px] font-medium uppercase">{e.risk.expired ? t("expiredShort", L) : t("days", L)}</div>
                      </div>
                    </div>
                    <div className="tabular text-right">
                      <div className="text-lg font-semibold tracking-tight">{inr(e.risk.value_at_risk)}</div>
                      <div className="text-xs text-ink-3">{t("pcs", L, { n: e.risk.units_at_risk })}</div>
                    </div>
                  </div>
                  <div className="mt-3 line-clamp-1 font-medium">{e.sku.name}</div>
                  <div className={cn("mt-3 inline-flex border-[1.5px] border-ink px-2 py-1 text-xs font-bold", ACTION_STYLE[e.action.kind])} title={e.action.detail}>
                    {L === "hi" ? e.action.label_hi : e.action.label}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Budget */}
      <Card delay={140}>
        <BudgetMeter budget={snap.budget} pending={pendingTotal} lang={L} />
        <div className="mt-4 border-t-2 border-dashed border-line pt-4">
          <SalesMeter sales={sales} lang={L} />
        </div>
        <Link href="/khata" className="well mt-3 flex items-center gap-3 rounded-md px-3 py-2.5 transition-colors hover:bg-brand-soft">
          <BookOpen className="h-4 w-4 shrink-0 text-ink-2" />
          <span className="min-w-0 flex-1 truncate text-sm">
            <span className="font-semibold">{t("kh_dashCard", L)}</span>
            <span className="text-ink-2">
              {" · "}
              {snap.budget.credit_outstanding > 0 ? t("kh_dashSub", L, { x: inr(snap.budget.credit_outstanding) }) : t("kh_dashEmpty", L)}
            </span>
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
        </Link>
      </Card>

      {/* Running out */}
      <Card delay={160}>
        <SectionTitle right={<Link href="/inventory?status=out" className="text-xs font-medium text-brand">{t("all", L)}</Link>}>{t("runningLow", L)}</SectionTitle>
        {short.length === 0 ? (
          <Empty>{t("shelvesFull", L)}</Empty>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {short.slice(0, 8).map((r) => {
              const out = r.status === "out";
              const cover = Math.min(1, (Number.isFinite(r.stats.days_cover) ? r.stats.days_cover : 0) / 7);
              return (
                <div key={r.sku.id} className="well rounded-md p-3">
                  <div className="truncate text-sm font-medium">{r.sku.name}</div>
                  <div className="mt-2 flex items-center gap-2">
                    <div className="h-1 flex-1 overflow-hidden rounded-full bg-surface-3">
                      <div className={cn("bar-grow h-full rounded-full", out ? "bg-critical" : "bg-warning")} style={{ width: `${Math.max(4, cover * 100)}%` }} />
                    </div>
                    <span className={cn("tabular text-xs font-semibold", out ? "text-critical" : "text-warning-text")}>{out ? "0" : `~${Math.round(r.stats.stock)}`}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Suggested order */}
      <Card delay={160}>
        <SectionTitle icon={Sparkles}>{t("suggested", L)}</SectionTitle>
        {snap.plan.lines.length === 0 ? (
          <p className="text-ink-2">{snap.pending.length ? t("draftsCoverIt", L) : t("nothingNeeded", L)}</p>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5">
              {snap.plan.lines.slice(0, 6).map((l) => (
                <span key={l.sku_id} className="well rounded-md px-3 py-1 text-[13px] text-ink">
                  {l.name.split(" ").slice(0, 2).join(" ")} <span className="text-ink-3">×{l.qty}</span>
                </span>
              ))}
              {snap.plan.lines.length > 6 && <span className="rounded-md px-2 py-1 text-xs text-ink-3">{t("more", L, { n: snap.plan.lines.length - 6 })}</span>}
            </div>
            <p className="mt-3 text-xs text-ink-3">
              {tn(suppliers, "planFromOne", "planFromMany", L, { n: snap.plan.lines.length, s: suppliers })}
              {snap.plan.held_back.length > 0 && t("skipping", L, { n: snap.plan.held_back.length })}
            </p>
            <div className="mt-4 flex items-center gap-3 rounded-md border-2 border-ink bg-navy p-1.5 pl-5 shadow-[4px_4px_0_0_var(--brand)]">
              <div className="tabular min-w-0 flex-1 truncate text-xl font-semibold tracking-tight text-white">
                <CountUp value={snap.plan.total} prefix="₹" />
              </div>
              <CreateDraftButton label={t("createDraft", L)} variant="cta" />
            </div>
          </>
        )}
      </Card>

      {/* WhatsApp preview */}
      <Card delay={160} className="p-0">
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center gap-3 p-4">
            <span className="grid h-9 w-9 place-items-center rounded-md bg-[#25d366]/12">
              <MessageCircle className="h-4.5 w-4.5 text-[#128c4a]" />
            </span>
            <span className="flex-1 text-sm font-medium">{t("morningBrief", L)}</span>
            <ChevronDown className="h-4 w-4 text-ink-3 transition-transform duration-200 group-open:rotate-180" />
          </summary>
          <div className="px-4 pb-4">
            <div className="rounded-2xl rounded-tl-sm bg-[#dcf8c6] p-3 text-sm leading-relaxed whitespace-pre-wrap text-[#1f2c22] shadow-sm">{composeBrief(snap, "whatsapp", briefMarket(market)).replace(/\*/g, "")}</div>
          </div>
        </details>
      </Card>
    </div>
  );
}

function ShelfTile({ icon: Icon, label, value, tone, href }: { icon: React.ComponentType<{ className?: string }>; label: string; value: number | string; tone: string; href: string }) {
  return (
    <Link href={href} className="paper lift flex min-w-0 flex-col items-center rounded-md px-1 pb-2.5 pt-3 text-center transition-transform">
      <span className={cn("grid h-10 w-10 place-items-center rounded-md border-2 border-ink", tone)}>
        <Icon className="h-5 w-5" />
      </span>
      <span className="tabular mt-1.5 max-w-full truncate font-display text-xl font-black leading-tight">{typeof value === "number" ? <CountUp value={value} /> : value}</span>
      <span className="mono text-[9.5px] font-bold text-ink-2">{label}</span>
    </Link>
  );
}

const km = (d: number | null, L: Lang) => (d === null ? t("nearby", L) : d < 1 ? `${Math.round(d * 1000)} m` : `${d.toFixed(1)} km`);

function MarketSpotlight({ market, L }: { market: MarketView; L: Lang }) {
  const deals = market.recommendations.slice(0, 3);
  const saving = market.recommendations.reduce((x, r) => x + r.saving, 0);
  const requests = market.incoming.length;
  const sellable = market.suggestions.length;
  const shops = market.neighbours.length;
  return (
    <section className="rise paper overflow-hidden rounded-md" style={{ ["--d" as string]: "60ms" }}>
      <Link href="/market" className="flex items-center gap-3 bg-good-soft/70 px-4 py-3.5 transition-colors hover:bg-good-soft">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-md border-2 border-ink bg-brand text-brand-ink">
          <Handshake className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold tracking-tight">{t("neighbourMarket", L)}</span>
          <span className="block truncate text-xs text-ink-2">
            {tn(shops, "shopNearby", "shopsNearby", L)}
            {deals.length > 0 && ` · ${tn(market.recommendations.length, "dealForYou", "dealsForYou", L)}`}
          </span>
        </span>
        {saving > 0 ? (
          <span className="shrink-0 text-right">
            <span className="block text-[11px] text-ink-3">{t("saveUpTo", L)}</span>
            <span className="tabular block text-lg font-semibold leading-tight tracking-tight text-good-text">{inr(saving)}</span>
          </span>
        ) : (
          <ArrowRight className="h-4 w-4 shrink-0 text-ink-3" />
        )}
      </Link>

      {requests > 0 && (
        <Link href="/market" className="flex items-center gap-2.5 border-t border-line bg-warning-soft/60 px-4 py-2.5 text-sm transition-colors hover:bg-warning-soft">
          <span className="tabular grid h-5 min-w-5 place-items-center rounded-full bg-critical px-1.5 text-[11px] font-semibold text-white">{requests}</span>
          <span className="min-w-0 flex-1 truncate font-medium">
            {t(requests === 1 ? "shopWants" : "shopsWant", L)}
          </span>
          <span className="shrink-0 text-xs font-semibold text-warning-text">{t("reply", L)}</span>
        </Link>
      )}

      {deals.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {deals.map((r) => (
            <li key={r.listing.id}>
              <Link href="/market" className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-2 active:bg-surface-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{r.listing.name}</span>
                  <span className="block truncate text-xs text-ink-3">
                    {r.seller_name} · {km(r.distance_km, L)}
                  </span>
                </span>
                <span className="tabular shrink-0 text-right">
                  <span className="block text-sm font-semibold">{inr(r.listing.unit_price, { decimals: 2 })}</span>
                  <span className="block text-xs font-medium text-good-text">−{r.pct_off}%</span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
              </Link>
            </li>
          ))}
        </ul>
      )}

      {sellable > 0 && (
        <Link href="/market" className="flex items-center gap-2.5 border-t border-line px-4 py-3 text-sm transition-colors hover:bg-surface-2">
          <Tag className="h-4 w-4 shrink-0 text-brand" />
          <span className="min-w-0 flex-1 truncate text-ink-2">{tn(sellable, "sellSlowOne", "sellSlowMany", L)}</span>
          <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
        </Link>
      )}

      {deals.length === 0 && requests === 0 && sellable === 0 && <p className="border-t border-line px-4 py-3 text-sm text-ink-3">{t("noDeals", L)}</p>}
    </section>
  );
}

function MarketOff({ L }: { L: Lang }) {
  return (
    <Link href="/settings" className="rise paper lift flex items-center gap-3 rounded-md p-4 transition-transform" style={{ ["--d" as string]: "60ms" }}>
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-md bg-good-soft text-good-text">
        <Handshake className="h-5 w-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-semibold tracking-tight">{t("marketOffTitle", L)}</span>
        <span className="block text-xs text-ink-3">{t("marketOffBody", L)}</span>
      </span>
      <ArrowRight className="h-4 w-4 shrink-0 text-ink-3" />
    </Link>
  );
}
