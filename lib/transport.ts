import { randomInt } from "node:crypto";
import { catalogSku } from "./catalog";
import { isNeighbour } from "./cluster";
import { directionsBetween, type Directions } from "./directions";
import type { Store } from "./db/store";
import { GuardrailError } from "./guardrails";
import { buildSnapshot } from "./snapshot";
import type { FareBreakdown, MarketDeal, MarketPayment, PaymentActor, Porter, Shop, Sku, TransportBooking, VehicleType } from "./types";
import { logPaymentEvent } from "./payment-log";
import { porterOptions, type PorterOption } from "./porters";
import { withDealLock, withShopLock } from "./shop-lock";
import { hashString, uid } from "./util";

// Goods transport for accepted market deals: a vehicle picks the stock up at
// the seller and drops it at the buyer. The deal's weight decides the smallest
// vehicle that can carry it; the fare is locked when it's booked.
//
// There is no self-serve logistics API to call yet (Porter and Borzo both
// onboard businesses by hand), so `mockPorter` stands in for one. It follows
// the same quote → book → track → cancel flow, with indicative Bengaluru
// fares. A real provider only has to implement `TransportProvider`.

export interface Vehicle {
  type: VehicleType;
  label: string;
  /** What it looks like, for the owner. */
  hint: string;
  max_kg: number;
  base_fare: number;
  base_km: number;
  per_km: number;
  /** Loading help is only offered on vehicles with a cargo bed. */
  loading_help: number | null;
  platform_fee: number;
  /** Average city speed, for the trip time. */
  kmph: number;
}

export const VEHICLES: Vehicle[] = [
  { type: "two_wheeler", label: "Bike", hint: "2–3 cartons on a bike", max_kg: 20, base_fare: 50, base_km: 2, per_km: 12, loading_help: null, platform_fee: 10, kmph: 22 },
  { type: "three_wheeler", label: "3-wheeler", hint: "Auto with a cargo box", max_kg: 500, base_fare: 230, base_km: 2, per_km: 22, loading_help: 150, platform_fee: 25, kmph: 18 },
  { type: "tata_ace", label: "Tata Ace", hint: "Chhota Hathi mini truck", max_kg: 750, base_fare: 320, base_km: 2, per_km: 28, loading_help: 200, platform_fee: 25, kmph: 18 },
  { type: "pickup_8ft", label: "Pickup 8 ft", hint: "Bolero / Dost pickup", max_kg: 1250, base_fare: 450, base_km: 2, per_km: 33, loading_help: 250, platform_fee: 25, kmph: 17 },
  { type: "truck_14ft", label: "Truck 14 ft", hint: "Eicher 14 ft truck", max_kg: 2500, base_fare: 1250, base_km: 3, per_km: 45, loading_help: 400, platform_fee: 40, kmph: 15 },
];

const GST_RATE = 0.05;
/** Cartons, crates and wrapping on top of the goods. */
const PACKING_FACTOR = 1.05;
/** Used when an item's pack size doesn't say how heavy it is. */
const DEFAULT_UNIT_KG = 0.3;
const MIN_PICKUP_MIN = 6;

export const vehicleOf = (type: VehicleType): Vehicle => VEHICLES.find((v) => v.type === type)!;

// ---------------------------------------------------------------------------
// Weight
// ---------------------------------------------------------------------------

const UNIT = "(kg|kgs|g|gm|gms|l|ltr|litre|ml)";
const SIZE_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${UNIT}\\b`);
/** "x 12" / "× 12" after the size, "12 x" before it, or "pack of 12" anywhere. */
const COUNT_AFTER_RE = new RegExp(`\\d+(?:\\.\\d+)?\\s*${UNIT}\\s*[x×*]\\s*(\\d+)\\b`);
const COUNT_BEFORE_RE = new RegExp(`\\b(\\d+)\\s*[x×*]\\s*\\d+(?:\\.\\d+)?\\s*${UNIT}\\b`);
const PACK_OF_RE = /\b(?:pack|set|box|case) of (\d+)\b/;

/**
 * Kg per unit from a pack size like "500g", "1kg", "1L pouch" or "200 ml",
 * times the count for multipacks ("70g x 12", "6 x 200ml", "pack of 4"). Liquids count as 1 kg/L.
 */
export function unitWeightKg(sku: Pick<Sku, "pack" | "name"> | null): { kg: number; known: boolean } {
  for (const raw of [sku?.pack, sku?.name]) {
    const text = raw?.toLowerCase();
    const m = text?.match(SIZE_RE);
    if (!text || !m) continue;
    const n = Number(m[1]);
    const each = m[2] === "kg" || m[2] === "kgs" || m[2] === "l" || m[2] === "ltr" || m[2] === "litre" ? n : n / 1000;
    const count = Number(text.match(COUNT_AFTER_RE)?.[2] ?? text.match(COUNT_BEFORE_RE)?.[1] ?? text.match(PACK_OF_RE)?.[1] ?? 1) || 1;
    if (each > 0) return { kg: each * count, known: true };
  }
  return { kg: DEFAULT_UNIT_KG, known: false };
}

export interface ShipmentWeight {
  unit_kg: number;
  /** False when the pack size gave no weight and a default was used. */
  known: boolean;
  /** Goods plus packing, rounded up to 0.1 kg. */
  total_kg: number;
}

export function dealWeight(qty: number, sku: Pick<Sku, "pack" | "name"> | null): ShipmentWeight {
  const { kg, known } = unitWeightKg(sku);
  return { unit_kg: kg, known, total_kg: Math.ceil(qty * kg * PACKING_FACTOR * 10) / 10 };
}

// ---------------------------------------------------------------------------
// Fares
// ---------------------------------------------------------------------------

export function fareFor(v: Vehicle, distanceKm: number, loadingHelp: boolean): FareBreakdown {
  const base = v.base_fare;
  const distance = Math.round(Math.max(0, distanceKm - v.base_km) * v.per_km);
  const loading_help = loadingHelp && v.loading_help !== null ? v.loading_help : 0;
  const platform_fee = v.platform_fee;
  const gst = Math.round((base + distance + loading_help + platform_fee) * GST_RATE);
  return { base, distance, loading_help, platform_fee, gst, total: base + distance + loading_help + platform_fee + gst };
}

export interface VehicleQuote extends Vehicle {
  fits: boolean;
  recommended: boolean;
  fare: FareBreakdown;
  /** Same trip with loading help, when the vehicle offers it. */
  fare_with_help: FareBreakdown | null;
  pickup_min: number;
  trip_min: number;
}

/** Every vehicle priced for this trip; the smallest one that carries `weightKg` is recommended. */
export function quoteVehicles(distanceKm: number, weightKg: number, loadingHelp = false): VehicleQuote[] {
  const best = VEHICLES.find((v) => v.max_kg >= weightKg)?.type ?? null;
  return VEHICLES.map((v, i) => ({
    ...v,
    fits: v.max_kg >= weightKg,
    recommended: v.type === best,
    fare: fareFor(v, distanceKm, loadingHelp),
    fare_with_help: v.loading_help === null ? null : fareFor(v, distanceKm, true),
    pickup_min: MIN_PICKUP_MIN + i * 3,
    trip_min: Math.max(5, Math.round((distanceKm / v.kmph) * 60)),
  }));
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface BookRequest {
  vehicle: Vehicle;
  distance_km: number;
  weight_kg: number;
  loading_help: boolean;
  pickup: { name: string; address: string; lat: number; lng: number };
  drop: { name: string; address: string; lat: number; lng: number };
}

export interface TransportProvider {
  readonly name: TransportBooking["provider"];
  book(req: BookRequest, now: Date): Promise<Pick<TransportBooking, "provider_ref" | "fare" | "driver" | "pickup_otp" | "tracking_url">>;
  cancel(providerRef: string): Promise<void>;
}

const DRIVERS = ["Ravi Kumar", "Manjunath S", "Imran Pasha", "Suresh Gowda", "Venkatesh R", "Arun Naik", "Mohammed Rafi", "Prakash B"];

/** Mock Porter: books instantly with a made-up driver and charges the quoted fare. */
export const mockPorter: TransportProvider = {
  name: "mock-porter",
  async book(req, now) {
    const ref = `PRT${now.getTime().toString(36).toUpperCase()}${Math.floor(Math.random() * 1296).toString(36).toUpperCase()}`;
    const h = hashString(ref);
    const letters = String.fromCharCode(65 + (h % 26), 65 + ((h >> 5) % 26));
    return {
      provider_ref: ref,
      fare: fareFor(req.vehicle, req.distance_km, req.loading_help),
      driver: {
        name: DRIVERS[h % DRIVERS.length],
        phone: `+9198${String(10000000 + (h % 89999999)).padStart(8, "0")}`,
        vehicle_number: `KA ${String(1 + (h % 59)).padStart(2, "0")} ${letters} ${String(1000 + (h % 8999))}`,
      },
      pickup_otp: String(1000 + ((h >> 3) % 9000)),
      tracking_url: null,
    };
  },
  async cancel() {},
};

export function transportProvider(): TransportProvider {
  return mockPorter;
}

// ---------------------------------------------------------------------------
// Tracking (simulated from the booking time)
// ---------------------------------------------------------------------------

export type TripStage = "assigned" | "at_pickup" | "in_transit" | "delivered" | "cancelled";

export interface TripStatus {
  stage: TripStage;
  /** Minutes until the next stage, null when done. */
  next_in_min: number | null;
  steps: { stage: Exclude<TripStage, "cancelled">; label: string; at: string; done: boolean }[];
}

/** Mock trips run faster for demos: TRANSPORT_MOCK_SPEED=10 makes a 20-minute trip take 2. */
const speed = () => Math.max(1, Number(process.env.TRANSPORT_MOCK_SPEED) || 1);

export function tripStatus(b: TransportBooking, now: Date = new Date()): TripStatus {
  const i = VEHICLES.findIndex((v) => v.type === b.vehicle);
  const v = VEHICLES[i];
  const pickup = MIN_PICKUP_MIN + i * 3;
  const loading = b.loading_help ? 10 : 5;
  const trip = Math.max(5, Math.round((b.distance_km / v.kmph) * 60));
  const t0 = Date.parse(b.booked_at);
  const sim = b.sim_speed ?? 1;
  const at = (min: number) => new Date(t0 + (min * 60_000) / sim).toISOString();
  const marks: [Exclude<TripStage, "cancelled">, string, number][] = [
    ["assigned", `${b.driver.name} is on the way to pick up`, 0],
    ["at_pickup", "Loading at the seller", pickup],
    ["in_transit", "On the way to the buyer", pickup + loading],
    ["delivered", "Delivered", pickup + loading + trip],
  ];
  if (b.status === "cancelled") return { stage: "cancelled", next_in_min: null, steps: [] };
  if (b.provider === "direct") {
    // A registered porter: nothing is simulated. Times not yet reached are estimates.
    const real: Record<string, string | null | undefined> = { assigned: b.booked_at, at_pickup: b.picked_up_at, in_transit: b.picked_up_at, delivered: b.delivered_at };
    const steps = marks.map(([stage, label, min]) => ({ stage, label, at: real[stage] ?? at(min), done: !!real[stage] }));
    return { stage: b.delivered_at ? "delivered" : b.picked_up_at ? "in_transit" : "assigned", next_in_min: null, steps };
  }
  const steps = marks.map(([stage, label, min]) => ({ stage, label, at: at(min), done: Date.parse(at(min)) <= now.getTime() }));
  const current = [...steps].reverse().find((s) => s.done) ?? steps[0];
  const next = steps.find((s) => !s.done);
  return { stage: current.stage, next_in_min: next ? Math.max(1, Math.ceil((Date.parse(next.at) - now.getTime()) / 60_000)) : null, steps };
}

// ---------------------------------------------------------------------------
// Deal flow
// ---------------------------------------------------------------------------

export interface TransportView {
  deal: Pick<MarketDeal, "id" | "name" | "qty" | "seller_shop_id" | "buyer_shop_id"> | null;
  name: string;
  qty: number;
  from: Directions["from"];
  to: Directions["to"];
  path: Directions["path"];
  routed: boolean;
  distance_km: number | null;
  weight: ShipmentWeight;
  vehicles: VehicleQuote[];
  /** Registered porters nearby who can carry this load (no phone or UPI ID until booked). */
  porters: PorterOption[];
  booking: TransportBooking | null;
  status: TripStatus | null;
  /** True when this shop booked it (and so pays for it). */
  mine: boolean;
  /** A vehicle can be booked now (the deal is accepted and nothing is booked). */
  bookable: boolean;
  /** Why it can't be booked yet, for the owner. */
  note: string | null;
}

const skuFor = async (store: Store, shopId: string, skuId: string, name: string) =>
  catalogSku(skuId) ?? (await store.listCustomSkus(shopId)).find((s) => s.id === skuId) ?? { pack: "", name };

async function loadDeal(store: Store, shopId: string, dealId: string) {
  const deal = await store.getDeal(dealId);
  if (!deal || (deal.seller_shop_id !== shopId && deal.buyer_shop_id !== shopId)) throw new GuardrailError("Deal not found", "not_allowed");
  const [seller, buyer, sku] = await Promise.all([store.getShop(deal.seller_shop_id), store.getShop(deal.buyer_shop_id), skuFor(store, deal.seller_shop_id, deal.sku_id, deal.name)]);
  if (!seller || !buyer) throw new GuardrailError("Shop not found", "not_allowed");
  return { deal, seller, buyer, weight: dealWeight(deal.qty, sku) };
}

async function view(
  store: Store,
  seller: Shop,
  buyer: Shop,
  load: { name: string; qty: number; weight: ShipmentWeight },
  deal: MarketDeal | null,
  shopId: string,
  now: Date,
  fetchImpl: typeof fetch,
): Promise<TransportView> {
  const route = await directionsBetween(seller, buyer, fetchImpl);
  const booking = deal?.transport ?? null;
  const status = booking ? tripStatus(booking, now) : null;
  const booked = booking?.status === "booked";
  const located = route.distance_km !== null && !!route.from.point && !!route.to.point;
  const note = !located
    ? "Both shops need a location set in Settings to book a vehicle."
    : !deal
      ? `Estimate for ${load.qty} units. Send the request first; once the seller accepts, either shop can book the vehicle.`
      : deal.status === "requested"
        ? deal.seller_shop_id === shopId
          ? "Accept this request first; then either shop can book the vehicle."
          : "You can book once the seller accepts this request."
        : deal.status !== "accepted"
          ? `This request was ${deal.status}.`
          : null;
  return {
    deal: deal && { id: deal.id, name: deal.name, qty: deal.qty, seller_shop_id: deal.seller_shop_id, buyer_shop_id: deal.buyer_shop_id },
    name: load.name,
    qty: load.qty,
    from: route.from,
    to: route.to,
    path: route.path,
    routed: route.routed,
    distance_km: route.distance_km,
    weight: load.weight,
    vehicles: route.distance_km === null ? [] : quoteVehicles(route.distance_km, load.weight.total_kg),
    // Anyone can open a demo shop, so demo shops never see (or book) real porters.
    porters: route.distance_km === null || seller.is_demo || buyer.is_demo ? [] : await porterOptions(store, seller, load.weight.total_kg, route.distance_km),
    booking,
    status,
    mine: booking?.booked_by_shop_id === shopId,
    bookable: located && !!deal && deal.status === "accepted" && !booked,
    note,
  };
}

/** Route, weight and a price for every vehicle; plus the booking if there is one. */
export async function transportFor(store: Store, shopId: string, dealId: string, now: Date = new Date(), fetchImpl: typeof fetch = fetch): Promise<TransportView> {
  const { deal, seller, buyer, weight } = await loadDeal(store, shopId, dealId);
  return view(store, seller, buyer, { name: deal.name, qty: deal.qty, weight }, deal, shopId, now, fetchImpl);
}

/** Price estimate for carrying `qty` of a neighbour's listing to my shop, before any deal exists. */
export async function transportEstimate(store: Store, shopId: string, listingId: string, qty: number, now: Date = new Date(), fetchImpl: typeof fetch = fetch): Promise<TransportView> {
  const l = await store.getListing(listingId);
  const [me, seller] = await Promise.all([store.getShop(shopId), l ? store.getShop(l.seller_shop_id) : null]);
  if (!l || !me || !seller || seller.id === me.id || !isNeighbour(me, seller)) throw new GuardrailError("Listing not found", "not_allowed");
  const n = Math.max(1, Math.min(Math.floor(qty) || 1, l.qty_available || 1));
  const sku = await skuFor(store, seller.id, l.sku_id, l.name);
  return view(store, seller, me, { name: l.name, qty: n, weight: dealWeight(n, sku) }, null, shopId, now, fetchImpl);
}

/** Adds (or, when cancelled, removes) the buyer's delivery fare on the deal's market order, so it counts against the weekly budget. */
async function chargeDelivery(store: Store, deal: MarketDeal, amount: number): Promise<void> {
  if (!deal.order_id) return;
  const order = await store.getOrder(deal.order_id);
  if (!order || order.status !== "approved") return;
  await store.updateOrder(order.id, { total: Math.max(0, order.total + Math.round(amount)) }, "approved");
}

/** Books a vehicle for an accepted deal. Either shop can book; whoever books pays the fare. */
export async function bookTransport(
  store: Store,
  shopId: string,
  dealId: string,
  /** porter_id: book that registered porter directly (paid by UPI) instead of the provider. */
  input: { vehicle: VehicleType; loading_help: boolean; expected_total?: number; porter_id?: string },
  now: Date = new Date(),
  provider: TransportProvider = transportProvider(),
  fetchImpl: typeof fetch = fetch,
): Promise<TransportBooking> {
  const buyerId = (await loadDeal(store, shopId, dealId)).deal.buyer_shop_id;
  // The buyer's budget lock, then the order's, so a cancel can't slip in halfway through.
  return withShopLock(buyerId, () => withDealLock(dealId, () => bookLocked(store, shopId, dealId, input, now, provider, fetchImpl)));
}

async function bookLocked(
  store: Store,
  shopId: string,
  dealId: string,
  input: { vehicle: VehicleType; loading_help: boolean; expected_total?: number; porter_id?: string },
  now: Date,
  provider: TransportProvider,
  fetchImpl: typeof fetch,
): Promise<TransportBooking> {
  const { deal, seller, buyer, weight } = await loadDeal(store, shopId, dealId);
  if (deal.status !== "accepted") throw new GuardrailError("A vehicle can be booked once the deal is accepted", "bad_transition");
  if (deal.transport?.status === "booked") throw new GuardrailError("A vehicle is already booked for this deal", "bad_transition");
  const v = vehicleOf(input.vehicle);
  if (v.max_kg < weight.total_kg) throw new GuardrailError(`${v.label} carries up to ${v.max_kg} kg; this load is about ${weight.total_kg} kg`, "invalid_item");
  const route = await directionsBetween(seller, buyer, fetchImpl);
  if (!route.from.point || !route.to.point || route.distance_km === null) throw new GuardrailError("Both shops need a location set in Settings to book a vehicle", "bad_transition");
  const loadingHelp = input.loading_help && v.loading_help !== null;
  let porter: Porter | null = null;
  if (input.porter_id) {
    if (seller.is_demo || buyer.is_demo) throw new GuardrailError("Demo shops can't book real porters. Pick a vehicle from the list.", "not_allowed");
    porter = await store.getPorter(input.porter_id);
    const serves = porter ? (await porterOptions(store, seller, weight.total_kg, route.distance_km)).some((o) => o.porter_id === porter!.id) : false;
    if (!porter || !serves) throw new GuardrailError("That porter can't take this job any more. Pick another porter or vehicle.", "invalid_item");
    if (porter.vehicle !== v.type) throw new GuardrailError(`${porter.name} drives a ${vehicleOf(porter.vehicle).label}, not a ${v.label}`, "invalid_item");
  }
  // The owner agreed to a price; if the route came back different, show the new one instead of charging it.
  const fare = fareFor(v, route.distance_km, loadingHelp);
  if (input.expected_total !== undefined && Math.round(input.expected_total) !== fare.total) {
    throw new GuardrailError(`The fare changed to ₹${fare.total} (route is now ${route.distance_km} km). Check the new price and book again.`, "bad_transition");
  }

  // The buyer pays for its own delivery out of the weekly budget, so it has to fit and it gets counted
  // (added to the market order). A seller who offers to deliver pays outside the buyer's budget.
  const buyerBooks = shopId === deal.buyer_shop_id;
  if (buyerBooks) {
    const snap = await buildSnapshot(store, shopId, now);
    if (snap && fare.total > snap.budget.available) {
      throw new GuardrailError(`The ₹${fare.total} fare is more than the ₹${snap.budget.available.toLocaleString("en-IN")} left in this week's budget`, "over_budget");
    }
  }

  const res = porter
    ? {
        provider_ref: `direct-${porter.id}-${now.getTime().toString(36)}`,
        fare,
        driver: { name: porter.name, phone: porter.phone, vehicle_number: porter.vehicle_number },
        pickup_otp: String(randomInt(1000, 10000)),
        tracking_url: null,
      }
    : await provider.book(
        {
          vehicle: v,
          distance_km: route.distance_km,
          weight_kg: weight.total_kg,
          loading_help: loadingHelp,
          pickup: { name: seller.name, address: route.from.address, ...route.from.point },
          drop: { name: buyer.name, address: route.to.address, ...route.to.point },
        },
        now,
      );
  const booking: TransportBooking = {
    id: uid("trp"),
    provider: porter ? "direct" : provider.name,
    ...(porter ? { porter_id: porter.id } : {}),
    ...res,
    vehicle: v.type,
    weight_kg: weight.total_kg,
    distance_km: route.distance_km,
    loading_help: loadingHelp,
    booked_by_shop_id: shopId,
    status: "booked",
    booked_at: now.toISOString(),
    cancelled_at: null,
    ...(!porter && provider.name === "mock-porter" ? { sim_speed: speed() } : {}),
  };
  // Conditional on the booking we read, so two shops booking at once can't both win.
  if (!(await store.setDealTransport(deal.id, booking, deal.transport?.id ?? null))) {
    if (!porter) await provider.cancel(booking.provider_ref);
    throw new GuardrailError("The other shop just booked a vehicle for this deal", "bad_transition");
  }
  if (buyerBooks) await chargeDelivery(store, deal, booking.fare.total);
  if (porter) {
    try {
      await addDeliveryPayment(store, deal, booking, porter, shopId, now);
    } catch (e) {
      // No way to pay the porter: take the booking back rather than leave a job nobody can settle.
      console.error("delivery payment not saved; undoing booking", deal.id, e);
      await store.setDealTransport(deal.id, { ...booking, status: "cancelled", cancelled_at: now.toISOString() }, booking.id);
      if (buyerBooks) await chargeDelivery(store, deal, -booking.fare.total);
      throw e;
    }
  }
  return booking;
}

/** The fee the booking shop owes a registered porter, with the porter's UPI ID as it is now. */
async function addDeliveryPayment(store: Store, deal: MarketDeal, booking: TransportBooking, porter: Porter, payerShopId: string, now: Date): Promise<void> {
  const payment: MarketPayment = {
    id: uid("pay"),
    deal_id: deal.id,
    kind: "delivery",
    booking_id: booking.id,
    payer_shop_id: payerShopId,
    payee_kind: "porter",
    payee_id: porter.id,
    payee_name: porter.name,
    payee_upi: porter.upi_id ?? null,
    amount: booking.fare.total,
    status: "pending",
    utr: null,
    disputed: false,
    created_at: now.toISOString(),
    claimed_at: null,
    confirmed_at: null,
  };
  await store.addPayment(payment);
  await logPaymentEvent(store, payment.id, null, "pending", { kind: "shop", id: payerShopId }, payment.created_at);
}

/** Cancels a booking before the goods are picked up. Only the shop that booked it can cancel. */
export async function cancelTransport(store: Store, shopId: string, dealId: string, now: Date = new Date(), provider: TransportProvider = transportProvider()): Promise<TransportBooking> {
  return withDealLock(dealId, async () => {
    const { deal } = await loadDeal(store, shopId, dealId);
    const b = deal.transport;
    if (!b || b.status !== "booked") throw new GuardrailError("No vehicle is booked for this deal", "bad_transition");
    if (b.booked_by_shop_id !== shopId) throw new GuardrailError("Only the shop that booked the vehicle can cancel it", "not_allowed");
    return endBooking(store, deal, b, { kind: "shop", id: shopId }, now, provider);
  });
}

/** A registered porter turns down a job they were booked for, before picking the goods up. */
export async function porterDecline(store: Store, porterId: string, dealId: string, now: Date = new Date()): Promise<TransportBooking> {
  return withDealLock(dealId, async () => {
    const deal = await store.getDeal(dealId);
    const b = deal?.transport;
    if (!deal || !b || b.provider !== "direct" || b.porter_id !== porterId) throw new GuardrailError("Job not found", "not_allowed");
    if (b.status !== "booked") throw new GuardrailError("This job was already cancelled", "bad_transition");
    return endBooking(store, deal, b, { kind: "porter", id: porterId }, now, transportProvider());
  });
}

/**
 * Cancels a booking before pickup. A porter's unpaid delivery fee is cancelled with it; once the
 * shop has said it paid the porter, the booking stays (sort it out, or Report a problem).
 */
async function endBooking(store: Store, deal: MarketDeal, b: TransportBooking, actor: PaymentActor, now: Date, provider: TransportProvider): Promise<TransportBooking> {
  const stage = tripStatus(b, now).stage;
  if (stage === "in_transit" || stage === "delivered") throw new GuardrailError("The goods are already picked up", "bad_transition");
  const fees = b.provider === "direct" ? (await store.listPayments({ dealId: deal.id })).filter((p) => p.kind === "delivery" && p.booking_id === b.id) : [];
  if (fees.some((p) => p.status === "claimed" || p.status === "confirmed")) {
    throw new GuardrailError("The delivery fee is already marked paid, so this booking can't be cancelled here. Sort it out with the porter, or use Report a problem.", "bad_transition");
  }
  const at = now.toISOString();
  const cancelled: TransportBooking = { ...b, status: "cancelled", cancelled_at: at };
  if (!(await store.setDealTransport(deal.id, cancelled, b.id))) throw new GuardrailError("This booking just changed. Reload and try again.", "bad_transition");
  if (b.provider !== "direct") await provider.cancel(b.provider_ref);
  for (const p of fees) {
    if (p.status === "pending" && (await store.updatePayment(p.id, { status: "cancelled" }, "pending"))) {
      await logPaymentEvent(store, p.id, "pending", "cancelled", actor, at, { note: actor.kind === "porter" ? "Porter declined the job" : "Booking cancelled" });
    }
  }
  if (b.booked_by_shop_id === deal.buyer_shop_id) await chargeDelivery(store, deal, -b.fare.total);
  return cancelled;
}
