import { SettingsForm } from "@/components/settings-form";
import { khataByCustomer } from "@/lib/account";
import { geminiConfigured } from "@/lib/ai/gemini";
import { getStore } from "@/lib/db";
import { t } from "@/lib/i18n";
import { currentUsername, requireShop } from "@/lib/session";
import { telegramConfigured } from "@/lib/telegram";
import { twilioConfigured } from "@/lib/whatsapp";

export default async function SettingsPage() {
  const shop = await requireShop();
  const store = getStore();
  const [distributors, username, khata] = await Promise.all([store.listDistributors(shop.id), currentUsername(), khataByCustomer(store, shop.id)]);
  const DAYS = shop.language === "hi" ? ["रवि", "सोम", "मंगल", "बुध", "गुरु", "शुक्र", "शनि"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return (
    <SettingsForm
      shop={{ name: shop.name, owner_name: shop.owner_name, cash_budget: shop.cash_budget, language: shop.language, voice_replies: shop.voice_replies !== false, open_to_joint_orders: shop.open_to_joint_orders, share_insights: shop.share_insights === true, lat: shop.lat ?? null, lng: shop.lng ?? null, market_radius_km: Number(shop.market_radius_km) || 3 }}
      account={{ username, is_demo: shop.is_demo, owner_phone: shop.owner_phone, telegram_linked: !!shop.telegram_chat_id }}
      status={{
        store: store.kind,
        gemini: geminiConfigured(),
        whatsapp: twilioConfigured(),
        telegram: telegramConfigured(),
        canReset: shop.is_demo && (store.kind === "memory" || process.env.ALLOW_DEMO_RESET === "true"),
      }}
      upi={{ id: shop.upi_id ?? null, updated_at: shop.upi_updated_at ?? null }}
      khata={khata}
      distributors={distributors.map((d) => ({
        name: d.name,
        visits: d.visit_days.length === 7 ? t("st_daily", shop.language) : d.visit_days.map((v) => DAYS[v]).join(", ") || t("st_onCall", shop.language),
        returns: d.accepts_returns,
      }))}
    />
  );
}
