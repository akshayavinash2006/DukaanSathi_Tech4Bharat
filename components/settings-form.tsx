"use client";

import { Check, Copy, ExternalLink, Loader2, LocateFixed, LogOut, MessageCircle, RotateCcw, Send, Unlink, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { t } from "@/lib/i18n";
import { LANGS, LANG_LABEL } from "@/lib/lang";
import { api } from "./actions";
import { Badge, Card, SectionTitle, btn, input } from "./ui";
import { UpiSettings } from "./upi-settings";
import { YourData } from "./your-data";

import type { Lang } from "@/lib/types";
const MAX_BUDGET = 10_000_000;

interface Props {
  shop: { name: string; owner_name: string; cash_budget: number; language: Lang; voice_replies: boolean; open_to_joint_orders: boolean; share_insights: boolean; lat: number | null; lng: number | null; market_radius_km: number };
  account: { username: string | null; is_demo: boolean; owner_phone: string | null; telegram_linked: boolean };
  status: { store: "memory" | "supabase"; gemini: boolean; whatsapp: boolean; telegram: boolean; canReset: boolean };
  distributors: { name: string; visits: string; returns: boolean }[];
  upi: { id: string | null; updated_at: string | null };
  khata: { customer: string; entries: number; balance: number }[];
}

export function SettingsForm({ shop, account, status, distributors, upi, khata }: Props) {
  // The saved language, so the page doesn't switch mid-edit while the dropdown changes.
  const lang: Lang = shop.language;
  const router = useRouter();
  const [form, setForm] = useState(shop);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    setBusy("save");
    setMsg(null);
    try {
      // Demo shops' consent is fixed on the server; don't send it.
      const { share_insights, owner_name, ...rest } = form;
      await api("/api/settings", { method: "PATCH", body: { ...rest, ...(account.is_demo ? {} : { share_insights, owner_name }), shop_name: form.name } });
      setMsg({ ok: true, text: t("st_saved", lang) });
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <h1 className="rise text-2xl font-semibold tracking-tight">{t("st_title", lang)}</h1>

      <Card>
        <div className="space-y-4">
          {!account.is_demo && (
            <label className="block text-sm">
              <span className="font-medium">{t("st_shopName", lang)}</span>
              <input value={form.name} onChange={(e) => { setMsg(null); setForm({ ...form, name: e.target.value }); }} className={input + " mt-1.5"} />
            </label>
          )}
          {!account.is_demo && (
            <label className="block text-sm">
              <span className="font-medium">{t("st_ownerName", lang)}</span>
              <input value={form.owner_name} onChange={(e) => { setMsg(null); setForm({ ...form, owner_name: e.target.value }); }} className={input + " mt-1.5"} autoComplete="name" />
            </label>
          )}
          <label className="block text-sm">
            <span className="font-medium">{t("st_budget", lang)}</span>
            <span className="block text-xs text-ink-3">{t("st_budgetHint", lang)}</span>
            <input
              inputMode="numeric"
              value={form.cash_budget}
              onChange={(e) => {
                setMsg(null);
                setForm({ ...form, cash_budget: Number(e.target.value.replace(/\D/g, "").slice(0, 9)) || 0 });
              }}
              className={input + " tabular mt-1.5 text-lg font-semibold"}
            />
          </label>
          <label className="block text-sm">
            <span className="font-medium">{t("st_language", lang)}</span>
            <select value={form.language} onChange={(e) => setForm({ ...form, language: e.target.value as Lang })} className={input + " mt-1.5"}>
              {LANGS.map((l) => (
                <option key={l} value={l}>
                  {LANG_LABEL[l]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" checked={form.open_to_joint_orders} onChange={(e) => setForm({ ...form, open_to_joint_orders: e.target.checked })} className="mt-0.5 h-5 w-5 accent-[var(--brand)]" />
            <span>
              <span className="font-medium">{t("st_neighbours", lang)}</span>
              <span className="block text-xs text-ink-3">{t("st_neighboursHint", lang)}</span>
            </span>
          </label>
          {status.gemini && (
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" checked={form.voice_replies} onChange={(e) => setForm({ ...form, voice_replies: e.target.checked })} className="mt-0.5 h-5 w-5 accent-[var(--brand)]" />
              <span>
                <span className="font-medium">{t("st_voiceReplies", lang)}</span>
                <span className="block text-xs text-ink-3">{t("st_voiceRepliesHint", lang)}</span>
              </span>
            </label>
          )}
          {form.open_to_joint_orders && <MarketArea form={form} setForm={setForm} lang={lang} />}
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              checked={form.share_insights}
              disabled={account.is_demo}
              onChange={(e) => setForm({ ...form, share_insights: e.target.checked })}
              className="mt-0.5 h-5 w-5 accent-[var(--brand)] disabled:opacity-60"
            />
            <span>
              <span className="font-medium">{t("st_share", lang)}</span>
              <span className="block text-xs text-ink-3">{account.is_demo ? t("st_shareDemo", lang) : t("st_shareHint", lang)}</span>
            </span>
          </label>
          <button className={btn.primary + " w-full"} disabled={busy === "save" || form.cash_budget > MAX_BUDGET} onClick={save}>
            {busy === "save" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t("st_save", lang)}
          </button>
          {form.cash_budget > MAX_BUDGET && <p className="text-sm text-critical">{t("st_budgetMax", lang)}</p>}
          {msg && <p className={msg.ok ? "text-sm text-good-text" : "text-sm text-critical"}>{msg.text}</p>}
        </div>
      </Card>

      <UpiSettings name={shop.name} upiId={upi.id} updatedAt={upi.updated_at} locked={account.is_demo} lang={lang} />

      <TelegramLink linked={account.telegram_linked} configured={status.telegram} lang={lang} />

      <WhatsAppLink phone={account.owner_phone} configured={status.whatsapp} lang={lang} />

      <YourData lang={lang} isDemo={account.is_demo} khata={khata} />

      <Card>
        <SectionTitle>{t("st_suppliers", lang)}</SectionTitle>
        {distributors.length === 0 ? (
          <p className="text-sm text-ink-3">{t("st_suppliersEmpty", lang)}</p>
        ) : (
          <ul className="divide-y divide-line text-sm">
            {distributors.map((d) => (
              <li key={d.name} className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <div className="truncate">{d.name}</div>
                  <div className="text-xs text-ink-3">{t("st_visits", lang, { v: d.visits })}</div>
                </div>
                {d.returns && (
                  <Badge tone="neutral" icon={false}>
                    {t("st_takesReturns", lang)}
                  </Badge>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <SectionTitle>{t("st_connections", lang)}</SectionTitle>
        <ul className="space-y-2 text-sm">
          <li className="flex justify-between gap-2">
            <span>AI (Gemini)</span>
            {status.gemini ? <Badge tone="good">{t("st_connected", lang)}</Badge> : <Badge tone="warning">set GEMINI_API_KEY</Badge>}
          </li>
          <li className="flex justify-between gap-2">
            <span>Database</span>
            {status.store === "supabase" ? <Badge tone="good">Supabase</Badge> : <Badge tone="warning">{t("st_inMemory", lang)}</Badge>}
          </li>
          <li className="flex justify-between gap-2">
            <span>WhatsApp (Twilio)</span>
            {status.whatsapp ? <Badge tone="good">{t("st_connected", lang)}</Badge> : <Badge tone="warning">{t("st_notSetUp", lang)}</Badge>}
          </li>
          <li className="flex justify-between gap-2">
            <span>Telegram bot</span>
            {status.telegram ? <Badge tone="good">{t("st_connected", lang)}</Badge> : <Badge tone="warning">set TELEGRAM_BOT_TOKEN</Badge>}
          </li>
        </ul>
      </Card>

      <Card>
        <div className="flex items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-2xl bg-surface-3 text-ink-2">
            <UserRound className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{account.is_demo ? t("st_demoShop", lang) : account.username}</div>
            <div className="text-xs text-ink-3">{account.is_demo ? t("st_demoAnyone", lang) : t("st_loggedIn", lang)}</div>
          </div>
          <button
            className={btn.secondary + " px-3.5"}
            onClick={async () => {
              try {
                await api("/api/session", { method: "DELETE" });
                router.push("/");
                router.refresh();
              } catch {
                setMsg({ ok: false, text: t("st_failed", lang) });
              }
            }}
          >
            <LogOut className="h-4 w-4" /> {account.is_demo ? t("st_exit", lang) : t("st_logout", lang)}
          </button>
        </div>
        {status.canReset && (
          <button
            className={btn.ghost + " mt-3 w-full"}
            disabled={!!busy}
            onClick={async () => {
              if (!confirm(t("st_resetConfirm", lang))) return;
              setBusy("reset");
              try {
                await api("/api/admin/reset");
                router.push("/dashboard");
                router.refresh();
              } catch (e) {
                setMsg({ ok: false, text: (e as Error).message });
              } finally {
                setBusy(null);
              }
            }}
          >
            {busy === "reset" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />} {t("st_reset", lang)}
          </button>
        )}
      </Card>
    </div>
  );
}

function WhatsAppLink({ phone, configured, lang }: { phone: string | null; configured: boolean; lang: Lang }) {
  const router = useRouter();
  const [code, setCode] = useState<{ code: string; whatsapp_number: string | null; wa_link: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function getCode() {
    setBusy(true);
    setError(null);
    try {
      setCode(await api("/api/whatsapp-link"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="whatsapp" className="rise scroll-mt-20 rounded-3xl paper p-4">
      <div className="flex items-center gap-3">
        <span className="grid h-10 w-10 place-items-center rounded-2xl bg-[#25d366]/15">
          <MessageCircle className="h-5 w-5 text-[#128c4a]" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">WhatsApp</div>
          <div className="truncate text-xs text-ink-3">{phone ? t("st_waLinkedTo", lang, { p: phone }) : t("st_waSub", lang)}</div>
        </div>
        {phone && <Badge tone="good">{t("st_linked", lang)}</Badge>}
      </div>

      {!configured ? (
        <p className="mt-3 text-xs text-ink-3">{t("st_waNotServer", lang)}</p>
      ) : code ? (
        <div className="mt-4 space-y-3">
          <div className="rounded-2xl bg-surface-2 p-4 text-center">
            <div className="text-xs text-ink-3">{t("st_waSend", lang, { to: code.whatsapp_number ? t("st_waTo", lang, { n: code.whatsapp_number }) : "" })}</div>
            <div className="tabular mt-1 text-2xl font-semibold tracking-[0.1em] sm:text-3xl sm:tracking-[0.15em]">LINK {code.code}</div>
            <div className="mt-1 text-[11px] text-ink-3">Valid for 15 minutes</div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {code.wa_link && (
              <a href={code.wa_link} target="_blank" rel="noreferrer" className={btn.primary}>
                <ExternalLink className="h-4 w-4" /> {t("st_openWa", lang)}
              </a>
            )}
            <button
              className={btn.secondary}
              onClick={() => {
                navigator.clipboard?.writeText(`LINK ${code.code}`);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {copied ? t("st_copied", lang) : t("st_copy", lang)}
            </button>
          </div>
          <button
            className={btn.ghost + " w-full"}
            onClick={() => {
              setCode(null);
              router.refresh();
            }}
          >
            {t("st_waSent", lang)}
          </button>
        </div>
      ) : (
        <div className="mt-4 flex gap-2">
          <button className={btn.primary + " flex-1"} onClick={getCode} disabled={busy}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} {phone ? t("st_waLinkOther", lang) : t("st_waLink", lang)}
          </button>
          {phone && (
            <button
              className={btn.danger + " px-3.5"}
              aria-label={t("st_unlink", lang)}
              onClick={async () => {
                if (!confirm(t("st_unlinkConfirm", lang))) return;
                try {
                  await api("/api/whatsapp-link", { method: "DELETE" });
                  router.refresh();
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              <Unlink className="h-4 w-4" />
            </button>
          )}
        </div>
      )}
      {error && <p className="mt-2 text-sm text-critical">{error}</p>}
    </section>
  );
}

function TelegramLink({ linked, configured, lang }: { linked: boolean; configured: boolean; lang: Lang }) {
  const router = useRouter();
  const [code, setCode] = useState<{ code: string; bot_username: string | null; tg_link: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function getCode() {
    setBusy(true);
    setError(null);
    try {
      setCode(await api("/api/telegram-link"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="telegram" className="rise scroll-mt-20 rounded-3xl paper p-4">
      <div className="flex items-center gap-3">
        <span className="grid h-10 w-10 place-items-center rounded-2xl bg-[#229ed9]/15">
          <Send className="h-5 w-5 text-[#1a7fb0]" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">Telegram</div>
          <div className="truncate text-xs text-ink-3">{linked ? t("st_tgSubLinked", lang) : t("st_tgSub", lang)}</div>
        </div>
        {linked && <Badge tone="good">{t("st_linked", lang)}</Badge>}
      </div>

      {!configured ? (
        <p className="mt-3 text-xs text-ink-3">{t("st_tgNotServer", lang)}</p>
      ) : code ? (
        <div className="mt-4 space-y-3">
          <div className="rounded-2xl bg-surface-2 p-4 text-center">
            <div className="text-xs text-ink-3">{t("st_tgOpen", lang, { bot: code.bot_username ? ` (@${code.bot_username})` : "" })}</div>
            <div className="tabular mt-1 text-2xl font-semibold tracking-[0.1em] sm:text-3xl sm:tracking-[0.15em]">LINK {code.code}</div>
            <div className="mt-1 text-[11px] text-ink-3">Valid for 15 minutes</div>
          </div>
          {code.tg_link && (
            <a href={code.tg_link} target="_blank" rel="noreferrer" className={btn.primary + " w-full"}>
              <ExternalLink className="h-4 w-4" /> {t("st_openTg", lang)}
            </a>
          )}
          <button
            className={btn.ghost + " w-full"}
            onClick={() => {
              setCode(null);
              router.refresh();
            }}
          >
            {t("st_tgSent", lang)}
          </button>
        </div>
      ) : (
        <div className="mt-4 flex gap-2">
          <button className={btn.primary + " flex-1"} onClick={getCode} disabled={busy}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} {linked ? t("st_tgLinkOther", lang) : t("st_tgLink", lang)}
          </button>
          {linked && (
            <button
              className={btn.danger + " px-3.5"}
              aria-label={t("st_unlink", lang)}
              onClick={async () => {
                if (!confirm(t("st_unlinkConfirm", lang))) return;
                try {
                  await api("/api/telegram-link", { method: "DELETE" });
                  router.refresh();
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              <Unlink className="h-4 w-4" />
            </button>
          )}
        </div>
      )}
      {error && <p className="mt-2 text-sm text-critical">{error}</p>}
    </section>
  );
}

type MarketFields = { lat: number | null; lng: number | null; market_radius_km: number };

/** Shop location (from the phone's GPS) and how far the neighbour market reaches. */
function MarketArea<T extends MarketFields>({ form, setForm, lang }: { form: T; setForm: (f: T) => void; lang: Lang }) {
  const [locating, setLocating] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  function locate() {
    if (!("geolocation" in navigator)) return setErr(t("st_noGeo", lang));
    setLocating(true);
    setErr(null);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setForm({ ...form, lat: Math.round(p.coords.latitude * 1e5) / 1e5, lng: Math.round(p.coords.longitude * 1e5) / 1e5 });
        setLocating(false);
      },
      () => {
        setErr(t("st_geoFailed", lang));
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  }
  return (
    <div className="space-y-3 rounded-2xl bg-surface-2 p-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium">{t("st_location", lang)}</div>
          <div className="tabular truncate text-xs text-ink-3">
            {form.lat !== null && form.lng !== null ? `${form.lat.toFixed(4)}, ${form.lng.toFixed(4)}` : t("st_locationNone", lang)}
          </div>
        </div>
        <button type="button" className={btn.secondary + " shrink-0 px-3 py-2"} onClick={locate} disabled={locating}>
          {locating ? <Loader2 className="h-4 w-4 animate-spin" /> : <LocateFixed className="h-4 w-4" />} {form.lat !== null ? t("st_update", lang) : t("st_useLocation", lang)}
        </button>
      </div>
      {err && <p className="text-xs text-critical">{err}</p>}
      <label className="block">
        <span className="flex justify-between">
          <span className="font-medium">{t("st_radius", lang)}</span>
          <span className="tabular font-semibold text-brand">{form.market_radius_km} km</span>
        </span>
        <input
          type="range"
          min={1}
          max={15}
          step={0.5}
          value={form.market_radius_km}
          onChange={(e) => setForm({ ...form, market_radius_km: Number(e.target.value) })}
          className="mt-2 w-full accent-[var(--brand)]"
          disabled={form.lat === null}
        />
      </label>
    </div>
  );
}
