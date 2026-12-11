"use client";

import { AlertTriangle, Check, Copy, ExternalLink, Flag, Info, Loader2, Undo2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { t, type Key } from "@/lib/i18n";
import { REPORT_REASONS, type PaymentStatus, type ReportReason } from "@/lib/types";
import { inr } from "@/lib/util";
import { api } from "./actions";
import { Badge, Card, SectionTitle, btn, input } from "./ui";
import { UpiQr } from "./upi-qr";

import type { Lang } from "@/lib/types";

/** One payment as the viewer sees it. Everything comes from the server's stored payment. */
export interface PaymentPanel {
  id: string;
  kind: "goods" | "delivery";
  role: "payer" | "payee";
  status: PaymentStatus;
  amount: number;
  payee_name: string;
  payee_upi: string | null;
  payer_name: string;
  utr: string | null;
  disputed: boolean;
  can_pay: boolean;
  waiting_for: string | null;
  details_missing: boolean;
  upi_changed: boolean;
  rejected_utr: string | null;
  pay_uri: string | null;
  events: { at: string; from: PaymentStatus | null; to: PaymentStatus; who: string; utr: string | null; note: string | null }[];
}

const tone = (s: PaymentStatus) => (s === "confirmed" ? "good" : s === "claimed" ? "warning" : s === "pending" ? "critical" : "neutral");
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(key: string, fn: () => Promise<unknown>): Promise<boolean> {
    setBusy(key);
    setError(null);
    try {
      await fn();
      router.refresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  }
  return { busy, error, run };
}

export function DealPayments({ dealId, panels, canCancel, legacy, lang: L }: { dealId: string; panels: PaymentPanel[]; canCancel: boolean; legacy: boolean; lang: Lang }) {
  return (
    <div className="space-y-4">
      {legacy && <p className="text-sm text-ink-3">{t("pay_old", L)}</p>}
      {panels.map((p) => (
        <Panel key={p.id} p={p} L={L} />
      ))}
      {canCancel && <CancelOrder dealId={dealId} L={L} />}
      <p className="flex items-start gap-2 text-xs text-ink-3">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t("pay_disclaimer", L)}
      </p>
    </div>
  );
}

function Panel({ p, L }: { p: PaymentPanel; L: Lang }) {
  const { busy, error, run } = useAction();
  const [utr, setUtr] = useState(p.rejected_utr ?? "");
  const digits = utr.replace(/\s/g, "");
  return (
    <Card>
      <SectionTitle right={<Badge tone={tone(p.status)}>{t(`pay_s_${p.status}` as Key, L)}</Badge>}>
        {t(p.kind === "goods" ? "pay_goods" : "pay_delivery", L)} · {inr(p.amount, { decimals: 2 })}
      </SectionTitle>

      <div className="space-y-3 text-sm">
        {p.role === "payer" ? (
          <div>
            <div className="text-xs text-ink-3">{t("pay_to", L)}</div>
            <div className="font-semibold">{p.payee_name}</div>
            {p.details_missing ? (
              <div className="mt-2 border-2 border-ink bg-surface-2 p-3">
                <div className="font-bold">{t("pay_missing", L)}</div>
                <div className="text-xs text-ink-3">{t("pay_missingHint", L, { n: p.payee_name })}</div>
              </div>
            ) : (
              p.payee_upi && <UpiLine upi={p.payee_upi} L={L} />
            )}
          </div>
        ) : (
          <div>
            <div className="text-xs text-ink-3">{t("pay_from", L)}</div>
            <div className="font-semibold">{p.payer_name}</div>
          </div>
        )}

        {p.upi_changed && p.role === "payer" && p.status === "pending" && (
          <p className="flex items-start gap-2 border-2 border-ink bg-warning-soft p-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {t("pay_changed", L, { n: p.payee_name })}
          </p>
        )}
        {p.rejected_utr && (
          <p className="flex items-start gap-2 border-2 border-ink bg-warning-soft p-3 text-sm font-medium">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {t("pay_rejected", L, { n: p.payee_name, u: p.rejected_utr })}
          </p>
        )}
        {p.waiting_for && <p className="text-ink-2">{p.waiting_for}</p>}

        {p.can_pay && p.pay_uri && (
          <div className="space-y-3">
            <a href={p.pay_uri} className={btn.cta + " w-full"}>
              <ExternalLink className="h-4 w-4" /> {t("pay_open", L)} · {inr(p.amount, { decimals: 2 })}
            </a>
            <div className="flex flex-col items-center gap-1">
              <UpiQr uri={p.pay_uri} label={`${t("pay_to", L)} ${p.payee_name}`} />
              <span className="text-xs text-ink-3">{t("pay_scan", L)}</span>
            </div>
            <label className="block">
              <span className="text-xs font-medium">{t("pay_utr", L)}</span>
              <input value={utr} onChange={(e) => setUtr(e.target.value.replace(/[^\d ]/g, "").slice(0, 16))} inputMode="numeric" autoComplete="off" placeholder="412345678901" className={input + " mono tabular mt-1.5"} />
            </label>
            <button className={btn.primary + " w-full"} disabled={!!busy || !/^\d{12}$/.test(digits)} onClick={() => run("claim", () => api(`/api/payments/${p.id}/claim`, { body: { utr: digits } }))}>
              {busy === "claim" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t("pay_ivePaid", L)}
            </button>
          </div>
        )}

        {p.status === "claimed" && p.role === "payer" && <p className="text-ink-2">{t("pay_waitingPayee", L, { n: p.payee_name })}</p>}
        {p.status === "pending" && p.role === "payee" && <p className="text-ink-2">{t("pay_waitingPayer", L, { n: p.payer_name })}</p>}
        {p.status === "claimed" && p.role === "payee" && (
          <div className="space-y-2">
            <p className="font-medium">{t("pay_checkBank", L, { n: p.payer_name, a: inr(p.amount, { decimals: 2 }), u: p.utr ?? "" })}</p>
            <div className="flex gap-2">
              <button className={btn.primary + " flex-1"} disabled={!!busy} onClick={() => run("yes", () => api(`/api/payments/${p.id}/confirm`, { body: { received: true } }))}>
                {busy === "yes" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t("pay_received", L)}
              </button>
              <button className={btn.danger + " flex-1"} disabled={!!busy} onClick={() => run("no", () => api(`/api/payments/${p.id}/confirm`, { body: { received: false } }))}>
                {busy === "no" ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4" />} {t("pay_notReceived", L)}
              </button>
            </div>
          </div>
        )}
        {p.status === "confirmed" && <p className="font-medium text-good-text">{t("pay_done", L, { n: p.payee_name })}</p>}
        {p.utr && p.status !== "pending" && (
          <p className="text-xs text-ink-3">
            UTR <span className="mono">{p.utr}</span>
          </p>
        )}
        {p.disputed && <Badge tone="warning">{t("pay_disputed", L)}</Badge>}
        {error && <p className="text-critical">{error}</p>}

        {p.status !== "cancelled" && <Report paymentId={p.id} role={p.role} L={L} />}
        <History events={p.events} L={L} />
      </div>
    </Card>
  );
}

function UpiLine({ upi, L }: { upi: string; L: Lang }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1 flex items-center gap-2">
      <span className="font-mono font-bold break-all">{upi}</span>
      <button
        className={btn.ghost}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(upi);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {
            /* clipboard blocked: the ID is on screen to copy by hand */
          }
        }}
      >
        {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {t(copied ? "st_copied" : "st_copy", L)}
      </button>
    </div>
  );
}

/** The problems that make sense for each side. */
const REASONS_FOR: Record<PaymentPanel["role"], ReportReason[]> = {
  payer: REPORT_REASONS.filter((r) => r !== "not_received"),
  payee: REPORT_REASONS.filter((r) => r !== "paid_not_acknowledged" && r !== "wrong_payee"),
};

function Report({ paymentId, role, L }: { paymentId: string; role: PaymentPanel["role"]; L: Lang }) {
  const { busy, error, run } = useAction();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<ReportReason>(REASONS_FOR[role][0]);
  const [details, setDetails] = useState("");
  const [done, setDone] = useState(false);
  if (done) return <p className="text-xs text-ink-2">{t("pay_reported", L)}</p>;
  if (!open) {
    return (
      <button className={btn.ghost + " -ml-2.5"} onClick={() => setOpen(true)}>
        <Flag className="h-4 w-4" /> {t("pay_report", L)}
      </button>
    );
  }
  return (
    <div className="space-y-2 border-2 border-ink p-3">
      <select value={reason} onChange={(e) => setReason(e.target.value as ReportReason)} className={input}>
        {REASONS_FOR[role].map((r) => (
          <option key={r} value={r}>
            {t(`pay_reason_${r}` as Key, L)}
          </option>
        ))}
      </select>
      <textarea value={details} onChange={(e) => setDetails(e.target.value.slice(0, 500))} placeholder={t("pay_reportDetails", L)} rows={3} className={input} />
      <div className="flex gap-2">
        <button className={btn.primary + " flex-1"} disabled={!!busy} onClick={async () => setDone(await run("report", () => api(`/api/payments/${paymentId}/report`, { body: { reason, details } })))}>
          {busy === "report" && <Loader2 className="h-4 w-4 animate-spin" />} {t("pay_reportSend", L)}
        </button>
        <button className={btn.secondary} onClick={() => setOpen(false)}>
          {t("keep", L)}
        </button>
      </div>
      {error && <p className="text-critical">{error}</p>}
    </div>
  );
}

/** The log stores a reason code; show its label. */
function noteText(note: string, L: Lang) {
  const reason = REPORT_REASONS.find((r) => note === `Problem reported: ${r}`);
  return reason ? `${t("pay_disputed", L)}: ${t(`pay_reason_${reason}` as Key, L)}` : note;
}

function History({ events, L }: { events: PaymentPanel["events"]; L: Lang }) {
  if (!events.length) return null;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer font-semibold">{t("pay_history", L)}</summary>
      <ol className="mt-2 space-y-1">
        {events.map((e, i) => (
          <li key={i} className="flex flex-wrap gap-x-2 text-ink-2">
            <span className="tabular text-ink-3">{when(e.at)}</span>
            <span>
              {e.who}: {e.from ? `${t(`pay_s_${e.from}` as Key, L)} → ` : ""}
              {t(`pay_s_${e.to}` as Key, L)}
              {e.utr ? ` · UTR ${e.utr}` : ""}
              {e.note ? ` · ${noteText(e.note, L)}` : ""}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function CancelOrder({ dealId, L }: { dealId: string; L: Lang }) {
  const router = useRouter();
  const { busy, error, run } = useAction();
  const [confirming, setConfirming] = useState(false);
  return (
    <div>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex-1 text-sm font-medium">{t("pay_cancelConfirm", L)}</span>
          <button
            className={btn.danger + " py-2.5"}
            disabled={!!busy}
            onClick={async () => {
              if (await run("cancel", () => api(`/api/market/deals/${dealId}`, { method: "PATCH", body: { action: "cancel" } }))) router.push("/market");
            }}
          >
            {busy === "cancel" && <Loader2 className="h-4 w-4 animate-spin" />} {t("yesCancel", L)}
          </button>
          <button className={btn.secondary + " py-2.5"} onClick={() => setConfirming(false)}>
            {t("keep", L)}
          </button>
        </div>
      ) : (
        <button className={btn.secondary + " w-full"} onClick={() => setConfirming(true)}>
          <Undo2 className="h-4 w-4" /> {t("pay_cancelOrder", L)}
        </button>
      )}
      {error && <p className="mt-2 text-sm text-critical">{error}</p>}
    </div>
  );
}
