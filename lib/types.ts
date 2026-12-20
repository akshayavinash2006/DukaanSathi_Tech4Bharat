/** UI and reply languages. Keep in step with LANGS in lib/lang.ts and the check in migration 0011. */
export type Lang = "en" | "hi" | "kn" | "ta" | "te";

export type Category =
  | "staples"
  | "oil_ghee"
  | "dairy"
  | "bakery"
  | "snacks"
  | "beverages"
  | "instant_food"
  | "spices"
  | "sweets_dryfruits"
  | "pooja"
  | "personal_care"
  | "home_care";

export interface Sku {
  id: string;
  name: string;
  brand: string;
  category: Category;
  pack: string;
  mrp: number;
  cost: number; // typical landed cost per unit for the shop
  case_qty: number; // units per case / outer the distributor sells
  shelf_life_days: number;
  base_velocity: number; // typical units/day for a small kirana (seed + cold-start prior)
  aliases: string[];
  shop_id?: string | null; // set for shop-specific custom SKUs
}

export interface Shop {
  id: string;
  name: string;
  owner_name: string;
  owner_phone: string | null; // E.164, e.g. +919812345678
  locality: string;
  pincode: string;
  region: "north" | "south" | "east" | "west";
  cluster_id: string;
  cash_budget: number; // weekly purchase budget set by the owner (₹)
  language: Lang;
  open_to_joint_orders: boolean;
  /**
   * Owner agreed to include this shop in the anonymised demand view for distributors (/insights).
   * Separate from open_to_joint_orders and off by default (supabase/migrations/0006_insights_consent.sql).
   */
  share_insights?: boolean;
  /** Privacy notice version the owner agreed to at sign-up, and when (DPDP s.6). Migration 0010. */
  privacy_notice_version?: string | null;
  privacy_consent_at?: string | null;
  /** Shop location, used to find neighbours within `market_radius_km`. Null = fall back to the pincode cluster. */
  lat: number | null;
  lng: number | null;
  market_radius_km: number;
  is_demo: boolean;
  /** One-time code the owner sends on WhatsApp or Telegram ("LINK 12345678") to prove they own the number. */
  link_code: string | null;
  link_code_expires: string | null;
  /** Telegram chat linked to this shop (supabase/migrations/0005_telegram.sql). Optional so older databases keep working. */
  telegram_chat_id?: string | null;
  /** When the linked owner last messaged on WhatsApp (opens the 24-hour window). Migration 0007. */
  wa_last_inbound?: string | null;
  /**
   * Where neighbours pay this shop (name@handle). Null until the owner adds one. Migration 0009.
   * Only ever shown to the owner and to a shop that owes this shop money.
   */
  upi_id?: string | null;
  upi_updated_at?: string | null;
  /** Speak replies back when the owner talks to Saathi (voice in → voice out). Migration 0011; missing means on. */
  voice_replies?: boolean;
  created_at: string;
}

/** A shop owner's login. One account per shop for now. */
/** A login. It belongs to exactly one shop or one porter. */
export interface AppUser {
  id: string;
  username: string;
  password_hash: string; // scrypt$<salt b64>$<hash b64>
  shop_id: string | null;
  porter_id?: string | null;
  created_at: string;
}

/** A registered delivery driver (their own account). Shops nearby can book them directly. */
export interface Porter {
  id: string;
  name: string;
  phone: string; // +91XXXXXXXXXX
  vehicle: VehicleType;
  vehicle_number: string;
  pincode: string;
  cluster_id: string;
  lat: number | null;
  lng: number | null;
  /** How far from their base (or within their PIN code) they take jobs. */
  service_radius_km: number;
  upi_id: string | null;
  upi_updated_at: string | null;
  /** Bookable. False until the login is saved, or when the porter pauses. */
  active: boolean;
  created_at: string;
  /** Privacy notice version the porter agreed to at sign-up, and when (DPDP s.6). Migration 0010. */
  privacy_notice_version?: string | null;
  privacy_consent_at?: string | null;
}

export interface Distributor {
  id: string;
  shop_id: string;
  name: string;
  phone: string | null;
  kind: "distributor" | "wholesale" | "dairy";
  visit_days: number[]; // 0=Sun … 6=Sat
  lead_days: number; // days from order to delivery when not on a visit schedule
  accepts_returns: boolean;
  categories: Category[];
}

export interface Batch {
  id: string;
  shop_id: string;
  sku_id: string;
  qty_in: number;
  unit_cost: number;
  expiry_date: string | null; // YYYY-MM-DD
  purchased_at: string; // ISO
  bill_id: string | null;
  distributor_id: string | null;
}

/** transfer_out: units sold to a neighbour shop on the market (leaves stock, not a sale to customers). */
export type StockEventType = "stockout" | "level" | "sale" | "writeoff" | "transfer_out";

export interface StockEvent {
  id: string;
  shop_id: string;
  sku_id: string;
  type: StockEventType;
  qty: number;
  source: "seed" | "web" | "whatsapp" | "scan" | "upi";
  ts: string;
  /**
   * What the customer paid per unit, when known (a scanned sale bill; migration 0013). Unset
   * otherwise, and left out of inserts then, so events save before the migration is run.
   */
  unit_price?: number | null;
}

export interface Bill {
  id: string;
  shop_id: string;
  distributor_id: string | null;
  distributor_name: string;
  bill_date: string;
  total: number;
  image_path: string | null;
  parsed: unknown;
  created_at: string;
}

export interface CreditEntry {
  id: string;
  shop_id: string;
  customer: string;
  amount: number; // + credit given, − repaid
  ts: string;
  source: "seed" | "web" | "whatsapp" | "scan";
}

export type OrderStatus = "pending_approval" | "approved" | "rejected" | "cancelled";
export type Actor = "owner" | "agent" | "cron" | "system";

export interface OrderItem {
  sku_id: string;
  name: string;
  qty: number;
  unit_cost: number;
  reason: string;
}

export interface Order {
  id: string;
  shop_id: string;
  distributor_id: string | null;
  distributor_name: string;
  status: OrderStatus;
  total: number;
  items: OrderItem[];
  created_by: Actor;
  note: string | null;
  joint_group_id: string | null;
  created_at: string;
  decided_at: string | null;
  /**
   * When the owner answered "did this order arrive?" (migration 0012). Unset on new orders, so
   * inserts work before the migration is run. `receipt` says whether the goods were added to stock.
   */
  received_at?: string | null;
  receipt?: "added" | "skipped" | null;
}

export interface SkuAlias {
  id: string;
  shop_id: string | null;
  sku_id: string;
  alias: string;
}

export interface AgentStep {
  tool: string;
  args: unknown;
  result: string; // truncated JSON summary
}

export interface AgentRun {
  id: string;
  shop_id: string;
  channel: "web" | "whatsapp" | "cron";
  input: string;
  steps: AgentStep[];
  output: string;
  created_at: string;
}

export interface Festival {
  name: string;
  date: string; // YYYY-MM-DD
  lead_days: number;
  regions: string[];
  uplift: Partial<Record<Category | "default", number>>;
  approx?: boolean;
}

export type ListingReason = "near_expiry" | "slow" | "dead" | "manual";
export type ListingStatus = "active" | "sold_out" | "withdrawn" | "expired";

/** Stock one shop offers to neighbours at a discount. */
export interface Listing {
  id: string;
  seller_shop_id: string;
  sku_id: string;
  name: string;
  qty_available: number;
  unit_price: number; // what the buyer pays per unit
  seller_unit_cost: number; // seller's landed cost, for showing the discount
  mrp: number;
  expiry_date: string | null; // YYYY-MM-DD
  reason: ListingReason;
  status: ListingStatus;
  created_at: string;
  expires_at: string; // listing auto-expires (before the goods do)
}

export type DealStatus = "requested" | "accepted" | "declined" | "cancelled";

/** A buyer's request for part of a listing. The seller accepts or declines. */
export interface MarketDeal {
  id: string;
  listing_id: string;
  seller_shop_id: string;
  buyer_shop_id: string;
  sku_id: string;
  name: string;
  qty: number;
  unit_price: number;
  total: number;
  expiry_date: string | null;
  status: DealStatus;
  order_id: string | null; // buyer's approved order, set on accept
  created_at: string;
  decided_at: string | null;
  /** Goods vehicle booked to carry this deal from seller to buyer (see lib/transport.ts). */
  transport?: TransportBooking | null;
  /**
   * The units were taken off the listing when the buyer tapped Buy (migration 0009). Older
   * requests are false: they still take the units on accept.
   */
  reserved?: boolean;
  /** The units have moved into the buyer's stock (done when the goods payment is confirmed). */
  stock_moved?: boolean;
}

export type PaymentStatus = "pending" | "claimed" | "confirmed" | "cancelled";

/**
 * Money one party owes another for a market deal, paid directly over UPI (no gateway).
 * pending → claimed (payer entered the UTR) → confirmed (payee saw it arrive). "Not received"
 * sends a claim back to pending. The payee's name and UPI ID are copied in when the payment is
 * created, so later changes to the payee's UPI ID don't redirect it.
 */
export interface MarketPayment {
  id: string;
  deal_id: string;
  kind: "goods" | "delivery";
  /** The vehicle booking a delivery payment is for. */
  booking_id: string | null;
  payer_shop_id: string;
  payee_kind: "shop" | "porter";
  payee_id: string;
  payee_name: string;
  payee_upi: string | null;
  amount: number;
  status: PaymentStatus;
  /** 12-digit bank reference the payer entered with their claim. */
  utr: string | null;
  disputed: boolean;
  created_at: string;
  claimed_at: string | null;
  confirmed_at: string | null;
}

/** Who did something to a payment. */
export interface PaymentActor {
  kind: "shop" | "porter";
  id: string;
}

/** One line of a payment's append-only history: every status change, and reports. */
export interface PaymentEvent {
  id: string;
  payment_id: string;
  from_status: PaymentStatus | null;
  to_status: PaymentStatus;
  actor_kind: PaymentActor["kind"];
  actor_id: string;
  utr: string | null;
  note: string | null;
  at: string;
}

export const REPORT_REASONS = ["paid_not_acknowledged", "not_received", "wrong_amount", "wrong_payee", "goods_problem", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** "Report a problem" on a payment. Stored for follow-up; the site doesn't settle it or refund anything. */
export interface PaymentReport {
  id: string;
  payment_id: string;
  reporter_kind: PaymentActor["kind"];
  reporter_id: string;
  reason: ReportReason;
  details: string;
  created_at: string;
}

/** Audit line for every change of a shop's or porter's UPI ID. */
export interface UpiChange {
  id: string;
  owner_kind: PaymentActor["kind"];
  owner_id: string;
  old_upi: string | null;
  new_upi: string;
  /** The login that made the change (after re-entering its password). */
  user_id: string;
  at: string;
}

export type VehicleType = "two_wheeler" | "three_wheeler" | "tata_ace" | "pickup_8ft" | "truck_14ft";

/** Final, locked fare for a booked vehicle. All amounts in ₹. */
export interface FareBreakdown {
  base: number; // includes the first `base_km`
  distance: number; // per-km charge beyond base_km
  loading_help: number;
  platform_fee: number;
  gst: number;
  total: number;
}

export interface TransportBooking {
  id: string;
  /** "direct": a porter registered on this site, paid by UPI straight from the shop that booked. */
  provider: "mock-porter" | "porter" | "direct";
  /** Set for "direct" bookings. */
  porter_id?: string;
  /** "direct" bookings move on only when the porter says so (pickup needs the seller's OTP). */
  picked_up_at?: string | null;
  delivered_at?: string | null;
  provider_ref: string; // the provider's order id
  vehicle: VehicleType;
  weight_kg: number;
  distance_km: number;
  loading_help: boolean;
  fare: FareBreakdown;
  booked_by_shop_id: string;
  status: "booked" | "cancelled";
  booked_at: string;
  cancelled_at: string | null;
  driver: { name: string; phone: string; vehicle_number: string };
  pickup_otp: string;
  tracking_url: string | null;
  /** Mock only: how much faster than real time the simulated trip runs, fixed at booking. */
  sim_speed?: number;
}

/** Orders created by an accepted market deal carry this note prefix. Their stock is already on the shelf. */
export const MARKET_ORDER_NOTE = "market:";
export const isMarketOrder = (o: Pick<Order, "note">): boolean => !!o.note?.startsWith(MARKET_ORDER_NOTE);

/** One item in a joint order: what the shop that started it is ordering. */
export interface JointItem {
  sku_id: string;
  name: string;
  unit_cost: number;
  distributor_name: string;
  /** The starting shop's own quantity. */
  qty: number;
}

/** A neighbour's "add me in": `qty` of one item. A later pledge for the same item replaces it. */
export interface JointPledge {
  shop_id: string;
  shop_name: string;
  sku_id: string;
  qty: number;
  at: string;
}

export type JointStatus = "open" | "closed";

/**
 * "Shall we order these together?" sent by one shop to every neighbour shop.
 * Neighbours add their quantity per item; the starting shop then places one bigger order.
 * Pledges live inside the row; `version` makes concurrent pledges safe (compare-and-set).
 */
export interface JointProposal {
  id: string;
  shop_id: string;
  shop_name: string;
  status: JointStatus;
  items: JointItem[];
  pledges: JointPledge[];
  /** Neighbour shop ids it was sent to. */
  sent_to: string[];
  version: number;
  created_at: string;
  expires_at: string;
}
