"use client";

import { Download, Loader2, ShieldCheck, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { inr } from "@/lib/util";
import { api } from "./actions";
import { Card, SectionTitle, btn, input } from "./ui";

import type { Lang } from "@/lib/types";

const T = {
  title: { en: "Your data", hi: "आपका डेटा" },
  intro: { en: "See what we keep and why, download a copy, or delete it.", hi: "हम क्या रखते हैं और क्यों, देखें; कॉपी डाउनलोड करें या हटाएं।" },
  notice: { en: "Read the privacy notice", hi: "प्राइवेसी नोटिस पढ़ें" },
  download: { en: "Download my data", hi: "मेरा डेटा डाउनलोड करें" },
  khata: { en: "Customers' khata", hi: "ग्राहकों का खाता" },
  khataHint: { en: "If a customer asks you to remove their record, delete it here. All their entries go.", hi: "अगर कोई ग्राहक अपना रिकॉर्ड हटाने को कहे, यहाँ हटाएं। उनकी सारी एंट्री हट जाएंगी।" },
  khataEmpty: { en: "No khata entries yet.", hi: "अभी कोई खाता एंट्री नहीं।" },
  entries: { en: "entries", hi: "एंट्री" },
  removeConfirm: { en: "Delete all khata entries for {c}? This can't be undone.", hi: "{c} की सारी खाता एंट्री हटाएं? यह वापस नहीं होगा।" },
  deleteTitle: { en: "Delete my account", hi: "मेरा अकाउंट हटाएं" },
  deleteHint: {
    en: "Erases your account and everything in it: records, khata, photos and chat logs. Open market payments or deliveries must be settled first. This can't be undone.",
    hi: "आपका अकाउंट और उसका सब कुछ हट जाएगा: रिकॉर्ड, खाता, फ़ोटो और चैट। खुले भुगतान या डिलीवरी पहले पूरे करें। यह वापस नहीं होगा।",
  },
  password: { en: "Your password", hi: "आपका पासवर्ड" },
  deleteBtn: { en: "Delete everything", hi: "सब हटाएं" },
  deleteConfirm: { en: "Delete your account and all its data for good?", hi: "अकाउंट और उसका सारा डेटा हमेशा के लिए हटाएं?" },
} as const;

const tr = (k: keyof typeof T, lang: Lang, vars: Record<string, string> = {}) => ((T[k] as Partial<Record<Lang, string>>)[lang] ?? T[k].en).replace(/\{(\w+)\}/g, (_, v) => vars[v] ?? "");

/**
 * DPDP rights in one place: the notice, a copy of your data (s.11), erasing a customer's khata
 * and your own account (s.12, s.6(4)). Demo shops can download but not change or delete.
 */
export function YourData({ lang, isDemo, khata }: { lang: Lang; isDemo: boolean; khata: { customer: string; entries: number; balance: number }[] | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");

  async function removeCustomer(customer: string) {
    if (!confirm(tr("removeConfirm", lang, { c: customer }))) return;
    setBusy(customer);
    setError(null);
    try {
      await api("/api/credit", { method: "DELETE", body: { customer } });
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function deleteAccount() {
    if (!confirm(tr("deleteConfirm", lang))) return;
    setBusy("account");
    setError(null);
    try {
      await api("/api/account", { method: "DELETE", body: { password } });
      router.push("/");
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  }

  return (
    <Card>
      <SectionTitle icon={ShieldCheck}>{tr("title", lang)}</SectionTitle>
      <p className="text-sm text-ink-2">{tr("intro", lang)}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <a href="/privacy" target="_blank" rel="noopener" className={btn.secondary + " px-3 py-2 text-sm"}>
          {tr("notice", lang)}
        </a>
        <a href="/api/account" download className={btn.secondary + " px-3 py-2 text-sm"}>
          <Download className="h-4 w-4" /> {tr("download", lang)}
        </a>
      </div>

      {khata && (
        <div className="mt-5">
          <div className="text-sm font-medium">{tr("khata", lang)}</div>
          <p className="text-xs text-ink-3">{tr("khataHint", lang)}</p>
          {khata.length === 0 ? (
            <p className="mt-2 text-sm text-ink-3">{tr("khataEmpty", lang)}</p>
          ) : (
            <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto text-sm">
              {khata.map((k) => (
                <li key={k.customer} className="flex items-center justify-between gap-2 py-2">
                  <div className="min-w-0">
                    <div className="truncate">{k.customer}</div>
                    <div className="text-xs text-ink-3">
                      {k.entries} {tr("entries", lang)} · {inr(k.balance)}
                    </div>
                  </div>
                  {!isDemo && (
                    <button type="button" className={btn.secondary + " px-2.5 py-1.5"} onClick={() => removeCustomer(k.customer)} disabled={busy !== null} aria-label={`Delete khata for ${k.customer}`}>
                      {busy === k.customer ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {!isDemo && (
        <div className="mt-6 border-t-2 border-line pt-4">
          <div className="text-sm font-medium text-critical">{tr("deleteTitle", lang)}</div>
          <p className="text-xs text-ink-3">{tr("deleteHint", lang)}</p>
          <div className="mt-2 flex gap-2">
            <input type="password" className={input + " flex-1"} placeholder={tr("password", lang)} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            <button type="button" className={btn.danger + " shrink-0 px-3"} onClick={deleteAccount} disabled={!password || busy !== null}>
              {busy === "account" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />} {tr("deleteBtn", lang)}
            </button>
          </div>
        </div>
      )}
      {error && <p className="mt-3 text-sm text-critical">{error}</p>}
    </Card>
  );
}
