import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { deleteKhataCustomer, deletePorter, deleteShop, exportShopData, khataByCustomer } from "@/lib/account";
import { hashPassword } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory";
import { registerPorter } from "@/lib/porters";
import { generateSeed } from "@/lib/seed";
import type { MarketPayment, Shop } from "@/lib/types";

// DPDP rights and retention: export, erasure, khata correction, and the retention purges.
const NOW = new Date("2026-12-09T06:00:00Z");
const PASSWORD = "correct horse 42";
let store: MemoryStore;
let hash: string;

async function realShop(id: string, userId: string, username: string): Promise<Shop> {
  const [demo] = generateSeed(NOW).shops;
  const shop: Shop = { ...demo, id, name: `Shop ${id}`, is_demo: false, upi_id: null, upi_updated_at: null };
  await store.createShop(shop, []);
  await store.createUser({ id: userId, username, password_hash: hash, shop_id: id, created_at: NOW.toISOString() });
  return shop;
}

const payment = (p: Partial<MarketPayment>): MarketPayment => ({
  id: "pay-1", deal_id: "deal-1", kind: "goods", booking_id: null, payer_shop_id: "shop-a", payee_kind: "shop", payee_id: "shop-b",
  payee_name: "Shop shop-b", payee_upi: "b.shop@demoupi", amount: 100, status: "pending", utr: null, disputed: false,
  created_at: NOW.toISOString(), claimed_at: null, confirmed_at: null, ...p,
});

beforeEach(async () => {
  store = new MemoryStore();
  await store.resetDemo(generateSeed(NOW));
  hash ??= await hashPassword(PASSWORD);
  await realShop("shop-a", "user-a", "owner_a");
  await realShop("shop-b", "user-b", "owner_b");
  await store.addCredit([
    { id: "c1", shop_id: "shop-a", customer: "Meena", amount: 200, ts: NOW.toISOString(), source: "web" },
    { id: "c2", shop_id: "shop-a", customer: " meena ", amount: -50, ts: NOW.toISOString(), source: "web" },
    { id: "c3", shop_id: "shop-a", customer: "Raju", amount: 80, ts: NOW.toISOString(), source: "web" },
  ]);
  await store.addAgentRun({ id: "run-1", shop_id: "shop-a", channel: "web", input: "Meena ne 200 udhaar liya", steps: [], output: "ok", created_at: NOW.toISOString() });
});

describe("download my data", () => {
  it("includes the shop's records and khata, and never the password hash or link code", async () => {
    const data = await exportShopData(store, "shop-a", "user-a", NOW);
    expect(data.account).toEqual({ username: "owner_a", created_at: NOW.toISOString() });
    expect(data.khata).toHaveLength(3);
    expect(data.bot_conversations).toHaveLength(1);
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/password_hash|scrypt|link_code/);
  });

  it("doesn't show another shop's login", async () => {
    expect((await exportShopData(store, "shop-a", "user-b", NOW)).account).toBeNull();
  });
});

describe("customers' khata", () => {
  it("groups by customer and erases every entry for one customer, whatever the spacing or case", async () => {
    expect(await khataByCustomer(store, "shop-a")).toEqual([
      { customer: "Meena", entries: 2, balance: 150 },
      { customer: "Raju", entries: 1, balance: 80 },
    ]);
    expect(await deleteKhataCustomer(store, "shop-a", "MEENA")).toBe(2);
    expect((await store.listCredit("shop-a")).map((c) => c.customer)).toEqual(["Raju"]);
  });

  it("can't change a demo shop's khata or another shop's", async () => {
    await expect(deleteKhataCustomer(store, "shop-sharma", "anyone")).rejects.toThrow(/demo/i);
    await expect(deleteKhataCustomer(store, "shop-b", "Raju")).rejects.toThrow(/no khata/i);
  });
});

describe("delete my account (shop)", () => {
  it("needs the shop's own login and its password", async () => {
    await expect(deleteShop(store, "shop-a", "user-b", PASSWORD)).rejects.toThrow(/own login/);
    await expect(deleteShop(store, "shop-a", "user-a", "wrong password")).rejects.toThrow(/password/);
    await expect(deleteShop(store, "shop-sharma", null, PASSWORD)).rejects.toThrow(/demo/i);
    expect(await store.getShop("shop-a")).not.toBeNull();
  });

  it("waits while a payment with another shop is open", async () => {
    await store.addPayment(payment({ status: "claimed" }));
    await expect(deleteShop(store, "shop-a", "user-a", PASSWORD)).rejects.toThrow(/payments are still open/);
    await expect(deleteShop(store, "shop-b", "user-b", PASSWORD)).rejects.toThrow(/payments are still open/);
  });

  it("erases the shop, its login, khata and bot logs, and leaves other shops alone", async () => {
    await deleteShop(store, "shop-a", "user-a", PASSWORD);
    expect(await store.getShop("shop-a")).toBeNull();
    expect(await store.findUserByUsername("owner_a")).toBeNull();
    expect(await store.listCredit("shop-a")).toEqual([]);
    expect(await store.listAgentRuns("shop-a")).toEqual([]);
    expect(await store.getShop("shop-b")).not.toBeNull();
    expect(await store.findUserByUsername("owner_b")).not.toBeNull();
  });
});

describe("delete my account (porter)", () => {
  const form = { username: "ravi_auto", password: PASSWORD, name: "Ravi Kumar", phone: "9845012345", vehicle: "three_wheeler" as const, vehicle_number: "KA01AB1234", pincode: "560095" };

  it("waits for open delivery fees, then erases the porter and removes their details from shops' payments", async () => {
    const { porter, user } = await registerPorter(store, form, NOW);
    await store.addPayment(payment({ id: "fee-1", kind: "delivery", payee_kind: "porter", payee_id: porter.id, payee_name: "Ravi Kumar", payee_upi: "ravi@demoupi" }));
    await expect(deletePorter(store, porter.id, user.id, PASSWORD)).rejects.toThrow(/still open/);

    await store.updatePayment("fee-1", { status: "confirmed" }, "pending");
    await deletePorter(store, porter.id, user.id, PASSWORD);
    expect(await store.getPorter(porter.id)).toBeNull();
    expect(await store.findUserByUsername("ravi_auto")).toBeNull();
    expect(await store.getPayment("fee-1")).toMatchObject({ payee_name: "Deleted porter", payee_upi: null, status: "confirmed" });
  });
});

describe("retention", () => {
  it("deletes bot logs and bill photos older than the cut-off only", async () => {
    await store.addAgentRun({ id: "run-old", shop_id: "shop-a", channel: "web", input: "old", steps: [], output: "", created_at: "2025-01-01T00:00:00Z" });
    await store.addBill({ id: "bill-old", shop_id: "shop-a", distributor_id: null, distributor_name: "D", bill_date: "2026-01-01", total: 1, image_path: "bills/shop-a/old.jpg", parsed: {}, created_at: "2026-01-01T00:00:00Z" });
    await store.addBill({ id: "bill-new", shop_id: "shop-a", distributor_id: null, distributor_name: "D", bill_date: "2026-12-01", total: 1, image_path: "bills/shop-a/new.jpg", parsed: {}, created_at: "2026-12-01T00:00:00Z" });

    expect(await store.purgeAgentRuns("2025-11-09T00:00:00Z")).toBe(1);
    expect((await store.listAgentRuns("shop-a")).map((r) => r.id)).toEqual(["run-1"]);

    expect(await store.purgeBillPhotos("2026-09-10T00:00:00Z")).toBe(1);
    const bills = await store.listBills("shop-a");
    expect(bills.find((b) => b.id === "bill-old")).toMatchObject({ image_path: null, total: 1 });
    expect(bills.find((b) => b.id === "bill-new")?.image_path).toBe("bills/shop-a/new.jpg");
  });
});

describe("voice (notice 2026-12-10)", () => {
  it("export says recordings aren't stored and shows the voice setting; retention never keeps recordings", async () => {
    const { RETENTION } = await import("@/lib/privacy");
    await store.updateShop("shop-a", { voice_replies: false });
    const out = await exportShopData(store, "shop-a", "user-a", NOW);
    expect(out.voice).toEqual({ voice_replies: false, recordings_stored: false });
    expect(RETENTION.voiceRecordingsDays).toBe(0);
    expect(RETENTION.voiceReplyClipsHours).toBeLessThanOrEqual(24);
  });
});
