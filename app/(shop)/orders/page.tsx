import { ArrowRightLeft, CheckCheck, History, Users } from "lucide-react";
import { locale } from "@/lib/lang";
import Link from "next/link";
import { CreateDraftButton } from "@/components/actions";
import { DirectionsButton } from "@/components/directions";
import { TransportButton } from "@/components/transport";
import { CountUp } from "@/components/count-up";
import { ItemPickerButton } from "@/components/item-picker";
import { OrderCard } from "@/components/order-card";
import { ReceiveCard } from "@/components/receive-card";
import { CloseJoint, JoinItem, ShareJoint } from "@/components/share-joint";
import { Badge, Card, Empty, SectionTitle } from "@/components/ui";
import { findJointOpportunities, findTransferOffers, nearbySnapshots } from "@/lib/cluster";
import { getStore } from "@/lib/db";
import { t, type Key } from "@/lib/i18n";
import { jointFor, jointTotals } from "@/lib/joint";
import { awaitingReceipt } from "@/lib/orders";
import { requireShop } from "@/lib/session";
import { isMarketOrder } from "@/lib/types";
import { inr } from "@/lib/util";

export default async function OrdersPage() {
  const shop = await requireShop();
  const snaps = await nearbySnapshots(getStore(), shop);
  const snap = snaps.find((s) => s.shop.id === shop.id);
  if (!snap) return null;

  const lines = snap.pending.flatMap((o) => o.items.map((i) => ({ sku_id: i.sku_id, name: i.name, qty: i.qty, unit_cost: i.unit_cost, distributor_name: o.distributor_name })));
  const joint = shop.open_to_joint_orders ? findJointOpportunities(snap, snaps, lines) : [];
  const transfers = shop.open_to_joint_orders ? findTransferOffers(snap, snaps) : [];
  const { incoming, mine } = shop.open_to_joint_orders ? await jointFor(getStore(), shop) : { incoming: [], mine: null };
  const usualQty = (skuId: string) =>
    Math.max(snap.plan.lines.find((l) => l.sku_id === skuId)?.qty ?? 0, snap.pending.flatMap((o) => o.items).filter((i) => i.sku_id === skuId).reduce((s, i) => s + i.qty, 0));
  const openTill = (iso: string) => new Date(iso).toLocaleString(locale(L), { timeZone: "Asia/Kolkata", weekday: "short", hour: "numeric", minute: "2-digit" });
  const toReceive = awaitingReceipt(snap.orders, snap.now);
  const history = snap.orders.filter((o) => o.status !== "pending_approval").slice(0, 15);
  // Market orders link to the deal, which names the seller to get directions to.
  const dealById = new Map(history.some(isMarketOrder) ? (await getStore().listDeals(shop.id)).map((d) => [d.id, d]) : []);
  const dealOf = (note: string | null) => dealById.get((note ?? "").replace(/^market:/, ""));
  const sellerOf = (note: string | null) => dealOf(note)?.seller_shop_id;
  const pendingTotal = snap.pending.reduce((s, o) => s + o.total, 0);
  const saving = joint.reduce((s, j) => s + j.est_saving, 0);
  const L = shop.language;
  // Same figure as the dashboard meter: what's left once the waiting drafts are approved.
  const leftAfterDrafts = Math.max(0, snap.budget.available - pendingTotal);

  return (
    <div className="space-y-4">
      <div className="rise flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t("ordersTitle", L)}</h1>
          {snap.pending.length > 0 && <p className="tabular text-sm text-ink-3">{t("toApprove", L, { n: snap.pending.length, x: inr(pendingTotal) })}</p>}
        </div>
        <div className="flex items-end gap-3">
          <ItemPickerButton mode="order" lang={L} suppliers={snap.distributors.map((d) => ({ id: d.id, name: d.name }))} />
          <div className="text-right">
            <div className="text-xs text-ink-3">
              {t("budgetLeft", L)}
              {snap.pending.length > 0 && ` (${t("afterDrafts", L)})`}
            </div>
            <div className="tabular text-lg font-semibold text-brand">
              <CountUp value={leftAfterDrafts} prefix="₹" />
            </div>
          </div>
        </div>
      </div>

      {toReceive.length > 0 && (
        <div id="receive" className="scroll-mt-20 space-y-3">
          {toReceive.map((o, i) => (
            <div key={o.id} className="rise" style={{ ["--d" as string]: `${40 + i * 50}ms` }}>
              <ReceiveCard
                order={o}
                lang={L}
                approvedOn={new Date(o.decided_at ?? o.created_at).toLocaleDateString(locale(L), { timeZone: "Asia/Kolkata", day: "numeric", month: "short" })}
              />
            </div>
          ))}
        </div>
      )}

      {snap.pending.length === 0 ? (
        <Card delay={60} className="space-y-3 text-center">
          <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-good-soft">
            <CheckCheck className="h-7 w-7 text-good-text" />
          </div>
          <p className="text-ink-2">{t("nothingWaiting", L)}</p>
          {snap.plan.lines.length > 0 && <CreateDraftButton label={t("draftSuggested", L, { x: inr(snap.plan.total) })} />}
        </Card>
      ) : (
        <div className="space-y-3">
          {snap.pending.map((o, i) => (
            <div key={o.id} className="rise" style={{ ["--d" as string]: `${60 + i * 50}ms` }}>
              <OrderCard order={o} lang={L} />
            </div>
          ))}
        </div>
      )}

      {joint.length > 0 && (
        <Card delay={200}>
          <SectionTitle icon={Users} right={<Badge tone="good">{t("saveX", L, { x: inr(saving) })}</Badge>}>
            {t("buyWithNeighbours", L)}
          </SectionTitle>
          <ul className="space-y-2">
            {joint.slice(0, 6).map((j) => (
              <li key={j.sku_id} className="flex items-center gap-3 rounded-2xl bg-surface-2 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{j.name}</div>
                  <div className="truncate text-xs text-ink-3">
                    {j.my_qty} + {j.neighbours.map((n) => n.qty).join(" + ")} = {t("pcs", L, { n: j.combined_qty })} · {t("shopsN", L, { n: j.neighbours.length + 1 })}
                  </div>
                </div>
                <span className="tabular shrink-0 text-sm font-semibold text-good-text">−{inr(j.est_saving)}</span>
              </li>
            ))}
          </ul>
          <ShareJoint shopName={shop.name} lines={joint.slice(0, 6).map((j) => ({ name: j.name, combined_qty: j.combined_qty }))} lang={L} resend={!!mine} />
        </Card>
      )}

      {mine &&
        (() => {
          const tot = jointTotals(mine);
          return (
            <Card delay={210}>
              <SectionTitle icon={Users} right={<Badge tone={tot.shopsJoined ? "good" : "neutral"}>{t("jo_joined", L, { n: tot.shopsJoined })}</Badge>}>
                {t("jo_mineTitle", L)}
              </SectionTitle>
              <p className="-mt-1 mb-2 text-xs text-ink-3">{t("jo_openTill", L, { t: openTill(mine.expires_at) })}</p>
              {tot.shopsJoined === 0 && <p className="mb-2 text-sm text-ink-2">{t("jo_noneYet", L)}</p>}
              <ul className="space-y-2">
                {tot.items.map((it) => (
                  <li key={it.sku_id} className="rounded-2xl bg-surface-2 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate text-sm font-medium">{it.name}</span>
                      <span className="tabular shrink-0 text-sm font-semibold">{t("pcs", L, { n: it.combined_qty })}</span>
                    </div>
                    <div className="tabular truncate text-xs text-ink-3">
                      {[t("jo_you", L, { n: it.qty }), ...it.pledges.map((p) => `${p.shop_name} ${p.qty}`)].join(" + ")} · {inr(it.combined_value)}
                      {it.rate > 0 && ` · ${t("jo_bulk", L, { r: Math.round(it.rate * 1000) / 10 })}`}
                    </div>
                  </li>
                ))}
              </ul>
              <CloseJoint id={mine.id} lang={L} />
            </Card>
          );
        })()}

      {incoming.map((p) => {
        const tot = jointTotals(p);
        return (
          <Card key={p.id} delay={220}>
            <SectionTitle icon={Users} right={<span className="text-xs text-ink-3">{t("jo_openTill", L, { t: openTill(p.expires_at) })}</span>}>
              {t("jo_incomingTitle", L)}
            </SectionTitle>
            <p className="-mt-1 mb-2 text-sm text-ink-2">{t("jo_incomingSub", L, { s: p.shop_name })}</p>
            <ul className="space-y-2">
              {tot.items.map((it) => {
                const mineQty = it.pledges.find((x) => x.shop_id === shop.id)?.qty ?? 0;
                return (
                  <li key={it.sku_id} className="rounded-2xl bg-surface-2 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate text-sm font-medium">{it.name}</span>
                      <span className="tabular shrink-0 text-xs text-ink-3">{inr(it.unit_cost)}/pc</span>
                    </div>
                    <div className="tabular truncate text-xs text-ink-3">{t("jo_theyOrder", L, { s: p.shop_name, n: it.qty, t: t("pcs", L, { n: it.combined_qty }) })}</div>
                    <JoinItem id={p.id} skuId={it.sku_id} initial={usualQty(it.sku_id)} mine={mineQty} lang={L} />
                  </li>
                );
              })}
            </ul>
          </Card>
        );
      })}

      {transfers.length > 0 && (
        <Card delay={240}>
          <SectionTitle
            icon={ArrowRightLeft}
            right={
              <Link href="/market" className="text-xs font-medium text-brand">
                {t("listOnMarket", L)}
              </Link>
            }
          >
            {t("passOn", L)}
          </SectionTitle>
          <ul className="space-y-2">
            {transfers.slice(0, 5).map((tr) => (
              <li key={tr.sku_id + tr.to_shop} className="flex items-center gap-3 rounded-2xl bg-surface-2 px-3 py-2.5 text-sm">
                <span className="tabular grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-brand-soft font-semibold text-brand">{tr.units}</span>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{tr.name}</div>
                  <div className="truncate text-xs text-ink-3">→ {tr.to_shop}</div>
                </div>
                <span className="shrink-0 text-xs text-ink-3">{t("daysLeft", L, { n: tr.days_to_expiry })}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card delay={280}>
        <SectionTitle icon={History}>{t("history", L)}</SectionTitle>
        {history.length === 0 ? (
          <Empty>{t("noOrders", L)}</Empty>
        ) : (
          <ul className="space-y-1">
            {history.map((o) => (
              <li key={o.id} className="flex items-center justify-between gap-3 rounded-xl px-1 py-2">
                <div className="min-w-0">
                  <div className="truncate text-sm">{o.distributor_name.split(" (")[0]}</div>
                  <div className="text-xs text-ink-3">
                    {new Date(o.decided_at ?? o.created_at).toLocaleDateString(locale(L), { timeZone: "Asia/Kolkata", day: "numeric", month: "short" })} ·{" "}
                    {o.items.length === 1 ? t("item", L) : t("items", L, { n: o.items.length })}
                  </div>
                  {isMarketOrder(o) && sellerOf(o.note) && (
                    <div className="-ml-2.5 flex flex-wrap">
                      <DirectionsButton shopId={sellerOf(o.note)!} shopName={o.distributor_name.replace(/^Neighbour: /, "")} label={t("directionsPickup", L)} />
                      <TransportButton dealId={dealOf(o.note)!.id} accepted booked={dealOf(o.note)!.transport} lang={L} />
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="tabular text-sm">{inr(o.total)}</span>
                  <Badge tone={o.status === "approved" ? "good" : "neutral"}>{t(`status_${o.status}` as Key, L)}</Badge>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
