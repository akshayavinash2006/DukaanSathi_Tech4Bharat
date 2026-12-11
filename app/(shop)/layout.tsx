import { Handshake, Settings } from "lucide-react";
import Link from "next/link";
import { BottomNav } from "@/components/nav";
import { NoticeBanner } from "@/components/notice-banner";
import { getStore } from "@/lib/db";
import { t } from "@/lib/i18n";
import { needsNoticeConsent } from "@/lib/privacy";
import { requireShop } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function ShopLayout({ children }: { children: React.ReactNode }) {
  const shop = await requireShop();
  const store = getStore();
  const [orders, deals] = await Promise.all([store.listOrders(shop.id), store.listDeals(shop.id)]);
  const pending = orders.filter((o) => o.status === "pending_approval").length;
  const marketRequests = deals.filter((d) => d.seller_shop_id === shop.id && d.status === "requested").length;
  const L = shop.language;
  const initials = shop.name
    .split(" ")
    .slice(0, 2)
    .map((w) => w[0])
    .join("");
  return (
    <div className="min-h-dvh pb-28">
      <header className="sticky top-0 z-10 border-b-2 border-ink bg-bg" style={{ paddingTop: "env(safe-area-inset-top)" }}>
        <div className="mx-auto flex max-w-2xl items-center gap-3 px-4 py-3">
          <Link href="/dashboard" className="flex min-w-0 items-center gap-2.5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border-2 border-ink bg-brand font-display text-[14px] text-ink shadow-[3px_3px_0_0_var(--ink)]">{initials}</span>
            <span className="min-w-0">
              <span className="block truncate text-[15px] font-bold leading-tight tracking-tight">{shop.name}</span>
              <span className="mono block truncate text-[10px] leading-tight text-ink-3">{shop.locality}</span>
            </span>
          </Link>
          {shop.is_demo && <span className="ml-auto shrink-0 mono border-2 border-dashed border-ink px-1.5 py-0.5 text-[10px] font-bold text-ink">Demo</span>}
          <Link
            href="/market"
            aria-label={marketRequests ? `Neighbour market, ${marketRequests} requests waiting` : "Neighbour market"}
            className={`${shop.is_demo ? "" : "ml-auto"} btn-glow mono relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md pl-2.5 pr-3 text-[11px] font-bold transition-[background-color,transform]`}
          >
            <Handshake className="h-[18px] w-[18px]" />
            <span className="hidden min-[400px]:inline">Market</span>
            {marketRequests > 0 && (
              <span className="tabular absolute -right-1 -top-1 grid h-4 min-w-4 place-items-center border-2 border-ink bg-critical px-1 text-[10px] font-bold text-white">{marketRequests}</span>
            )}
          </Link>
          <Link
            href="/settings"
            aria-label={t("settings", L)}
            className={`paper grid h-9 w-9 place-items-center rounded-md text-ink transition-[color,transform,background-color] hover:bg-brand`}
          >
            <Settings className="h-[18px] w-[18px]" />
          </Link>
        </div>
      </header>
      <main className="mx-auto max-w-2xl px-4 pb-5 pt-2">
        {needsNoticeConsent(shop, true) && <NoticeBanner lang={L} />}
        {children}
      </main>
      <BottomNav labels={{ home: t("home", L), scan: t("scan", L), stock: t("stock", L), orders: t("orders", L), chat: t("chat", L) }} pending={pending} />
    </div>
  );
}
