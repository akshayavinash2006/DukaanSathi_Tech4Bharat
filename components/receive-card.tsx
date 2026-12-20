"use client";

import { Check, Loader2, Minus, PackageCheck, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { t } from "@/lib/i18n";
import type { Lang, Order } from "@/lib/types";
import { cn } from "@/lib/util";
import { api } from "./actions";
import { btn } from "./ui";

/** "Did this order arrive?": one tap adds what came to stock, with − / + for short or extra deliveries. */
export function ReceiveCard({ order, approvedOn, lang: L = "en" }: { order: Order; approvedOn: string; lang?: Lang }) {
  const router = useRouter();
  const [qty, setQty] = useState<Record<string, number>>(Object.fromEntries(order.items.map((i) => [i.sku_id, i.qty])));
  const [busy, setBusy] = useState<"receive" | "skip" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const units = order.items.reduce((n, i) => n + (qty[i.sku_id] ?? 0), 0);
  const bump = (id: string, d: number) => setQty((q) => ({ ...q, [id]: Math.max(0, (q[id] ?? 0) + d) }));

  async function act(kind: "receive" | "skip") {
    setBusy(kind);
    setError(null);
    try {
      const res = await api<{ units: number }>(`/api/orders/${order.id}`, {
        method: "PATCH",
        body: kind === "receive" ? { action: "receive", items: order.items.map((i) => ({ sku_id: i.sku_id, qty: qty[i.sku_id] ?? 0 })) } : { action: "skip_receive" },
      });
      setDone(kind === "receive" && res.units > 0 ? t("rc_added", L, { n: res.units }) : t("rc_skipped", L));
      setTimeout(() => router.refresh(), 900);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={cn("paper overflow-hidden rounded-md transition-opacity duration-300", done && "opacity-70")}>
      <div className="flex items-center gap-3 bg-good-soft/70 px-4 py-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-md border-2 border-ink bg-white text-good-text">
          <PackageCheck className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-semibold tracking-tight">{t("rc_title", L)}</div>
          <div className="truncate text-xs text-ink-2">{order.distributor_name.split(" (")[0]}</div>
        </div>
      </div>
      <p className="px-4 pt-3 text-xs text-ink-3">{t("rc_sub", L, { d: approvedOn })}</p>
      <ul className="space-y-0.5 px-2 pt-1">
        {order.items.map((i) => (
          <li key={i.sku_id} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-sm">
            <span className={cn("min-w-0 flex-1 truncate", (qty[i.sku_id] ?? 0) === 0 ? "text-ink-3 line-through" : "text-ink-2")}>{i.name}</span>
            <div className="flex shrink-0 items-center gap-1">
              <button aria-label={`${i.name} −1`} disabled={!!busy || !!done} className="grid h-8 w-8 place-items-center rounded-md bg-surface-3 disabled:opacity-50" onClick={() => bump(i.sku_id, -1)}>
                <Minus className="h-3.5 w-3.5" />
              </button>
              <span className="tabular w-10 text-center font-semibold">{qty[i.sku_id] ?? 0}</span>
              <button aria-label={`${i.name} +1`} disabled={!!busy || !!done} className="grid h-8 w-8 place-items-center rounded-md bg-surface-3 disabled:opacity-50" onClick={() => bump(i.sku_id, 1)}>
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div className="space-y-2 p-4 pt-3">
        {done ? (
          <div className="flex w-full items-center justify-center gap-2 rounded-md bg-good-soft py-3 text-sm font-semibold text-good-text">
            <Check className="h-4 w-4" /> {done}
          </div>
        ) : (
          <>
            <button className={btn.primary + " w-full"} disabled={!!busy || units === 0} onClick={() => act("receive")}>
              {busy === "receive" ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageCheck className="h-4 w-4" />} {t("rc_add", L, { n: units })}
            </button>
            <button className={btn.secondary + " w-full"} disabled={!!busy} onClick={() => act("skip")}>
              {busy === "skip" && <Loader2 className="h-4 w-4 animate-spin" />} {t("rc_skip", L)}
            </button>
            <p className="text-center text-[11px] text-ink-3">{t("rc_noScan", L)}</p>
          </>
        )}
        {error && <p className="text-sm text-critical">{error}</p>}
      </div>
    </div>
  );
}
