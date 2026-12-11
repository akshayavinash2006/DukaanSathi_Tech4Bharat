"use client";

import { Check, Loader2, Wallet } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { t } from "@/lib/i18n";
import { upiUri } from "@/lib/upi";
import { api } from "./actions";
import { Card, SectionTitle, btn, input } from "./ui";
import { UpiQr } from "./upi-qr";

import type { Lang } from "@/lib/types";

/**
 * The owner's own UPI ID: shown, changed (password again), and a test QR without an amount
 * so they can scan it and see their name as the payee. `endpoint` is /api/upi for shops.
 */
export function UpiSettings({ name, upiId, updatedAt, locked, lang, endpoint = "/api/upi" }: { name: string; upiId: string | null; updatedAt: string | null; locked: boolean; lang: Lang; endpoint?: string }) {
  const router = useRouter();
  const [upi, setUpi] = useState(upiId ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ upi_id: string; notified?: boolean }>(endpoint, { method: "PATCH", body: { upi, password } });
      setUpi(r.upi_id);
      setPassword("");
      setMsg({ ok: true, text: t(r.notified ? "st_upiSaved" : "st_upiSavedQuiet", lang) });
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <SectionTitle icon={Wallet}>{t("st_upi", lang)}</SectionTitle>
      <p className="mb-3 text-xs text-ink-3">{t("st_upiHint", lang)}</p>
      {upiId ? (
        <div className="mb-3 flex flex-wrap items-start gap-4">
          <UpiQr uri={upiUri({ pa: upiId, pn: name })} size={150} label={`UPI ${upiId}`} />
          <div className="min-w-0 flex-1 text-sm">
            <div className="font-mono font-bold break-all">{upiId}</div>
            {updatedAt && <div className="text-xs text-ink-3">{t("st_upiChanged", lang, { d: new Date(updatedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) })}</div>}
            <p className="mt-2 text-xs text-ink-2">{t("st_upiTest", lang)}</p>
          </div>
        </div>
      ) : (
        <p className="mb-3 text-sm text-ink-2">{t("st_upiNone", lang)}</p>
      )}
      {locked ? (
        <p className="text-xs text-ink-3">{t("st_upiDemo", lang)}</p>
      ) : (
        <div className="space-y-3">
          <label className="block text-sm">
            <span className="font-medium">{t("st_upiId", lang)}</span>
            <input value={upi} onChange={(e) => { setMsg(null); setUpi(e.target.value); }} placeholder="yourname@bank" autoCapitalize="none" autoCorrect="off" spellCheck={false} className={input + " font-mono mt-1.5"} maxLength={100} />
          </label>
          <label className="block text-sm">
            <span className="font-medium">{t("st_upiPassword", lang)}</span>
            <input type="password" value={password} onChange={(e) => { setMsg(null); setPassword(e.target.value); }} autoComplete="current-password" className={input + " mt-1.5"} maxLength={200} />
          </label>
          <button className={btn.primary + " w-full"} disabled={busy || !upi.trim() || !password} onClick={save}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t("st_upiSave", lang)}
          </button>
          {msg && <p className={msg.ok ? "text-sm text-good-text" : "text-sm text-critical"}>{msg.text}</p>}
        </div>
      )}
    </Card>
  );
}
