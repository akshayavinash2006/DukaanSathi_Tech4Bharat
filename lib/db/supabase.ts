import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { ListingFilter, PaymentFilter, SeedData, Store } from "./store";
import type { AgentRun, AppUser, DealStatus, Distributor, JointProposal, Listing, MarketDeal, MarketPayment, Order, OrderStatus, PaymentEvent, PaymentReport, PaymentStatus, Porter, Shop, Sku, TransportBooking, UpiChange } from "../types";

/** Private bucket for spoken bot replies (migration 0011). */
const VOICE_BUCKET = "voice-replies";

// Server-only. Uses the service-role key; every table has RLS enabled with no
// public policies, so the anon key can read nothing. Never import from a client component.

const PAGE = 1000;

export class SupabaseStore implements Store {
  readonly kind = "supabase" as const;
  private db: SupabaseClient;

  constructor(url: string, serviceKey: string) {
    this.db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }

  private async all<T>(table: string, col: string, val: string, order?: string): Promise<T[]> {
    const out: T[] = [];
    for (let from = 0; ; from += PAGE) {
      let q = this.db.from(table).select("*").eq(col, val).range(from, from + PAGE - 1);
      if (order) q = q.order(order, { ascending: true });
      const { data, error } = await q;
      if (error) throw new Error(`${table}: ${error.message}`);
      out.push(...((data ?? []) as T[]));
      if (!data || data.length < PAGE) break;
    }
    return out;
  }

  private async insert(table: string, rows: object[]) {
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await this.db.from(table).insert(rows.slice(i, i + 500));
      if (error) throw new Error(`${table}: ${error.message}`);
    }
  }

  async listShops() {
    const { data, error } = await this.db.from("shops").select("*").order("created_at");
    if (error) throw new Error(error.message);
    return (data ?? []) as Shop[];
  }
  async getShop(id: string) {
    const { data, error } = await this.db.from("shops").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Shop) ?? null;
  }
  async findShopByPhone(phone: string) {
    const { data, error } = await this.db.from("shops").select("*").eq("owner_phone", phone).limit(1).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Shop) ?? null;
  }
  async findShopByTelegram(chatId: string) {
    const { data, error } = await this.db.from("shops").select("*").eq("telegram_chat_id", chatId).limit(1).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Shop) ?? null;
  }
  async findShopByLinkCode(code: string) {
    const { data, error } = await this.db.from("shops").select("*").eq("link_code", code).limit(1).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Shop) ?? null;
  }
  async createShop(shop: Shop, distributors: Distributor[]) {
    await this.insert("shops", [shop]);
    await this.insert("distributors", distributors);
  }
  async deleteNewShop(id: string) {
    const { error: e1 } = await this.db.from("distributors").delete().eq("shop_id", id);
    if (e1) throw new Error(`deleteNewShop distributors: ${e1.message}`);
    const { error: e2 } = await this.db.from("shops").delete().eq("id", id).eq("is_demo", false);
    if (e2) throw new Error(`deleteNewShop shops: ${e2.message}`);
  }
  async createUser(user: AppUser) {
    await this.insert("app_users", [user]);
  }
  async findUserByUsername(username: string) {
    const { data, error } = await this.db.from("app_users").select("*").eq("username", username).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as AppUser) ?? null;
  }
  async getUser(id: string) {
    const { data, error } = await this.db.from("app_users").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as AppUser) ?? null;
  }
  async createPorter(p: Porter) {
    const { error } = await this.db.from("porters").insert(p);
    if (error) throw this.paymentsError(`porters: ${error.message}`);
  }
  async getPorter(id: string) {
    const { data, error } = await this.db.from("porters").select("*").eq("id", id).maybeSingle();
    if (error) throw this.paymentsError(`porters: ${error.message}`);
    return (data as Porter) ?? null;
  }
  async listPorters(f: { clusterId?: string } = {}) {
    let q = this.db.from("porters").select("*");
    if (f.clusterId) q = q.eq("cluster_id", f.clusterId);
    const { data, error } = await q.order("created_at", { ascending: true }).limit(500);
    if (error) throw this.paymentsError(`porters: ${error.message}`);
    return (data ?? []) as Porter[];
  }
  async updatePorter(id: string, patch: Partial<Porter>) {
    const { id: _ignore, ...rest } = patch;
    const { error } = await this.db.from("porters").update(rest).eq("id", id);
    if (error) throw this.paymentsError(`porters: ${error.message}`);
  }
  async updateShop(id: string, patch: Partial<Shop>) {
    const { id: _ignore, ...rest } = patch;
    const { error } = await this.db.from("shops").update(rest).eq("id", id);
    if (error) throw new Error(error.message);
  }

  async listCustomSkus(shopId: string) {
    return this.all<Sku>("custom_skus", "shop_id", shopId);
  }
  async addCustomSku(sku: Sku) {
    await this.insert("custom_skus", [sku]);
  }
  async listAliases(shopId: string) {
    const { data, error } = await this.db.from("sku_aliases").select("*").or(`shop_id.eq.${shopId},shop_id.is.null`);
    if (error) throw new Error(error.message);
    return data ?? [];
  }
  async addAliases(aliases: Parameters<Store["addAliases"]>[0]) {
    if (!aliases.length) return;
    const { error } = await this.db.from("sku_aliases").upsert(aliases, { onConflict: "shop_id,alias,sku_id", ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }

  async listDistributors(shopId: string) {
    return this.all<Parameters<Store["addDistributor"]>[0]>("distributors", "shop_id", shopId);
  }
  async addDistributor(d: Parameters<Store["addDistributor"]>[0]) {
    await this.insert("distributors", [d]);
  }

  async listBatches(shopId: string) {
    return this.all<Parameters<Store["addBatches"]>[0][number]>("batches", "shop_id", shopId, "purchased_at");
  }
  async addBatches(b: Parameters<Store["addBatches"]>[0]) {
    await this.insert("batches", b);
  }

  async listEvents(shopId: string) {
    return this.all<Parameters<Store["addEvents"]>[0][number]>("stock_events", "shop_id", shopId, "ts");
  }
  async addEvents(e: Parameters<Store["addEvents"]>[0]) {
    try {
      await this.insert("stock_events", e);
    } catch (err) {
      // Before migration 0013 there's no unit_price column: still record the sale (valued at MRP).
      if (!e.some((x) => x.unit_price != null) || !/unit_price/.test((err as Error).message)) throw err;
      console.warn("stock_events.unit_price is missing; run supabase/migrations/0013_sale_prices.sql");
      await this.insert("stock_events", e.map(({ unit_price: _p, ...rest }) => rest));
    }
  }

  async addBill(b: Parameters<Store["addBill"]>[0]) {
    await this.insert("bills", [b]);
  }
  async listBills(shopId: string, limit = 50) {
    const { data, error } = await this.db.from("bills").select("*").eq("shop_id", shopId).order("created_at", { ascending: false }).limit(limit);
    if (error) throw new Error(error.message);
    return data ?? [];
  }

  async listCredit(shopId: string) {
    return this.all<Parameters<Store["addCredit"]>[0][number]>("credit_ledger", "shop_id", shopId);
  }
  async addCredit(c: Parameters<Store["addCredit"]>[0]) {
    await this.insert("credit_ledger", c);
  }
  async deleteCredit(shopId: string, id: string) {
    const { data, error } = await this.db.from("credit_ledger").delete().eq("shop_id", shopId).eq("id", id).select("id");
    if (error) throw new Error(`credit_ledger: ${error.message}`);
    return (data ?? []).length > 0;
  }

  async listOrders(shopId: string, limit = 100) {
    const { data, error } = await this.db.from("orders").select("*").eq("shop_id", shopId).order("created_at", { ascending: false }).limit(limit);
    if (error) throw new Error(error.message);
    return (data ?? []) as Order[];
  }
  async getOrder(id: string) {
    const { data, error } = await this.db.from("orders").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Order) ?? null;
  }
  async addOrder(o: Order) {
    await this.insert("orders", [o]);
  }
  /** Conditional update: only applies if the order is still in `expectStatus`. */
  async updateOrder(id: string, patch: Partial<Order>, expectStatus?: OrderStatus) {
    const { id: _ignore, ...rest } = patch;
    let q = this.db.from("orders").update(rest).eq("id", id);
    if (expectStatus) q = q.eq("status", expectStatus);
    const { data, error } = await q.select("id");
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  }

  async listListings(f: ListingFilter = {}) {
    let q = this.db.from("market_listings").select("*").order("created_at", { ascending: false }).limit(500);
    if (f.sellerIds) q = q.in("seller_shop_id", f.sellerIds);
    if (f.status) q = q.eq("status", f.status);
    const { data, error } = await q;
    if (error) throw new Error(`market_listings: ${error.message}`);
    return (data ?? []) as Listing[];
  }
  async getListing(id: string) {
    const { data, error } = await this.db.from("market_listings").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Listing) ?? null;
  }
  async addListing(l: Listing) {
    await this.insert("market_listings", [l]);
  }
  async updateListing(id: string, patch: Partial<Listing>, expect: Partial<Pick<Listing, "status" | "qty_available">> = {}) {
    const { id: _ignore, ...rest } = patch;
    let q = this.db.from("market_listings").update(rest).eq("id", id);
    if (expect.status !== undefined) q = q.eq("status", expect.status);
    if (expect.qty_available !== undefined) q = q.eq("qty_available", expect.qty_available);
    const { data, error } = await q.select("id");
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  }
  async listDeals(shopId: string) {
    const { data, error } = await this.db
      .from("market_deals")
      .select("*")
      .or(`buyer_shop_id.eq.${shopId},seller_shop_id.eq.${shopId}`)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw new Error(`market_deals: ${error.message}`);
    return (data ?? []) as MarketDeal[];
  }
  async getDeal(id: string) {
    const { data, error } = await this.db.from("market_deals").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as MarketDeal) ?? null;
  }
  async addDeal(x: MarketDeal) {
    await this.insert("market_deals", [x]);
  }
  async updateDeal(id: string, patch: Partial<MarketDeal>, expectStatus?: DealStatus) {
    const { id: _ignore, ...rest } = patch;
    let q = this.db.from("market_deals").update(rest).eq("id", id);
    if (expectStatus) q = q.eq("status", expectStatus);
    const { data, error } = await q.select("id");
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  }
  async flipDealFlag(id: string, flag: "reserved" | "stock_moved", from: boolean) {
    const { data, error } = await this.db.from("market_deals").update({ [flag]: !from }).eq("id", id).eq(flag, from).select("id");
    if (error) throw this.paymentsError(`market_deals: ${error.message}`);
    return (data ?? []).length > 0;
  }
  async setDealTransport(id: string, transport: TransportBooking, expectId: string | null) {
    let q = this.db.from("market_deals").update({ transport }).eq("id", id).eq("status", "accepted");
    q = expectId === null ? q.is("transport", null) : q.eq("transport->>id", expectId);
    const { data, error } = await q.select("id");
    if (error) {
      if (/transport/.test(error.message)) throw new Error("Vehicle booking needs the database update in supabase/migrations/0004_transport.sql");
      throw new Error(error.message);
    }
    return (data ?? []).length > 0;
  }

  private paymentsError(message: string): Error {
    // Only a missing table or column means the migration; anything else keeps its real cause.
    return /schema cache|does not exist/i.test(message) ? new Error("Payments need the database update in supabase/migrations/0009_upi_payments.sql") : new Error(message);
  }
  async listPayments(f: PaymentFilter) {
    // Page through everything: a capped read would drop the newest (still pending) payments.
    const PAGE = 1000;
    const out: MarketPayment[] = [];
    for (let from = 0; ; from += PAGE) {
      let q = this.db.from("market_payments").select("*");
      q = "dealId" in f ? q.eq("deal_id", f.dealId) : "payer" in f ? q.eq("payer_shop_id", f.payer) : q.eq("payee_kind", f.payee.kind).eq("payee_id", f.payee.id);
      const { data, error } = await q.order("created_at", { ascending: true }).order("id").range(from, from + PAGE - 1);
      if (error) throw this.paymentsError(`market_payments: ${error.message}`);
      out.push(...((data ?? []) as MarketPayment[]));
      if ((data ?? []).length < PAGE) return out;
    }
  }
  async addPayment(p: MarketPayment) {
    const { error } = await this.db.from("market_payments").insert(p);
    if (error) throw this.paymentsError(`market_payments: ${error.message}`);
  }
  async getPayment(id: string) {
    const { data, error } = await this.db.from("market_payments").select("*").eq("id", id).maybeSingle();
    if (error) throw this.paymentsError(`market_payments: ${error.message}`);
    return (data as MarketPayment) ?? null;
  }
  async updatePayment(id: string, patch: Partial<MarketPayment>, expectStatus: PaymentStatus) {
    const { id: _ignore, ...rest } = patch;
    const { data, error } = await this.db.from("market_payments").update(rest).eq("id", id).eq("status", expectStatus).select("id");
    if (error) throw this.paymentsError(`market_payments: ${error.message}`);
    return (data ?? []).length > 0;
  }
  async bindUtr(utr: string, paymentId: string) {
    const { error } = await this.db.from("payment_utrs").insert({ utr, payment_id: paymentId });
    if (!error) return "new" as const;
    if (error.code !== "23505") throw this.paymentsError(`payment_utrs: ${error.message}`);
    const { data, error: e2 } = await this.db.from("payment_utrs").select("payment_id").eq("utr", utr).maybeSingle();
    if (e2) throw this.paymentsError(`payment_utrs: ${e2.message}`);
    return (data as { payment_id: string } | null)?.payment_id === paymentId ? ("same" as const) : ("taken" as const);
  }
  async unbindUtr(utr: string, paymentId: string) {
    const { error } = await this.db.from("payment_utrs").delete().eq("utr", utr).eq("payment_id", paymentId);
    if (error) throw this.paymentsError(`payment_utrs: ${error.message}`);
  }
  async listUpiChanges(ownerKind: UpiChange["owner_kind"], ownerId: string) {
    const { data, error } = await this.db.from("upi_id_changes").select("*").eq("owner_kind", ownerKind).eq("owner_id", ownerId).order("at", { ascending: true });
    if (error) throw this.paymentsError(`upi_id_changes: ${error.message}`);
    return (data ?? []) as UpiChange[];
  }
  async addUpiChange(c: UpiChange) {
    const { error } = await this.db.from("upi_id_changes").insert(c);
    if (error) throw this.paymentsError(`upi_id_changes: ${error.message}`);
  }
  async listPaymentReports(paymentId: string) {
    const { data, error } = await this.db.from("payment_reports").select("*").eq("payment_id", paymentId).order("created_at", { ascending: true });
    if (error) throw this.paymentsError(`payment_reports: ${error.message}`);
    return (data ?? []) as PaymentReport[];
  }
  async addPaymentReport(r: PaymentReport) {
    const { error } = await this.db.from("payment_reports").insert(r);
    if (error) throw this.paymentsError(`payment_reports: ${error.message}`);
  }
  async listPaymentEvents(paymentId: string) {
    const { data, error } = await this.db.from("payment_events").select("*").eq("payment_id", paymentId).order("at", { ascending: true });
    if (error) throw this.paymentsError(`payment_events: ${error.message}`);
    return (data ?? []) as PaymentEvent[];
  }
  async addPaymentEvent(e: PaymentEvent) {
    const { error } = await this.db.from("payment_events").insert(e);
    if (error) throw this.paymentsError(`payment_events: ${error.message}`);
  }

  async addAgentRun(r: AgentRun) {
    await this.insert("agent_runs", [r]);
  }
  async listAgentRuns(shopId: string, limit = 20) {
    const { data, error } = await this.db.from("agent_runs").select("*").eq("shop_id", shopId).order("created_at", { ascending: false }).limit(limit);
    if (error) throw new Error(error.message);
    return (data ?? []) as AgentRun[];
  }

  private jointError(message: string): Error {
    return /joint_proposals/.test(message) ? new Error("Joint orders need the database update in supabase/migrations/0008_joint_orders.sql") : new Error(message);
  }
  async listJointProposals() {
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const { data, error } = await this.db.from("joint_proposals").select("*").gte("created_at", since).order("created_at", { ascending: false }).limit(200);
    if (error) throw this.jointError(`joint_proposals: ${error.message}`);
    return (data ?? []) as JointProposal[];
  }
  async getJointProposal(id: string) {
    const { data, error } = await this.db.from("joint_proposals").select("*").eq("id", id).maybeSingle();
    if (error) throw this.jointError(`joint_proposals: ${error.message}`);
    return (data as JointProposal) ?? null;
  }
  async addJointProposal(p: JointProposal) {
    const { error } = await this.db.from("joint_proposals").insert(p);
    if (error) throw this.jointError(`joint_proposals: ${error.message}`);
  }
  async updateJointProposal(id: string, patch: Partial<JointProposal>, expectVersion: number) {
    const { id: _i, version: _v, ...rest } = patch;
    const { data, error } = await this.db.from("joint_proposals").update({ ...rest, version: expectVersion + 1 }).eq("id", id).eq("version", expectVersion).select("id");
    if (error) throw this.jointError(`joint_proposals: ${error.message}`);
    return (data ?? []).length > 0;
  }

  async uploadImage(path: string, data: Uint8Array, contentType: string) {
    const { error } = await this.db.storage.from("bills").upload(path, data, { contentType, upsert: false });
    if (error) throw new Error(`upload: ${error.message}`);
    return `bills/${path}`;
  }

  /** Storage paths are saved as "bills/<path>"; the storage API wants them without the bucket. */
  private async removeImages(paths: string[]) {
    const keys = paths.map((p) => p.replace(/^bills\//, ""));
    for (let i = 0; i < keys.length; i += 500) {
      const { error } = await this.db.storage.from("bills").remove(keys.slice(i, i + 500));
      if (error) throw new Error(`storage: ${error.message}`);
    }
  }
  async putVoiceClip(shopId: string, mp3: Buffer) {
    const path = `${shopId}/${Date.now()}-${crypto.randomUUID()}.mp3`;
    const { error } = await this.db.storage.from(VOICE_BUCKET).upload(path, mp3, { contentType: "audio/mpeg", upsert: false });
    if (error) throw new Error(`voice clip: ${error.message}`);
    return path;
  }
  async getVoiceClip(path: string) {
    const { data, error } = await this.db.storage.from(VOICE_BUCKET).download(path);
    if (error || !data) return null;
    return Buffer.from(await data.arrayBuffer());
  }
  async deleteVoiceClip(path: string) {
    const { error } = await this.db.storage.from(VOICE_BUCKET).remove([path]);
    if (error) throw new Error(`voice clip: ${error.message}`);
  }
  /** Clips sit in one folder per shop, named "<created ms>-<uuid>.mp3", so age comes from the name. */
  private async listVoiceClips(prefix?: string): Promise<{ path: string; ms: number }[]> {
    const folders = prefix ? [prefix] : ((await this.db.storage.from(VOICE_BUCKET).list("", { limit: 1000 })).data ?? []).map((f) => f.name);
    const out: { path: string; ms: number }[] = [];
    for (const folder of folders) {
      const { data, error } = await this.db.storage.from(VOICE_BUCKET).list(folder, { limit: 1000 });
      if (error) throw new Error(`voice clips: ${error.message}`);
      for (const f of data ?? []) if (f.name.endsWith(".mp3")) out.push({ path: `${folder}/${f.name}`, ms: Number(f.name.split("-")[0]) || 0 });
    }
    return out;
  }
  async purgeVoiceClips(before: string) {
    const cutoff = Date.parse(before);
    const old = (await this.listVoiceClips()).filter((c) => c.ms < cutoff).map((c) => c.path);
    for (let i = 0; i < old.length; i += 500) {
      const { error } = await this.db.storage.from(VOICE_BUCKET).remove(old.slice(i, i + 500));
      if (error) throw new Error(`voice clips: ${error.message}`);
    }
    return old.length;
  }
  async deleteShopAccount(id: string) {
    const clips = await this.listVoiceClips(id).catch(() => []);
    if (clips.length) await this.db.storage.from(VOICE_BUCKET).remove(clips.map((c) => c.path));
    const { data: photos, error } = await this.db.from("bills").select("image_path").eq("shop_id", id).not("image_path", "is", null);
    if (error) throw new Error(`bills: ${error.message}`);
    await this.removeImages((photos ?? []).map((b: { image_path: string }) => b.image_path));
    const { error: ue } = await this.db.from("upi_id_changes").delete().eq("owner_kind", "shop").eq("owner_id", id);
    if (ue) throw new Error(`upi_id_changes: ${ue.message}`);
    // Every other table cascades from shops (see supabase/migrations).
    const { error: se } = await this.db.from("shops").delete().eq("id", id).eq("is_demo", false);
    if (se) throw new Error(`shops: ${se.message}`);
  }
  async deletePorterAccount(id: string) {
    const { error: ue } = await this.db.from("upi_id_changes").delete().eq("owner_kind", "porter").eq("owner_id", id);
    if (ue) throw new Error(`upi_id_changes: ${ue.message}`);
    // app_users.porter_id cascades.
    const { error } = await this.db.from("porters").delete().eq("id", id);
    if (error) throw new Error(`porters: ${error.message}`);
  }
  async purgeAgentRuns(before: string) {
    const { count, error } = await this.db.from("agent_runs").delete({ count: "exact" }).lt("created_at", before);
    if (error) throw new Error(`agent_runs: ${error.message}`);
    return count ?? 0;
  }
  async purgeBillPhotos(before: string) {
    let n = 0;
    for (;;) {
      const { data, error } = await this.db.from("bills").select("id,image_path").lt("created_at", before).not("image_path", "is", null).limit(500);
      if (error) throw new Error(`bills: ${error.message}`);
      const rows = (data ?? []) as { id: string; image_path: string }[];
      if (!rows.length) return n;
      await this.removeImages(rows.map((r) => r.image_path));
      const { error: ue } = await this.db.from("bills").update({ image_path: null }).in("id", rows.map((r) => r.id));
      if (ue) throw new Error(`bills: ${ue.message}`);
      n += rows.length;
    }
  }

  async resetDemo(data: SeedData) {
    const { data: demoRows, error } = await this.db.from("shops").select("id").eq("is_demo", true);
    if (error) throw new Error(`resetDemo: ${error.message}`);
    const seedIds = new Set(data.shops.map((s) => s.id));
    const ids = [...new Set([...(demoRows ?? []).map((r: { id: string }) => r.id), ...seedIds])];
    const del = async (t: string, col: string, vals: string[]) => {
      for (let i = 0; i < vals.length; i += 200) {
        const { error: e } = await this.db.from(t).delete().in(col, vals.slice(i, i + 200));
        if (e) throw new Error(`resetDemo ${t}: ${e.message}`);
      }
    };
    if (ids.length) {
      // Deals with a real shop on the other side belong to that shop too: keep them and their listings.
      // Demo shop rows are therefore updated in place (upsert below), never deleted, since deleting
      // a shop cascades to every deal and listing that references it.
      const deals: { id: string; listing_id: string; seller_shop_id: string; buyer_shop_id: string }[] = [];
      for (const c of ["buyer_shop_id", "seller_shop_id"]) {
        const { data: rows, error: e } = await this.db.from("market_deals").select("id,listing_id,seller_shop_id,buyer_shop_id").in(c, ids);
        if (e) throw new Error(`resetDemo market_deals: ${e.message}`);
        deals.push(...((rows ?? []) as typeof deals));
      }
      const demo = new Set(ids);
      const real = deals.filter((x) => !demo.has(x.seller_shop_id) || !demo.has(x.buyer_shop_id));
      const keptDeals = new Set(real.map((x) => x.id));
      const keptListings = new Set(real.map((x) => x.listing_id));
      await del("market_deals", "id", [...new Set(deals.map((x) => x.id))].filter((id) => !keptDeals.has(id)));
      const { data: listings, error: le } = await this.db.from("market_listings").select("id").in("seller_shop_id", ids);
      if (le) throw new Error(`resetDemo market_listings: ${le.message}`);
      await del("market_listings", "id", (listings ?? []).map((l: { id: string }) => l.id).filter((id) => !keptListings.has(id)));
      for (const t of ["agent_runs", "orders", "credit_ledger", "stock_events", "batches", "bills", "sku_aliases", "custom_skus", "distributors", "app_users"]) {
        await del(t, "shop_id", ids);
      }
      // Joint orders the demo shops started. Best effort: the table only exists after migration 0008.
      await del("joint_proposals", "shop_id", ids).catch((e) => console.warn(String(e)));
      // Old demo shops the new seed doesn't have.
      await del("shops", "id", ids.filter((id) => !seedIds.has(id)));
    }
    try {
      const { error: ue } = await this.db.from("shops").upsert(data.shops, { onConflict: "id" });
      if (ue) throw new Error(`shops: ${ue.message}`);
      await this.insertSeedRows(data);
    } catch (e) {
      // No transactions over the REST API. Rather than leave half-filled demo shops (which
      // ensureSeeded would take as seeded), remove them so the next request seeds from scratch.
      await this.db.from("shops").delete().in("id", [...seedIds]).then(({ error: ce }) => ce && console.error("resetDemo cleanup failed", ce.message));
      throw e;
    }
  }

  /** Everything in the seed except the shops themselves. */
  private async insertSeedRows(data: SeedData) {
    await this.insert("distributors", data.distributors);
    await this.insert("custom_skus", data.customSkus);
    await this.insert("sku_aliases", data.aliases);
    await this.insert("bills", data.bills);
    await this.insert("batches", data.batches);
    await this.insert("stock_events", data.events);
    await this.insert("credit_ledger", data.credit);
    await this.insert("orders", data.orders);
    await this.insert("market_listings", data.listings);
    await this.insert("market_deals", data.deals);
  }

  /**
   * The demo shop rows double as a lock: a plain insert succeeds for exactly one instance
   * (the ids are primary keys). They go in with is_demo=false, so ensureSeeded elsewhere keeps
   * waiting, and are flipped to demo only once everything else is in.
   */
  async seedDemo(data: SeedData, retried = false): Promise<"seeded" | "busy"> {
    const ids = data.shops.map((s) => s.id);
    const now = new Date().toISOString();
    const { error } = await this.db.from("shops").insert(data.shops.map((s) => ({ ...s, is_demo: false, created_at: now })));
    if (error) {
      if (error.code !== "23505") throw new Error(`seed shops: ${error.message}`);
      // Another instance holds the lock. If it died mid-seed (rows old and never flipped), clear them and try once more.
      const { data: rows, error: re } = await this.db.from("shops").select("id,is_demo,created_at").in("id", ids);
      if (re) throw new Error(`seed shops: ${re.message}`);
      const stale = (rows ?? []).length > 0 && (rows as { is_demo: boolean; created_at: string }[]).every((r) => !r.is_demo && Date.now() - Date.parse(r.created_at) > 2 * 60_000);
      if (stale && !retried) {
        await this.db.from("shops").delete().in("id", ids).eq("is_demo", false);
        return this.seedDemo(data, true);
      }
      return "busy";
    }
    try {
      await this.insertSeedRows(data);
      for (const s of data.shops) {
        const { error: fe } = await this.db.from("shops").update({ is_demo: true, created_at: s.created_at }).eq("id", s.id);
        if (fe) throw new Error(`seed shops: ${fe.message}`);
      }
    } catch (e) {
      await this.db.from("shops").delete().in("id", ids).then(({ error: ce }) => ce && console.error("seed cleanup failed", ce.message));
      throw e;
    }
    return "seeded";
  }

  private schemaOk = false;
  async checkSchema() {
    if (this.schemaOk) return;
    const a = await this.db.from("shops").select("id,is_demo,link_code,link_code_expires,lat,lng,market_radius_km,share_insights,upi_id,upi_updated_at,privacy_notice_version,privacy_consent_at,voice_replies").limit(1);
    if (a.error) throw new Error(`schema: ${a.error.message}`);
    const b = await this.db.from("app_users").select("id").limit(1);
    if (b.error) throw new Error(`schema: ${b.error.message}`);
    const c = await this.db.from("market_deals").select("id").limit(1);
    if (c.error) throw new Error(`schema: ${c.error.message}`);
    const d = await this.db.from("market_listings").select("id").limit(1);
    if (d.error) throw new Error(`schema: ${d.error.message}`);
    this.schemaOk = true;
  }
}
