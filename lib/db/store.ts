import type {
  AgentRun,
  AppUser,
  Porter,
  Batch,
  Bill,
  CreditEntry,
  DealStatus,
  Distributor,
  JointProposal,
  Listing,
  MarketDeal,
  MarketPayment,
  Order,
  PaymentEvent,
  PaymentReport,
  PaymentStatus,
  OrderStatus,
  Shop,
  Sku,
  SkuAlias,
  StockEvent,
  TransportBooking,
  UpiChange,
} from "../types";

export interface SeedData {
  shops: Shop[];
  distributors: Distributor[];
  batches: Batch[];
  events: StockEvent[];
  bills: Bill[];
  credit: CreditEntry[];
  orders: Order[];
  aliases: SkuAlias[];
  customSkus: Sku[];
  listings: Listing[];
  deals: MarketDeal[];
}

/** A deal's payments, or every payment owed to one shop or porter. */
export type PaymentFilter = { dealId: string } | { payer: string } | { payee: { kind: "shop" | "porter"; id: string } };

export interface ListingFilter {
  sellerIds?: string[];
  status?: Listing["status"];
}

/** Persistence boundary. Supabase in production, in-memory for local/demo. */
export interface Store {
  readonly kind: "supabase" | "memory";

  /**
   * First-time demo seeding, safe when several server instances start at once: exactly one
   * of them seeds ("seeded"); the others get "busy" and should wait for the demo to appear.
   */
  seedDemo(data: SeedData): Promise<"seeded" | "busy">;
  listShops(): Promise<Shop[]>;
  getShop(id: string): Promise<Shop | null>;
  findShopByPhone(phone: string): Promise<Shop | null>;
  findShopByLinkCode(code: string): Promise<Shop | null>;
  findShopByTelegram(chatId: string): Promise<Shop | null>;
  createShop(shop: Shop, distributors: Distributor[]): Promise<void>;
  /** Undo createShop for a brand-new shop (sign-up rollback). Only removes the shop and its distributors. */
  deleteNewShop(id: string): Promise<void>;
  updateShop(id: string, patch: Partial<Shop>): Promise<void>;

  createUser(user: AppUser): Promise<void>;
  findUserByUsername(username: string): Promise<AppUser | null>;
  getUser(id: string): Promise<AppUser | null>;

  /** Porters (delivery drivers with their own login). */
  createPorter(p: Porter): Promise<void>;
  getPorter(id: string): Promise<Porter | null>;
  /** All porters, or those in one cluster (PIN code). */
  listPorters(f?: { clusterId?: string }): Promise<Porter[]>;
  updatePorter(id: string, patch: Partial<Porter>): Promise<void>;

  listCustomSkus(shopId: string): Promise<Sku[]>;
  addCustomSku(sku: Sku): Promise<void>;
  listAliases(shopId: string): Promise<SkuAlias[]>;
  addAliases(aliases: SkuAlias[]): Promise<void>;

  listDistributors(shopId: string): Promise<Distributor[]>;
  addDistributor(d: Distributor): Promise<void>;

  listBatches(shopId: string): Promise<Batch[]>;
  addBatches(batches: Batch[]): Promise<void>;

  listEvents(shopId: string): Promise<StockEvent[]>;
  addEvents(events: StockEvent[]): Promise<void>;

  addBill(bill: Bill): Promise<void>;
  /** Newest first. Capped for screens; pass a higher `limit` for a full export. */
  listBills(shopId: string, limit?: number): Promise<Bill[]>;

  listCredit(shopId: string): Promise<CreditEntry[]>;
  addCredit(entries: CreditEntry[]): Promise<void>;
  /** Removes one khata entry of this shop (a customer's correction or erasure). False if not found. */
  deleteCredit(shopId: string, id: string): Promise<boolean>;

  /** Newest first. Capped for screens; pass a higher `limit` for a full export. */
  listOrders(shopId: string, limit?: number): Promise<Order[]>;
  getOrder(id: string): Promise<Order | null>;
  addOrder(order: Order): Promise<void>;
  updateOrder(id: string, patch: Partial<Order>, expectStatus?: OrderStatus): Promise<boolean>;

  /** Neighbour market. Writes go through lib/marketplace.ts only. */
  listListings(filter?: ListingFilter): Promise<Listing[]>;
  getListing(id: string): Promise<Listing | null>;
  addListing(listing: Listing): Promise<void>;
  /** Conditional update: applies only if every field in `expect` still matches. */
  updateListing(id: string, patch: Partial<Listing>, expect?: Partial<Pick<Listing, "status" | "qty_available">>): Promise<boolean>;
  /** Deals where the shop is buyer or seller, newest first. */
  listDeals(shopId: string): Promise<MarketDeal[]>;
  getDeal(id: string): Promise<MarketDeal | null>;
  addDeal(deal: MarketDeal): Promise<void>;
  updateDeal(id: string, patch: Partial<MarketDeal>, expectStatus?: DealStatus): Promise<boolean>;
  /** Flips a deal's flag only if it currently is `from`, atomically, so a one-time step runs once. */
  flipDealFlag(id: string, flag: "reserved" | "stock_moved", from: boolean): Promise<boolean>;
  /**
   * Sets an accepted deal's vehicle booking, only if its current booking id is
   * still `expectId` (null = none). False when someone else changed it first.
   */
  setDealTransport(id: string, transport: TransportBooking, expectId: string | null): Promise<boolean>;

  /** Market payments. Writes go through lib/marketplace.ts and lib/payments.ts only. Oldest first. */
  listPayments(filter: PaymentFilter): Promise<MarketPayment[]>;
  addPayment(p: MarketPayment): Promise<void>;
  getPayment(id: string): Promise<MarketPayment | null>;
  /** Conditional update: applies only if the payment is still in `expectStatus`. */
  updatePayment(id: string, patch: Partial<MarketPayment>, expectStatus: PaymentStatus): Promise<boolean>;
  /**
   * Ties a UTR to one payment for good (atomic: a unique key). "new" = just tied to this payment,
   * "same" = already tied to this payment, "taken" = tied to another payment.
   */
  bindUtr(utr: string, paymentId: string): Promise<"new" | "same" | "taken">;
  /** Undoes a "new" bindUtr whose claim then failed. Only removes it if it still points at `paymentId`. */
  unbindUtr(utr: string, paymentId: string): Promise<void>;
  /** UPI ID changes for one shop or porter, oldest first. */
  listUpiChanges(ownerKind: UpiChange["owner_kind"], ownerId: string): Promise<UpiChange[]>;
  addUpiChange(c: UpiChange): Promise<void>;
  listPaymentReports(paymentId: string): Promise<PaymentReport[]>;
  addPaymentReport(r: PaymentReport): Promise<void>;
  /** Append-only history of a payment, oldest first. */
  listPaymentEvents(paymentId: string): Promise<PaymentEvent[]>;
  addPaymentEvent(e: PaymentEvent): Promise<void>;

  /** Joint orders. Writes go through lib/joint.ts only. Open or recent proposals, newest first. */
  listJointProposals(): Promise<JointProposal[]>;
  getJointProposal(id: string): Promise<JointProposal | null>;
  addJointProposal(p: JointProposal): Promise<void>;
  /** Compare-and-set: applies only if the row is still at `expectVersion`, and bumps the version. */
  updateJointProposal(id: string, patch: Partial<JointProposal>, expectVersion: number): Promise<boolean>;

  addAgentRun(run: AgentRun): Promise<void>;
  listAgentRuns(shopId: string, limit?: number): Promise<AgentRun[]>;

  /**
   * Erases a real (non-demo) shop and everything that belongs to it: login, records, khata,
   * bot logs, bill photos, listings, deals and their payments. lib/account.ts checks first that
   * nothing is still open with another party.
   */
  deleteShopAccount(shopId: string): Promise<void>;
  /** Erases a porter and their login. lib/account.ts scrubs their details from shops' records first. */
  deletePorterAccount(porterId: string): Promise<void>;
  /** Retention: deletes bot logs older than `before` (ISO). Returns how many went. */
  purgeAgentRuns(before: string): Promise<number>;
  /** Retention: deletes original bill photos older than `before` (ISO), keeping what was read from them. */
  purgeBillPhotos(before: string): Promise<number>;

  /**
   * Spoken bot replies (MP3) held only until WhatsApp has fetched them: Twilio needs a URL.
   * Never the owner's own recording. Returns the clip's path ("<shopId>/<id>.mp3").
   */
  putVoiceClip(shopId: string, mp3: Buffer): Promise<string>;
  getVoiceClip(path: string): Promise<Buffer | null>;
  deleteVoiceClip(path: string): Promise<void>;
  /** Retention: deletes reply clips created before `before` (ISO). Returns how many went. */
  purgeVoiceClips(before: string): Promise<number>;

  /** Replaces the demo shops' data only. Real shops and accounts are never touched. */
  resetDemo(data: SeedData): Promise<void>;

  /** Throws if the database is missing tables/columns this version needs. */
  checkSchema(): Promise<void>;

  /** Optional: keep the original bill/khata photo. Returns the storage path. */
  uploadImage?(path: string, data: Uint8Array, contentType: string): Promise<string>;
}
