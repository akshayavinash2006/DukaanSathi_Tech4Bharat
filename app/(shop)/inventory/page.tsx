import { InventoryList, type InvRow } from "@/components/inventory-list";
import { getStore } from "@/lib/db";
import { requireShop } from "@/lib/session";
import { buildSnapshot } from "@/lib/snapshot";

export default async function InventoryPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const shop = await requireShop();
  const snap = await buildSnapshot(getStore(), shop.id);
  if (!snap) return null;
  const { status } = await searchParams;
  const rows: InvRow[] = snap.inventory.map((r) => ({
    sku_id: r.sku.id,
    name: r.sku.name,
    category: r.sku.category,
    aliases: r.sku.aliases,
    stock: Math.round(r.stats.stock),
    per_day: r.stats.velocity,
    // Sellable cover, so the figure agrees with the Low badge when some units will expire unsold.
    days_cover: Number.isFinite(r.sellable_cover) ? r.sellable_cover : null,
    status: r.status,
    confidence: r.stats.confidence,
    value: r.stock_value,
    supplier: r.distributor?.name.split(" (")[0] ?? "—",
    next_expiry: r.risks[0]?.expiry_date ?? null,
    at_risk_units: r.risks.reduce((s, x) => s + x.units_at_risk, 0),
    expiry_alert: r.expiry_alert,
  }));
    const suppliers = snap.distributors.map((d) => ({ id: d.id, name: d.name }));
  return <InventoryList rows={rows} initialStatus={status ?? "all"} lang={shop.language} suppliers={suppliers} />;
}
