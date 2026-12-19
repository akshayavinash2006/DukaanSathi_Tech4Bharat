import { ArrowDownLeft, ArrowUpRight, History, Wallet, MapPin, PackageOpen, Sparkles, Store as StoreIcon, Tag } from "lucide-react";
import Link from "next/link";
import { DirectionsButton } from "@/components/directions";
import { DealActions, PublishListing, RequestDeal, WithdrawListing } from "@/components/market";
import { TransportButton } from "@/components/transport";
import { ItemPickerButton } from "@/components/item-picker";
import { Badge, Card, Empty, SectionTitle } from "@/components/ui";
import { getStore } from "@/lib/db";
import { t, tn, type Key } from "@/lib/i18n";
import { loadMarket } from "@/lib/marketplace";
import { openOrders, paymentChips, type PaymentChip } from "@/lib/payments";
import { requireShop } from "@/lib/session";
import type { Lang, MarketDeal } from "@/lib/types";
import { inr } from "@/lib/util";
import { shortCode } from "@/lib/wa-reply";

const km = (d: number | null, L: Lang) => (d === null ? t("sameArea", L) : d < 1 ? `${Math.round(d * 1000)} m` : `${d.toFixed(1)} km`);
const expiryText = (d: number | null, L: Lang) => (d === null ? null : t(d <= 7 ? "dToExpiry" : "expInD", L, { n: d }));

export default async function MarketPage() {
  const shop = await requireShop();
  const m = await loadMarket(getStore(), shop);
  if (!m) return null;
  const name = (id: string) => m.shopNames.get(id) ?? "A shop";
  const open = await openOrders(getStore(), shop.id);
  const chips = await paymentChips(getStore(), { kind: "shop", id: shop.id }, [...open, ...m.outgoing, ...m.pastDeals].map((d) => d.id));
  const saving = m.recommendations.reduce((s, r) => s + r.saving, 0);
  const recommendedIds = new Set(m.recommendations.map((r) => r.listing.id));
  const asked = new Set(m.outgoing.map((d) => d.listing_id));
  const others = m.listings.filter((l) => !recommendedIds.has(l.id) && !asked.has(l.id));
  const myActive = m.myListings.filter((l) => l.status === "active");
  const L = shop.language;
  const hi = L === "hi";

  // Shown even with the market off: money already owed doesn't go away.
  const unsettled = open.length > 0 && (
    <Card>
      <SectionTitle icon={Wallet}>{t("pay_openOrders", L)}</SectionTitle>
      <ul className="space-y-2">
        {open.map((d) => (
          <li key={d.id} className="space-y-2 rounded-2xl bg-surface-2 p-3">
            <DealLine deal={d} who={d.buyer_shop_id === shop.id ? t("fromShop", L, { x: name(d.seller_shop_id) }) : t("toX", L, { x: name(d.buyer_shop_id) })} L={L} />
            <PayLink dealId={d.id} chips={chips.get(d.id)} L={L} />
          </li>
        ))}
      </ul>
    </Card>
  );

  if (!shop.open_to_joint_orders) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">{t("marketTitle", L)}</h1>
        {unsettled}
        <Card className="space-y-3 text-center">
          <p className="text-ink-2">{t("marketOff", L)}</p>
          <Link href="/settings" className="text-sm font-semibold text-brand">
            {t("openSettings", L)}
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rise flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{t("marketTitle", L)}</h1>
          <p className="flex items-center gap-1 text-sm text-ink-3">
            <MapPin className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {shop.lat !== null
                ? tn(m.neighbours.length, "shopWithin", "shopsWithin", L, { r: shop.market_radius_km })
                : tn(m.neighbours.length, "shopInArea", "shopsInArea", L)}
            </span>
          </p>
        </div>
        <div className="flex shrink-0 items-end gap-3">
          <ItemPickerButton mode="market" lang={L} stockItems={m.sellable} />
          {saving > 0 && (
            <div className="shrink-0 text-right">
              <div className="text-xs text-ink-3">{t("youCouldSave", L)}</div>
              <div className="tabular text-lg font-semibold text-good-text">{inr(saving)}</div>
            </div>
          )}
        </div>
      </div>

      {unsettled}

      {m.incoming.length > 0 && (
        <Card delay={40}>
          <SectionTitle icon={ArrowDownLeft} right={<Badge tone="warning">{t("waitingN", L, { n: m.incoming.length })}</Badge>}>
            {t("requestsForStock", L)}
          </SectionTitle>
          <ul className="space-y-2">
            {m.incoming.map((d) => (
              <li key={d.id} className="space-y-2.5 rounded-2xl bg-surface-2 p-3">
                <DealLine deal={d} who={t("wants", L, { x: name(d.buyer_shop_id) })} L={L} />
                <div className="-ml-2 flex flex-wrap">
                  <DirectionsButton shopId={d.buyer_shop_id} shopName={name(d.buyer_shop_id)} label={t("directions", L)} />
                  <TransportButton dealId={d.id} lang={L} />
                </div>
                <DealActions dealId={d.id} role="seller" lang={L} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card delay={80}>
        <SectionTitle icon={Sparkles} right={m.recommendations.length > 0 && <Badge tone="good">{t("saveX", L, { x: inr(saving) })}</Badge>}>
          {t("dealsForYouTitle", L)}
        </SectionTitle>
        {m.recommendations.length === 0 ? (
          <Empty>{t(m.neighbours.length ? "noDealsInTime" : "noShopsNearby", L)}</Empty>
        ) : (
          <ul className="space-y-2">
            {m.recommendations.slice(0, 8).map((r) => (
              <li key={r.listing.id} className="space-y-2.5 rounded-2xl bg-surface-2 p-3">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{r.listing.name}</span>
                      <Code id={r.listing.id} L={L} />
                    </div>
                    <div className="truncate text-xs text-ink-3">
                      {r.seller_name} · {km(r.distance_km, L)}
                      {expiryText(r.days_to_expiry, L) && ` · ${expiryText(r.days_to_expiry, L)}`}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="tabular font-semibold">
                      {inr(r.listing.unit_price, { decimals: 2 })}
                      <span className="ml-1 text-xs font-normal text-ink-3 line-through">{inr(r.my_unit_cost, { decimals: 2 })}</span>
                    </div>
                    <div className="text-xs font-medium text-good-text">{t("pctSave", L, { p: r.pct_off, x: inr(r.saving) })}</div>
                    {r.delivery_est !== null && <div className="text-[11px] text-ink-3">{t("afterDelivery", L, { x: inr(r.delivery_est) })}</div>}
                  </div>
                </div>
                <div className="space-y-1">
                  <p className="max-w-[65ch] text-xs leading-relaxed text-ink-2">{hi ? r.why_hi : r.why}</p>
                  <div className="-ml-2.5 flex flex-wrap">
                    <DirectionsButton shopId={r.listing.seller_shop_id} shopName={r.seller_name} label={t("directions", L)} />
                    <TransportButton listingId={r.listing.id} qty={r.suggested_qty} lang={L} />
                  </div>
                </div>
                <RequestDeal listingId={r.listing.id} suggested={r.suggested_qty} max={r.listing.qty_available} unitPrice={r.listing.unit_price} lang={L} />
              </li>
            ))}
          </ul>
        )}
      </Card>

      {m.outgoing.length > 0 && (
        <Card delay={120}>
          <SectionTitle icon={ArrowUpRight}>{t("yourRequests", L)}</SectionTitle>
          <ul className="space-y-2">
            {m.outgoing.map((d) => (
              <li key={d.id} className="space-y-2.5 rounded-2xl bg-surface-2 p-3">
                <DealLine deal={d} who={t("fromShop", L, { x: name(d.seller_shop_id) })} L={L} />
                <div className="-ml-2 flex flex-wrap">
                  <DirectionsButton shopId={d.seller_shop_id} shopName={name(d.seller_shop_id)} label={t("directions", L)} />
                  <TransportButton dealId={d.id} lang={L} />
                </div>
                <PayLink dealId={d.id} chips={chips.get(d.id)} L={L} />
                <DealActions dealId={d.id} role="buyer" lang={L} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card delay={160}>
        <SectionTitle icon={Tag}>{t("sellSpare", L)}</SectionTitle>
        {m.suggestions.length === 0 ? (
          <Empty>{t("nothingStuck", L)}</Empty>
        ) : (
          <ul className="space-y-2">
            {m.suggestions.slice(0, 6).map((s) => {
              const stock = Math.max(s.qty, Math.floor(m.me.inventory.find((r) => r.sku.id === s.sku_id)?.stats.stock ?? s.qty));
              return (
                <li key={s.sku_id} className="space-y-2.5 rounded-2xl bg-surface-2 p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{s.name}</div>
                      <div className="text-xs text-ink-3">{hi ? s.why_hi : s.why}</div>
                    </div>
                    <Badge tone={s.reason === "near_expiry" ? "warning" : "neutral"}>{t(`reason_${s.reason}` as Key, L)}</Badge>
                  </div>
                  <p className="text-xs text-ink-2">
                    {s.likely_buyers.length
                      ? tn(s.likely_buyers.length, "oneSellsFaster", "manySellFaster", L, {
                          x: s.likely_buyers
                            .slice(0, 2)
                            .map((b) => `${b.shop_name} (${km(b.distance_km, L)})`)
                            .join(", "),
                        })
                      : t("noneFaster", L)}
                  </p>
                  <PublishListing skuId={s.sku_id} qty={s.qty} maxQty={stock} unitPrice={s.unit_price} unitCost={s.unit_cost} lang={L} />
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {myActive.length > 0 && (
        <Card delay={200}>
          <SectionTitle icon={StoreIcon}>{t("yourListings", L)}</SectionTitle>
          <ul className="space-y-1">
            {myActive.map((l) => (
              <li key={l.id} className="flex items-center gap-3 rounded-xl px-1 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{l.name}</span>
                    <Code id={l.id} L={L} />
                  </div>
                  <div className="tabular text-xs text-ink-3">
                    {t("leftEach", L, { n: l.qty_available, x: inr(l.unit_price, { decimals: 2 }) })}
                    {l.expiry_date && ` · ${t("expOn", L, { d: l.expiry_date })}`}
                  </div>
                </div>
                <WithdrawListing listingId={l.id} lang={L} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      {others.length > 0 && (
        <Card delay={240}>
          <details>
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[15px] font-semibold">
              <span className="flex items-center gap-2">
                <PackageOpen className="h-4 w-4 text-ink-3" /> {t("allListings", L)}
              </span>
              <span className="text-xs font-normal text-ink-3">{t("nMore", L, { n: others.length })}</span>
            </summary>
            <ul className="mt-3 space-y-2">
              {others.map((l) => (
                <li key={l.id} className="space-y-2.5 rounded-2xl bg-surface-2 p-3">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium">{l.name}</span>
                        <Code id={l.id} L={L} />
                      </div>
                      <div className="truncate text-xs text-ink-3">
                        {l.seller_name} · {km(l.distance_km, L)} · {t("available", L, { n: l.qty_available })}
                        {l.expiry_date && ` · ${t("expOn", L, { d: l.expiry_date })}`}
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="tabular text-sm font-semibold">{inr(l.unit_price, { decimals: 2 })}</div>
                      <div className="-mr-2 flex flex-wrap justify-end">
                        <DirectionsButton shopId={l.seller_shop_id} shopName={l.seller_name} label={t("directions", L)} />
                        <TransportButton listingId={l.id} qty={1} lang={L} />
                      </div>
                    </div>
                  </div>
                  <RequestDeal listingId={l.id} suggested={1} max={l.qty_available} unitPrice={l.unit_price} lang={L} />
                </li>
              ))}
            </ul>
          </details>
        </Card>
      )}

      {m.pastDeals.length > 0 && (
        <Card delay={280}>
          <SectionTitle icon={History}>{t("pastDeals", L)}</SectionTitle>
          <ul className="space-y-1">
            {m.pastDeals.map((d) => {
              const bought = d.buyer_shop_id === shop.id;
              return (
                <li key={d.id} className="flex items-center justify-between gap-3 rounded-xl px-1 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm">{t(bought ? "boughtX" : "soldX", L, { q: d.qty, x: d.name })}</span>
                      <Code id={d.id} L={L} />
                    </div>
                    <div className="truncate text-xs text-ink-3">{t(bought ? "fromX" : "toX", L, { x: name(bought ? d.seller_shop_id : d.buyer_shop_id) })}</div>
                    {d.status === "accepted" && (
                      <div className="-ml-2.5 flex flex-wrap">
                        <DirectionsButton shopId={bought ? d.seller_shop_id : d.buyer_shop_id} shopName={name(bought ? d.seller_shop_id : d.buyer_shop_id)} label={t(bought ? "directionsPickup" : "directions", L)} />
                        <TransportButton dealId={d.id} accepted booked={d.transport} lang={L} />
                      </div>
                    )}
                    {d.status === "accepted" && <PayLink dealId={d.id} chips={chips.get(d.id)} L={L} />}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="tabular text-sm">{inr(d.total)}</span>
                    <Badge tone={d.status === "accepted" ? "good" : "neutral"}>{t(`deal_${d.status}` as Key, L)}</Badge>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </div>
  );
}

function DealLine({ deal, who, L }: { deal: MarketDeal; who: string; L: Lang }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">
            {deal.qty} × {deal.name}
          </span>
          <Code id={deal.id} L={L} />
        </div>
        <div className="truncate text-xs text-ink-3">
          {who} · {t("each", L, { x: inr(deal.unit_price, { decimals: 2 }) })}
        </div>
      </div>
      <div className="tabular shrink-0 font-semibold">{inr(deal.total)}</div>
    </div>
  );
}

/** Each payment's status (and UTR once given), linking to the order page to pay or confirm. */
function PayLink({ dealId, chips, L }: { dealId: string; chips: PaymentChip[] | undefined; L: Lang }) {
  if (!chips?.length) return <p className="text-xs text-ink-3">{t("pay_old", L)}</p>;
  return (
    <Link href={`/market/deals/${dealId}`} className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-brand">
      <Wallet className="h-3.5 w-3.5" /> {t("pay_open_order", L)}
      {chips.map((c) => (
        <Badge key={c.id} tone={c.status === "confirmed" ? "good" : c.status === "claimed" ? "warning" : c.status === "pending" ? "critical" : "neutral"}>
          {t(c.kind === "goods" ? "pay_goods" : "pay_delivery", L)}: {t(`pay_s_${c.status}` as Key, L)}
          {c.utr ? ` · ${c.utr}` : ""}
        </Badge>
      ))}
    </Link>
  );
}

/** The same short code the WhatsApp/Telegram bot uses, labelled so it doesn't read as stray text. */
function Code({ id, L }: { id: string; L: Lang }) {
  return (
    <span className="tabular shrink-0 rounded-md bg-surface-3 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-ink-3" title={t("waCodeTitle", L)}>
      {t("waCode", L, { c: shortCode(id) })}
    </span>
  );
}
