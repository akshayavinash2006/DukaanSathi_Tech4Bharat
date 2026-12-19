"use client";

import { Check, Loader2, Minus, Plus, Send, Tag, Undo2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { t } from "@/lib/i18n";
import type { Lang } from "@/lib/types";
import { cn, inr } from "@/lib/util";
import { ApiError, api } from "./actions";
import { btn } from "./ui";

function isStale(e: unknown): boolean {
  return e instanceof ApiError && (e.code === "bad_transition" || e.code === "not_allowed");
}

function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
      // The page was out of date: the listing or deal is gone, changed, or belongs to a shop this
      // session no longer has open (demo reset, or a shop switch in another tab). Reload the data
      // so the stale row goes away instead of failing the same way on every click.
      if (isStale(e)) router.refresh();
    } finally {
      setBusy(null);
    }
  }
  return { busy, error, run };
}

/**
 * Quantity picker. The typed text is kept as-is while typing (so clearing the box to
 * type "30" doesn't snap back to 1) and is clamped to [min, max] on blur or Enter.
 */
function Stepper({ value, min = 1, max, onChange, L }: { value: number; min?: number; max: number; onChange: (n: number) => void; L: Lang }) {
  const [text, setText] = useState<string | null>(null);
  const clamp = (n: number) => Math.max(min, Math.min(max, n));
  const set = (n: number) => {
    setText(null);
    onChange(clamp(n));
  };
  const commit = () => {
    if (text !== null) set(Number(text) || min);
  };
  return (
    <div className="flex shrink-0 items-center gap-1">
      <button type="button" aria-label="less" className="grid h-8 w-8 place-items-center rounded-xl bg-surface-3 disabled:opacity-40" disabled={value <= min} onClick={() => set(value - 1)}>
        <Minus className="h-3.5 w-3.5" />
      </button>
      <input
        inputMode="numeric"
        aria-label={t("quantity", L)}
        className="tabular w-11 rounded-lg bg-transparent py-1 text-center font-semibold outline-none"
        value={text ?? value}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, "");
          setText(digits);
          // Keep the parent's total in step while typing, within range.
          if (digits) onChange(clamp(Number(digits)));
        }}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
      <button type="button" aria-label="more" className="grid h-8 w-8 place-items-center rounded-xl bg-surface-3 disabled:opacity-40" disabled={value >= max} onClick={() => set(value + 1)}>
        <Plus className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** Buyer: choose a quantity and send a request to the seller. */
export function RequestDeal({ listingId, suggested, max, unitPrice, lang: L = "en" }: { listingId: string; suggested: number; max: number; unitPrice: number; lang?: Lang }) {
  const [qty, setQty] = useState(Math.max(1, Math.min(suggested, max)));
  const { busy, error, run } = useAction();
  return (
    <div>
      <div className="flex items-center gap-2">
        <Stepper value={qty} max={max} onChange={setQty} L={L} />
        <button className={btn.primary + " tabular min-w-0 flex-1 whitespace-nowrap py-2.5"} disabled={!!busy} onClick={() => run("req", () => api("/api/market/deals", { body: { listing_id: listingId, qty } }))}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          {t("requestBtn", L, { x: inr(Math.round(qty * unitPrice)) })}
        </button>
      </div>
      {error && <p className="mt-2 text-sm text-critical">{error}</p>}
    </div>
  );
}

/** Seller: accept or decline. Buyer: cancel. Declining and cancelling ask first: they can't be undone. */
export function DealActions({ dealId, role, lang: L = "en" }: { dealId: string; role: "seller" | "buyer"; lang?: Lang }) {
  const { busy, error, run } = useAction();
  const [confirming, setConfirming] = useState(false);
  const act = (action: "accept" | "decline" | "cancel") => {
    setConfirming(false);
    return run(action, () => api(`/api/market/deals/${dealId}`, { method: "PATCH", body: { action } }));
  };
  const undoAction = role === "seller" ? "decline" : "cancel";
  return (
    <div>
      <div className="flex gap-2">
        {confirming ? (
          <>
            <span className="flex flex-1 items-center text-sm font-medium">{t(role === "seller" ? "declineConfirm" : "cancelRequestConfirm", L)}</span>
            <button className={btn.danger + " py-2.5"} disabled={!!busy} onClick={() => act(undoAction)}>
              {busy === undoAction && <Loader2 className="h-4 w-4 animate-spin" />} {t(role === "seller" ? "yesDecline" : "yesCancel", L)}
            </button>
            <button className={btn.secondary + " py-2.5"} disabled={!!busy} onClick={() => setConfirming(false)}>
              {t("keep", L)}
            </button>
          </>
        ) : role === "seller" ? (
          <>
            <button className={btn.primary + " flex-1 py-2.5"} disabled={!!busy} onClick={() => act("accept")}>
              {busy === "accept" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t("accept", L)}
            </button>
            <button className={btn.danger + " px-3.5 py-2.5"} disabled={!!busy} onClick={() => setConfirming(true)} aria-label={t("decline", L)}>
              <X className="h-4 w-4" />
            </button>
          </>
        ) : (
          <button className={btn.secondary + " w-full py-2.5"} disabled={!!busy} onClick={() => setConfirming(true)}>
            <Undo2 className="h-4 w-4" /> {t("cancelRequest", L)}
          </button>
        )}
      </div>
      {error && <p className="mt-2 text-sm text-critical">{error}</p>}
    </div>
  );
}

/** Seller: publish a suggestion (quantity and price editable). */
export function PublishListing({ skuId, qty: initialQty, maxQty, unitPrice, unitCost, lang: L = "en" }: { skuId: string; qty: number; maxQty: number; unitPrice: number; unitCost: number; lang?: Lang }) {
  const [qty, setQty] = useState(initialQty);
  const [price, setPrice] = useState(String(unitPrice));
  const { busy, error, run } = useAction();
  const p = Number(price);
  const off = unitCost > 0 && p > 0 ? Math.round((1 - p / unitCost) * 100) : 0;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <Stepper value={qty} max={maxQty} onChange={setQty} L={L} />
        <label className="flex min-w-0 flex-1 items-center gap-1 rounded-xl bg-surface-3 px-2.5 py-1.5 text-sm">
          <span className="text-ink-3">₹</span>
          <input inputMode="decimal" aria-label={t("pricePerUnit", L)} className="tabular w-full min-w-0 bg-transparent font-semibold outline-none" value={price} onChange={(e) => setPrice(e.target.value.replace(/[^\d.]/g, ""))} />
          <span className={cn("shrink-0 text-xs", off > 0 ? "text-good-text" : "text-ink-3")}>{off > 0 ? `−${off}%` : t("perUnit", L)}</span>
        </label>
        <button className={btn.primary + " w-full py-2.5 sm:w-auto"} disabled={!!busy || !(p > 0)} onClick={() => run("pub", () => api("/api/market/listings", { body: { sku_id: skuId, qty, unit_price: p } }))}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Tag className="h-4 w-4" />} {t("listBtn", L, { n: qty, x: inr(Math.round(qty * (p || 0))) })}
        </button>
      </div>
      {error && <p className="mt-2 text-sm text-critical">{error}</p>}
    </div>
  );
}

/** Seller: take a listing down. */
export function WithdrawListing({ listingId, lang: L = "en" }: { listingId: string; lang?: Lang }) {
  const { busy, error, run } = useAction();
  return (
    <span className="inline-flex flex-col items-end">
      <button className={btn.ghost + " text-xs"} disabled={!!busy} onClick={() => run("w", () => api(`/api/market/listings/${listingId}`, { method: "PATCH", body: { action: "withdraw" } }))}>
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />} {t("withdraw", L)}
      </button>
      {error && <span className="text-xs text-critical">{error}</span>}
    </span>
  );
}
