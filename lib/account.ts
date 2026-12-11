import "server-only";
import type { Store } from "./db/store";
import { GuardrailError } from "./guardrails";
import { NOTICE_VERSION } from "./privacy";
import type { MarketPayment, TransportBooking } from "./types";
import { checkAccountPassword } from "./upi-settings";

// A person's rights over their own data (DPDP Act 2023, s.11 access, s.12 correction and
// erasure, s.6(4) withdrawal of consent). Deletion needs the account password again and
// refuses while money or goods are still open with another party, so nobody is left owed.

const EXPORT_LIMIT = 100_000;
const open = (p: MarketPayment) => p.status === "pending" || p.status === "claimed";

/** Everything held about this shop, for "Download my data". Password hashes are left out. */
export async function exportShopData(store: Store, shopId: string, userId: string | null, now: Date = new Date()) {
  const shop = await store.getShop(shopId);
  if (!shop) throw new GuardrailError("Shop not found", "not_allowed");
  const { link_code: _code, link_code_expires: _exp, ...shopFields } = shop;
  const user = userId ? await store.getUser(userId) : null;
  const payments = await store.listPayments({ payer: shopId });
  const received = await store.listPayments({ payee: { kind: "shop", id: shopId } });
  return {
    exported_at: now.toISOString(),
    notice_version_now: NOTICE_VERSION,
    account: user && user.shop_id === shopId ? { username: user.username, created_at: user.created_at } : null,
    shop: shopFields,
    distributors: await store.listDistributors(shopId),
    bills: await store.listBills(shopId, EXPORT_LIMIT),
    stock_batches: await store.listBatches(shopId),
    stock_events: await store.listEvents(shopId),
    khata: await store.listCredit(shopId),
    orders: await store.listOrders(shopId, EXPORT_LIMIT),
    market_listings: await store.listListings({ sellerIds: [shopId] }),
    market_deals: await store.listDeals(shopId),
    payments_made: payments,
    payments_received: received,
    upi_id_changes: await store.listUpiChanges("shop", shopId),
    // Voice: recordings are never stored, so there are none to export; transcripts are in bot_conversations.
    voice: { voice_replies: shop.voice_replies !== false, recordings_stored: false },
    bot_conversations: await store.listAgentRuns(shopId, EXPORT_LIMIT),
  };
}

/** Everything held about this porter, for "Download my data". */
export async function exportPorterData(store: Store, porterId: string, userId: string | null, now: Date = new Date()) {
  const porter = await store.getPorter(porterId);
  if (!porter) throw new GuardrailError("Account not found", "not_allowed");
  const user = userId ? await store.getUser(userId) : null;
  return {
    exported_at: now.toISOString(),
    notice_version_now: NOTICE_VERSION,
    account: user && user.porter_id === porterId ? { username: user.username, created_at: user.created_at } : null,
    porter,
    payments_received: await store.listPayments({ payee: { kind: "porter", id: porterId } }),
    upi_id_changes: await store.listUpiChanges("porter", porterId),
  };
}


/** Why the account can't be deleted yet, in the owner's words, or null when it can. */
export async function shopDeletionBlocker(store: Store, shopId: string): Promise<string | null> {
  const deals = await store.listDeals(shopId);
  if (deals.some((d) => d.status === "requested")) return "You have market requests still waiting. Accept, decline or cancel them first.";
  const pays = [...(await store.listPayments({ payer: shopId })), ...(await store.listPayments({ payee: { kind: "shop", id: shopId } }))];
  if (pays.some(open)) return "Some market payments are still open. Settle or cancel them first, so nobody is left owed.";
  const active = deals.some((d) => d.status === "accepted" && d.transport?.status === "booked" && !d.transport.delivered_at && d.transport.provider === "direct");
  if (active) return "A delivery is still on its way. Wait until it's delivered or cancel the booking first.";
  return null;
}

/** Erases the shop after re-checking the password. `userId` is the logged-in account. */
export async function deleteShop(store: Store, shopId: string, userId: string | null, password: string): Promise<void> {
  const shop = await store.getShop(shopId);
  const user = userId ? await store.getUser(userId) : null;
  if (!shop || shop.is_demo || !user || user.shop_id !== shop.id) throw new GuardrailError("Only the shop's own login can delete it. Demo shops can't be deleted.", "not_allowed");
  await checkAccountPassword(user.id, user.password_hash, password);
  const blocker = await shopDeletionBlocker(store, shopId);
  if (blocker) throw new GuardrailError(blocker, "not_allowed");
  await store.deleteShopAccount(shopId);
}

/** Bookings this porter has, across the deals they were paid (or are owed) for. */
async function porterBookings(store: Store, porterId: string): Promise<{ dealId: string; booking: TransportBooking }[]> {
  const ids = [...new Set((await store.listPayments({ payee: { kind: "porter", id: porterId } })).map((p) => p.deal_id))];
  const out: { dealId: string; booking: TransportBooking }[] = [];
  for (const id of ids) {
    const b = (await store.getDeal(id))?.transport;
    if (b?.porter_id === porterId) out.push({ dealId: id, booking: b });
  }
  return out;
}

export async function porterDeletionBlocker(store: Store, porterId: string): Promise<string | null> {
  if ((await store.listPayments({ payee: { kind: "porter", id: porterId } })).some(open)) return "Some delivery fees are still open. Confirm or cancel them first.";
  if ((await porterBookings(store, porterId)).some(({ booking: b }) => b.status === "booked" && !b.delivered_at)) return "You have a delivery that isn't finished. Deliver it or decline it first.";
  return null;
}

/**
 * Erases the porter after re-checking the password. Shops keep their record that a delivery
 * happened and was paid, but the porter's name, phone, vehicle number and UPI ID are removed from it.
 */
export async function deletePorter(store: Store, porterId: string, userId: string | null, password: string): Promise<void> {
  const user = userId ? await store.getUser(userId) : null;
  if (!user || user.porter_id !== porterId) throw new GuardrailError("Only the porter's own login can delete this account", "not_allowed");
  await checkAccountPassword(user.id, user.password_hash, password);
  const blocker = await porterDeletionBlocker(store, porterId);
  if (blocker) throw new GuardrailError(blocker, "not_allowed");
  for (const { dealId, booking } of await porterBookings(store, porterId)) {
    await store.setDealTransport(dealId, { ...booking, driver: { name: "Deleted porter", phone: "", vehicle_number: "" } }, booking.id);
  }
  for (const p of await store.listPayments({ payee: { kind: "porter", id: porterId } })) {
    await store.updatePayment(p.id, { payee_name: "Deleted porter", payee_upi: null }, p.status);
  }
  await store.deletePorterAccount(porterId);
}

/** Removes every khata entry for one customer (they asked the shop to erase their record). Returns how many. */
export async function deleteKhataCustomer(store: Store, shopId: string, customer: string): Promise<number> {
  const shop = await store.getShop(shopId);
  if (!shop || shop.is_demo) throw new GuardrailError("Demo shops' khata can't be changed", "not_allowed");
  const key = customer.trim().toLowerCase();
  const entries = (await store.listCredit(shopId)).filter((c) => c.customer.trim().toLowerCase() === key);
  if (!entries.length) throw new GuardrailError("No khata found for that customer", "invalid_item");
  for (const e of entries) await store.deleteCredit(shopId, e.id);
  return entries.length;
}

/** Khata grouped by customer, for the "Your data" screen. */
export async function khataByCustomer(store: Store, shopId: string): Promise<{ customer: string; entries: number; balance: number }[]> {
  const by = new Map<string, { customer: string; entries: number; balance: number }>();
  for (const c of await store.listCredit(shopId)) {
    const k = c.customer.trim().toLowerCase();
    const row = by.get(k) ?? { customer: c.customer.trim(), entries: 0, balance: 0 };
    row.entries++;
    row.balance += Number(c.amount);
    by.set(k, row);
  }
  return [...by.values()].sort((a, b) => a.customer.localeCompare(b.customer));
}
