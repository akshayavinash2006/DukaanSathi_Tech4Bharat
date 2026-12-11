"use client";

import { Check, Loader2, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { t } from "@/lib/i18n";
import type { Lang } from "@/lib/types";
import { api } from "./actions";
import { btn } from "./ui";

/** Shown to owners who agreed to an older privacy notice. Voice stays off until they accept this one (DPDP s.6). */
export function NoticeBanner({ lang }: { lang: Lang }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div role="region" aria-label={t("consent_title", lang)} className="rise mb-3 rounded-md border-2 border-ink bg-warning-soft p-3 text-sm text-ink">
      <p className="flex items-center gap-2 font-semibold">
        <ShieldCheck className="h-4 w-4 shrink-0" /> {t("consent_title", lang)}
      </p>
      <p className="mt-1 text-ink-2">{t("consent_body", lang)}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Link href="/privacy" className="text-sm font-semibold underline">
          {t("consent_read", lang)}
        </Link>
        <button
          className={btn.primary + " ml-auto"}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api("/api/account/consent");
              router.refresh();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t("consent_agree", lang)}
        </button>
      </div>
      {error && <p className="mt-1 text-critical">{error}</p>}
    </div>
  );
}
