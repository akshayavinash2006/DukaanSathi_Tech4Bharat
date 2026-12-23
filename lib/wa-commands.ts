import "server-only";
import { isNeighbour } from "./cluster";
import type { Store } from "./db/store";
import { directionsBetween } from "./directions";
import { GuardrailError } from "./guardrails";
import { findIncomingByCode, incomingList, jointFor, pledgeJoint, pledgedReply, proposalAlert, quantityPicker } from "./joint";
import { decideDeal, loadMarket, publishListing, requestDeal, updateMyListing, type MarketView } from "./marketplace";
import { buildSnapshot } from "./snapshot";
import { VEHICLES, bookTransport, cancelTransport, transportEstimate, transportFor, tripStatus, type TransportView } from "./transport";
import type { JointProposal, MarketDeal, Shop, TransportBooking, VehicleType } from "./types";
import { inr, round } from "./util";
import { itemCode, shortCode, type WaButton, type WaReply, type WaRow } from "./wa-reply";

// Market, directions and vehicle booking over WhatsApp. Every button and list
// row the bot sends carries one of these commands as its id, so a tap and a
// typed command are the same thing. Commands run deterministically (never via
// the AI), and anything that changes stock, money or bookings needs the shop's
// linked owner number, just like approving orders with YES.

export type Verb =
  | "MENU"
  | "DEALS"
  | "PICK"
  | "BUY"
  | "MYDEALS"
  | "DEAL"
  | "ACCEPT"
  | "DECLINE"
  | "CANCEL"
  | "SELLMENU"
  | "SELLPICK"
  | "SELL"
  | "UNLIST"
  | "ROUTE"
  | "VAN"
  | "BOOK"
  | "TRACK"
  | "CANCELVAN"
  | "TOGETHER"
  | "JOIN";

export interface Command {
  verb: Verb;
  code?: string;
  /** JOIN: item number in the joint order (1-based). */
  item?: number;
  /** BUY/VAN qty, SELL qty, JOIN qty (0 = remove). */
  qty?: number;
  /** SELL price, BOOK expected fare. */
  price?: number;
  vehicle?: VehicleType;
  help?: boolean;
}

export interface CommandContext {
  verifiedOwner: boolean;
  /** Tapped in the app's chat: leave out wording that only fits WhatsApp or Telegram. */
  inApp?: boolean;
  now?: Date;
  fetchImpl?: typeof fetch;
  /** Tell the other shop. Best effort; injected so tests don't need Twilio. */
  notify?: {
    deal(deal: MarketDeal, event: "requested" | "accepted" | "declined" | "cancelled" | "released"): Promise<void>;
    transport(deal: MarketDeal, booking: TransportBooking, event: "booked" | "cancelled"): Promise<void>;
    pledge?(p: JointProposal, fromName: string, skuId: string, qty: number): Promise<void>;
  };
}

/** Writes change stock, money or bookings, so they need the shop's linked number. */
export const WRITE_VERBS: ReadonlySet<Verb> = new Set(["BUY", "ACCEPT", "DECLINE", "CANCEL", "SELL", "UNLIST", "BOOK", "CANCELVAN"]);

const VEHICLE_CODE: Record<VehicleType, string> = { two_wheeler: "BIKE", three_wheeler: "AUTO", tata_ace: "ACE", pickup_8ft: "PICKUP", truck_14ft: "TRUCK" };
const VEHICLE_ALIAS: Record<string, VehicleType> = {
  BIKE: "two_wheeler",
  "2W": "two_wheeler",
  AUTO: "three_wheeler",
  "3W": "three_wheeler",
  ACE: "tata_ace",
  TEMPO: "tata_ace",
  PICKUP: "pickup_8ft",
  TRUCK: "truck_14ft",
};
const shortVehicle = (t: VehicleType) => (VEHICLES.find((v) => v.type === t)?.label ?? t).replace(" ft", "ft");

const CODE = /^[0-9A-Z]{4}$/;
const GREETING = /^(hi|hii|hello|hey|namaste|namaskar|menu|help|start)$/i;
const NO_ARG: Record<string, Verb> = { MENU: "MENU", HELP: "MENU", DEALS: "DEALS", MARKET: "DEALS", MYDEALS: "MYDEALS", SELLMENU: "SELLMENU", TOGETHER: "TOGETHER", JOINT: "TOGETHER" };
const WITH_CODE: Record<string, Verb> = {
  PICK: "PICK",
  BUY: "BUY",
  DEAL: "DEAL",
  REVIEW: "DEAL",
  ACCEPT: "ACCEPT",
  DECLINE: "DECLINE",
  CANCEL: "CANCEL",
  SELLPICK: "SELLPICK",
  SELL: "SELL",
  UNLIST: "UNLIST",
  ROUTE: "ROUTE",
  VAN: "VAN",
  BOOK: "BOOK",
  TRACK: "TRACK",
  CANCELVAN: "CANCELVAN",
  JOIN: "JOIN",
};

const num = (s: string | undefined) => {
  const n = Number((s ?? "").replace(/[₹,]/g, ""));
  return s !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * Parses a typed message or a button id. Returns null for anything else, so
 * free text still goes to the AI, and a bare "cancel"/"no" still rejects drafts.
 */
export function parseCommand(text: string): Command | null {
  const t = text.trim();
  if (!t || t.length > 60) return null;
  if (GREETING.test(t)) return { verb: "MENU" };
  const words = t.toUpperCase().split(/\s+/);
  if (words.length === 1 && NO_ARG[words[0]]) return { verb: NO_ARG[words[0]] };
  // "CANCEL VAN 7631" is the typed form of CANCELVAN.
  if (words[0] === "CANCEL" && words[1] === "VAN") words.splice(0, 2, "CANCELVAN");
  const verb = WITH_CODE[words[0]];
  const code = words[1];
  if (!verb || !code || !CODE.test(code)) return null;
  const rest = words.slice(2);
  const cmd: Command = { verb, code };
  if (verb === "BUY" || verb === "VAN") cmd.qty = num(rest[0]);
  if (verb === "JOIN") {
    const int = (x: string | undefined) => (x !== undefined && /^\d{1,5}$/.test(x) ? Number(x) : undefined);
    cmd.item = int(rest[0]);
    if (cmd.item === undefined && rest[0] !== undefined) return null;
    cmd.qty = int(rest[1]); // 0 allowed: removes this shop's quantity
    if (rest[1] !== undefined && cmd.qty === undefined) return null;
  }
  if (verb === "SELL") {
    cmd.qty = num(rest[0]);
    cmd.price = num(rest[1]);
  }
  if (verb === "BOOK") {
    const v = VEHICLE_ALIAS[rest[0] ?? ""];
    if (!v) return { verb: "VAN", code }; // "BOOK 7631" alone: show the vehicles and prices
    cmd.vehicle = v;
    cmd.price = num(rest[1]);
    cmd.help = rest.slice(2).includes("HELP");
  }
  return cmd;
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

type Lang = { hi: boolean };
const say = (l: Lang, en: string, hi: string) => (l.hi ? hi : en);
const km = (d: number | null) => (d === null ? "nearby" : d < 1 ? `${Math.round(d * 1000)} m` : `${round(d, 1)} km`);
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });

const b = (id: string, title: string): WaButton => ({ id, title });
export const menuButtons = (l: Lang): WaButton[] => [b("DEALS", "Market"), b("MYDEALS", say(l, "My deals", "Mere deals")), b("SELLMENU", say(l, "Sell stock", "Maal bechein"))];

export function menuReply(shop: Shop, inApp = false): WaReply {
  const l = { hi: shop.language === "hi" };
  if (inApp) return { text: say(l, "What would you like to do?", "Kya karna hai?"), buttons: menuButtons(l) };
  return {
    text: say(
      l,
      "What would you like to do?\nYou can also just ask me anything about your stock. Type TOGETHER for neighbours' joint orders.",
      "Kya karna hai?\nStock ke baare mein kuch bhi poochh sakte hain. Padosiyon ke saath order ke liye TOGETHER likhein.",
    ),
    buttons: menuButtons(l),
  };
}

const notLinked = (l: Lang): WaReply => ({
  text: say(
    l,
    "To do this from WhatsApp, link this number as the owner's number: in the app, Settings → Link WhatsApp.",
    "WhatsApp se yeh karne ke liye app mein Settings → Link WhatsApp se yeh number jodein.",
  ),
});

const notFound = (l: Lang, code: string, what: string): WaReply => ({
  text: say(l, `I couldn't find a ${what} with code ${code}.`, `Code ${code} wala koi ${what} nahi mila.`),
  buttons: [b("DEALS", "Market"), b("MYDEALS", say(l, "My deals", "Mere deals"))],
});

/** Buttons for a deal, depending on my side of it and its state. */
function dealButtons(deal: MarketDeal, me: string, l: Lang): WaButton[] {
  const c = shortCode(deal.id);
  const seller = deal.seller_shop_id === me;
  if (deal.status === "requested") {
    return seller
      ? [b(`ACCEPT ${c}`, say(l, "Accept", "Accept karein")), b(`DECLINE ${c}`, say(l, "Decline", "Mana karein")), b(`ROUTE ${c}`, "Directions")]
      : [b(`ROUTE ${c}`, "Directions"), b(`CANCEL ${c}`, say(l, "Cancel request", "Request hatayein"))];
  }
  if (deal.status === "accepted") {
    return deal.transport?.status === "booked"
      ? [b(`TRACK ${c}`, say(l, "Track vehicle", "Gaadi dekhein")), b(`ROUTE ${c}`, "Directions")]
      : [b(`VAN ${c}`, say(l, "Book vehicle", "Gaadi book karein")), b(`ROUTE ${c}`, "Directions")];
  }
  return [b("DEALS", "Market")];
}

function dealLine(deal: MarketDeal, me: string, names: Map<string, string>, l: Lang): string {
  const seller = deal.seller_shop_id === me;
  const other = names.get(seller ? deal.buyer_shop_id : deal.seller_shop_id) ?? "A shop";
  const what = `${deal.qty} × ${deal.name} (${inr(deal.total)})`;
  if (deal.status === "requested") return seller ? say(l, `${other} wants ${what}.`, `${other} aapka ${what} khareedna chahti hai.`) : say(l, `You asked ${other} for ${what}. Waiting for them.`, `Aapne ${other} se ${what} maanga hai. Jawab ka intezaar.`);
  if (deal.status === "accepted") return seller ? say(l, `Sold ${what} to ${other}.`, `${other} ko ${what} becha.`) : say(l, `Bought ${what} from ${other}.`, `${other} se ${what} khareeda.`);
  return say(l, `${what} with ${other} was ${deal.status}.`, `${other} ke saath ${what}: ${deal.status}.`);
}

// ---------------------------------------------------------------------------
// Transport text
// ---------------------------------------------------------------------------

const STAGE: Record<string, [string, string]> = {
  assigned: ["Driver on the way to pick up", "Driver pickup ke liye aa raha hai"],
  at_pickup: ["Loading at the seller", "Seller ke yahan load ho raha hai"],
  in_transit: ["On the way to the buyer", "Buyer ki taraf ja raha hai"],
  delivered: ["Delivered", "Pahunch gaya"],
  cancelled: ["Cancelled", "Cancel ho gaya"],
};

function vehicleRows(v: TransportView, code: string, l: Lang): WaRow[] {
  const rows: WaRow[] = [];
  for (const q of v.vehicles.filter((x) => x.fits)) {
    const label = shortVehicle(q.type);
    rows.push({
      id: `BOOK ${code} ${VEHICLE_CODE[q.type]} ${q.fare.total}`,
      title: `${label} ${inr(q.fare.total)}${q.recommended ? " · best" : ""}`,
      description: `${q.recommended ? say(l, "Best fit", "Sahi size") + " · " : ""}${say(l, `up to ${q.max_kg} kg · pickup ~${q.pickup_min} min`, `${q.max_kg} kg tak · ~${q.pickup_min} min mein`)}`,
    });
    if (q.fare_with_help) {
      rows.push({
        id: `BOOK ${code} ${VEHICLE_CODE[q.type]} ${q.fare_with_help.total} HELP`,
        title: `${label} +help ${inr(q.fare_with_help.total)}`,
        description: say(l, "Driver helps load and unload", "Driver load/unload mein madad karega"),
      });
    }
  }
  return rows;
}

function quoteText(v: TransportView, l: Lang): string {
  const head = `*${say(l, "Load", "Wazan")} ~${v.weight.total_kg} kg · ${v.distance_km ?? "?"} km*\n${v.from.name} → ${v.to.name}`;
  const small = v.vehicles.filter((x) => !x.fits).map((x) => `${x.label} (${x.max_kg} kg)`);
  const tooSmall = small.length ? say(l, `\nToo small: ${small.join(", ")}`, `\nBahut chhota: ${small.join(", ")}`) : "";
  return head + tooSmall;
}

function bookingText(bk: TransportBooking, v: TransportView, l: Lang, verified: boolean, me: string, now: Date): string {
  const st = tripStatus(bk, now);
  const steps = st.steps.filter((s) => s.stage !== "assigned");
  const lines = [
    `*${say(l, STAGE[st.stage][0], STAGE[st.stage][1])}*`,
    `${shortVehicle(bk.vehicle)} ${bk.driver.vehicle_number}`,
    `${say(l, "Driver", "Driver")} ${bk.driver.name}${verified ? `, ${bk.driver.phone}` : ""}`,
    ...steps.map((s) => `${s.done ? "✓" : "•"} ${say(l, STAGE[s.stage][0], STAGE[s.stage][1])} ${s.done ? "" : "~"}${time(s.at)}`),
  ];
  if (verified && st.stage !== "delivered") lines.push(say(l, `Pickup OTP: *${bk.pickup_otp}*`, `Pickup OTP: *${bk.pickup_otp}*`));
  const payer = bk.booked_by_shop_id === me ? say(l, "you pay", "aap denge") : say(l, `paid by ${bk.booked_by_shop_id === v.deal?.buyer_shop_id ? v.to.name : v.from.name}`, `${bk.booked_by_shop_id === v.deal?.buyer_shop_id ? v.to.name : v.from.name} denge`);
  lines.push(say(l, `Final fare ${inr(bk.fare.total)}, ${payer}`, `Kiraya ${inr(bk.fare.total)}, ${payer}`));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Alerts (built here so they carry the same buttons; sent by lib/market-notify.ts)
// ---------------------------------------------------------------------------

export function dealAlert(deal: MarketDeal, event: "requested" | "accepted" | "declined" | "cancelled" | "released", recipient: Shop, otherName: string): WaReply {
  const l = { hi: recipient.language === "hi" };
  const what = `${deal.qty} × ${deal.name} (${inr(deal.total)})`;
  if (event === "cancelled") {
    return {
      text: say(l, `↩️ ${otherName} cancelled their order for ${what} before paying. The units are back on your listing.`, `↩️ ${otherName} ne ${what} ka order payment se pehle cancel kiya. Maal wapas aapki listing par hai.`),
      buttons: [b("MYDEALS", say(l, "My deals", "Mere deals"))],
    };
  }
  if (event === "released") {
    return {
      text: say(l, `↩️ ${otherName} cancelled your unpaid order for ${what}. Don't pay for it.`, `↩️ ${otherName} ne aapka ${what} ka order cancel kar diya. Iske paise na bhejein.`),
      buttons: [b("MYDEALS", say(l, "My deals", "Mere deals"))],
    };
  }
  if (event === "requested") {
    return { text: say(l, `🤝 ${otherName} wants to buy ${what} from your market listing.`, `🤝 ${otherName} aapka ${what} khareedna chahti hai.`), buttons: dealButtons(deal, recipient.id, l) };
  }
  if (event === "accepted") {
    const pay = inr(deal.total);
    return {
      text: say(
        l,
        `✅ ${otherName} accepted: ${what}. Now pay ${pay} to ${otherName} by UPI: open the order in the app (Market), pay, and enter the UTR. Your stock updates once they confirm the money arrived.`,
        `✅ ${otherName} ne maan liya: ${what}. Ab ${otherName} ko UPI se ${pay} bhejein: app mein Market se order kholein, payment karein aur UTR daalein. Paise milne ki pushti ke baad stock mein judega.`,
      ),
      buttons: dealButtons({ ...deal, status: "accepted" }, recipient.id, l),
    };
  }
  return { text: say(l, `❌ ${otherName} declined your request for ${what}.`, `❌ ${otherName} ne ${what} ki request mana kar di.`), buttons: [b("DEALS", "Market")] };
}

/** To the shop that didn't book. The seller is at pickup, so they get the OTP. */
export function porterDeclinedAlert(deal: MarketDeal, bk: TransportBooking, recipient: Shop): WaReply {
  const l = { hi: recipient.language === "hi" };
  return {
    text: say(l, `🚚 ${bk.driver.name} can't do the delivery of ${deal.qty} × ${deal.name}. No vehicle is booked now.`, `🚚 ${bk.driver.name} ${deal.qty} × ${deal.name} ki delivery nahi kar payenge. Ab koi gaadi book nahi hai.`),
    buttons: [b(`VAN ${shortCode(deal.id)}`, say(l, "Book vehicle", "Gaadi book karein"))],
  };
}

export function transportAlert(deal: MarketDeal, bk: TransportBooking, event: "booked" | "cancelled", recipient: Shop, bookerName: string, now: Date = new Date()): WaReply {
  const l = { hi: recipient.language === "hi" };
  const c = shortCode(deal.id);
  if (event === "cancelled") {
    return {
      text: say(l, `🚚 ${bookerName} cancelled the vehicle for ${deal.qty} × ${deal.name}.`, `🚚 ${bookerName} ne ${deal.qty} × ${deal.name} ki gaadi cancel kar di.`),
      buttons: [b(`VAN ${c}`, say(l, "Book vehicle", "Gaadi book karein"))],
    };
  }
  const st = tripStatus(bk, now);
  const pickup = st.steps.find((s) => s.stage === "at_pickup")?.at;
  const atPickup = recipient.id === deal.seller_shop_id;
  const lines = [
    say(l, `🚚 ${bookerName} booked a vehicle for ${deal.qty} × ${deal.name}`, `🚚 ${bookerName} ne ${deal.qty} × ${deal.name} ke liye gaadi book ki`),
    `${shortVehicle(bk.vehicle)} ${bk.driver.vehicle_number}, ${say(l, "driver", "driver")} ${bk.driver.name}`,
    pickup ? say(l, `Pickup ~${time(pickup)}${atPickup ? " from your shop" : ""}`, `Pickup ~${time(pickup)}${atPickup ? " aapki dukaan se" : ""}`) : "",
    atPickup ? say(l, `Tell the driver OTP *${bk.pickup_otp}*`, `Driver ko OTP *${bk.pickup_otp}* batayein`) : "",
    say(l, `Fare ${inr(bk.fare.total)}, paid by ${bookerName}`, `Kiraya ${inr(bk.fare.total)}, ${bookerName} denge`),
  ].filter(Boolean);
  return { text: lines.join("\n"), buttons: [b(`TRACK ${c}`, say(l, "Track vehicle", "Gaadi dekhein"))] };
}

// ---------------------------------------------------------------------------
// Running commands
// ---------------------------------------------------------------------------

function findByCode<T extends { id: string }>(items: T[], code: string): T | "ambiguous" | null {
  const hits = items.filter((x) => shortCode(x.id) === code);
  return hits.length > 1 ? "ambiguous" : (hits[0] ?? null);
}

export async function runCommand(store: Store, shop: Shop, cmd: Command, ctx: CommandContext): Promise<WaReply> {
  const l = { hi: shop.language === "hi" };
  // JOIN only writes once a quantity is given; tapping an item just shows choices.
  if ((WRITE_VERBS.has(cmd.verb) || (cmd.verb === "JOIN" && cmd.qty !== undefined)) && !ctx.verifiedOwner) return notLinked(l);
  try {
    return await run(store, shop, cmd, ctx, l);
  } catch (e) {
    if (e instanceof GuardrailError) return { text: e.message, buttons: [b("MENU", "Menu")] };
    throw e;
  }
}

async function run(store: Store, shop: Shop, cmd: Command, ctx: CommandContext, l: Lang): Promise<WaReply> {
  const now = ctx.now ?? new Date();
  const code = cmd.code ?? "";
  let market: MarketView | null | undefined;
  const loadM = async () => {
    if (market === undefined) market = await loadMarket(store, shop, now);
    if (!market) throw new GuardrailError("Shop not found", "not_allowed");
    return market;
  };
  const marketOff = (): WaReply | null =>
    shop.open_to_joint_orders ? null : { text: say(l, "The neighbour market is off for your shop. Turn on 'Work with neighbour shops' in Settings.", "Aapki dukaan ke liye market band hai. Settings mein 'Work with neighbour shops' chalu karein.") };
  const deal = async () => {
    const d = findByCode(await store.listDeals(shop.id), code);
    if (d === "ambiguous") throw new GuardrailError(say(l, `More than one deal matches ${code}. Open My deals.`, `${code} se ek se zyada deal milte hain. Mere deals kholein.`), "invalid_item");
    return d;
  };
  const theirListing = async () => {
    const m = await loadM();
    const x = findByCode(m.listings, code);
    if (x === "ambiguous") throw new GuardrailError(say(l, `More than one listing matches ${code}. Open Market.`, `${code} se ek se zyada listing milti hain.`), "invalid_item");
    return x;
  };

  switch (cmd.verb) {
    case "MENU":
      return menuReply(shop, ctx.inApp);

    case "TOGETHER": {
      const off = marketOff();
      if (off) return off;
      return incomingList((await jointFor(store, shop, now)).incoming, shop);
    }

    case "JOIN": {
      const off = marketOff();
      if (off) return off;
      const p = await findIncomingByCode(store, shop, code, now);
      if (p === "ambiguous") throw new GuardrailError(say(l, `More than one joint order matches ${code}. Type TOGETHER to see them.`, `${code} se ek se zyada order milte hain. TOGETHER likhein.`), "invalid_item");
      if (!p) return { text: say(l, `No open joint order ${code} for your shop. It may have closed. Type TOGETHER to see open ones.`, `${code} naam ka khula order nahi mila. Shayad band ho gaya. TOGETHER likhein.`) };
      const snap = cmd.item ? await buildSnapshot(store, shop.id, now) : null;
      const usual = (skuId: string) => {
        const plan = snap?.plan.lines.find((x) => x.sku_id === skuId)?.qty ?? 0;
        const drafts = (snap?.pending ?? []).flatMap((o) => o.items).filter((i) => i.sku_id === skuId).reduce((s, i) => s + i.qty, 0);
        return Math.max(plan, drafts);
      };
      if (!cmd.item) return proposalAlert(p, shop);
      const it = p.items[cmd.item - 1];
      if (!it) return { text: say(l, `Joint order ${code} has items 1 to ${p.items.length}.`, `Order ${code} mein item 1 se ${p.items.length} hain.`), buttons: [b(`JOIN ${code}`, say(l, "See items", "Items dekhein"))] };
      if (cmd.qty === undefined) return quantityPicker(p, cmd.item, shop, usual(it.sku_id));
      const done = await pledgeJoint(store, shop, p.id, it.sku_id, cmd.qty, now);
      await ctx.notify?.pledge?.(done, shop.name, it.sku_id, cmd.qty);
      return pledgedReply(done, cmd.item, shop, cmd.qty);
    }

    case "DEALS": {
      const off = marketOff();
      if (off) return off;
      const m = await loadM();
      const recIds = new Set(m.recommendations.map((r) => r.listing.id));
      const rows: WaRow[] = m.recommendations.map((r) => ({
        id: `PICK ${shortCode(r.listing.id)}`,
        title: `${r.listing.name} ${inr(r.listing.unit_price)}`,
        description: `${r.seller_name} · ${km(r.distance_km)} · ${say(l, "save", "bachat")} ${inr(r.saving)}`,
      }));
      for (const x of m.listings.filter((x) => !recIds.has(x.id))) {
        rows.push({ id: `PICK ${shortCode(x.id)}`, title: `${x.name} ${inr(x.unit_price)}`, description: `${x.seller_name} · ${km(x.distance_km)} · ${x.qty_available} ${say(l, "available", "uplabdh")}` });
      }
      const waiting = m.incoming.length;
      const keep = rows.slice(0, waiting ? 9 : 10);
      if (waiting) keep.push({ id: "MYDEALS", title: say(l, `Requests waiting (${waiting})`, `Requests (${waiting})`), description: say(l, "Shops want to buy your stock", "Dukaanein aapka maal chahti hain") });
      if (!keep.length) return { text: say(l, "No listings from nearby shops right now.", "Abhi paas ki dukaanon ki koi listing nahi hai."), buttons: [b("SELLMENU", say(l, "Sell stock", "Maal bechein")), b("MYDEALS", say(l, "My deals", "Mere deals"))] };
      const saving = m.recommendations.reduce((s, r) => s + r.saving, 0);
      return {
        text: say(
          l,
          `*${m.listings.length} listing${m.listings.length === 1 ? "" : "s"} near you*${saving ? ` · save up to ${inr(saving)}` : ""}\nPick one to see details.`,
          `*Paas mein ${m.listings.length} listing*${saving ? ` · ${inr(saving)} tak bachat` : ""}\nDetail ke liye chunein.`,
        ),
        list: { button: say(l, "See deals", "Deals dekhein"), rows: keep },
      };
    }

    case "PICK": {
      const x = await theirListing();
      if (!x) return notFound(l, code, "listing");
      const rec = (await loadM()).recommendations.find((r) => r.listing.id === x.id);
      const sug = Math.max(1, Math.min(x.qty_available, rec?.suggested_qty ?? x.qty_available));
      const half = Math.floor(sug / 2);
      const buttons = [b(`BUY ${code} ${sug}`, `Buy ${sug} · ${inr(sug * x.unit_price)}`)];
      if (half >= 1 && half !== sug) buttons.push(b(`BUY ${code} ${half}`, `Buy ${half} · ${inr(half * x.unit_price)}`));
      buttons.push(b(`VAN ${code} ${sug}`, say(l, "Transport cost", "Gaadi ka kharcha")));
      const lines = [
        `*${x.name}*`,
        `${x.seller_name}, ${km(x.distance_km)}`,
        `${inr(x.unit_price, { decimals: 2 })} ${say(l, "each", "har ek")}${rec ? ` (${rec.pct_off}% ${say(l, "off", "kam")})` : ""}, ${x.qty_available} ${say(l, "available", "uplabdh")}`,
        x.expiry_date ? say(l, `Expires ${x.expiry_date}`, `Expiry ${x.expiry_date}`) : "",
        rec ? rec.why : "",
      ].filter(Boolean);
      return { text: lines.join("\n"), buttons };
    }

    case "BUY": {
      const x = await theirListing();
      if (!x) return notFound(l, code, "listing");
      if (!cmd.qty) return run(store, shop, { verb: "PICK", code }, ctx, l);
      const d = await requestDeal(store, shop.id, x.id, cmd.qty, now);
      await ctx.notify?.deal(d, "requested");
      return {
        text: say(
          l,
          `Requested ${d.qty} × ${d.name} (${inr(d.total)}) from ${x.seller_name}. Deal ${shortCode(d.id)}. ${ctx.inApp ? "Their answer will show in Market." : "I'll message you when they reply."}`,
          `${x.seller_name} se ${d.qty} × ${d.name} (${inr(d.total)}) maanga. Deal ${shortCode(d.id)}. ${ctx.inApp ? "Jawab Market mein dikhega." : "Jawab aate hi bataunga."}`,
        ),
        buttons: dealButtons(d, shop.id, l),
      };
    }

    case "MYDEALS": {
      const m = await loadM();
      const recent = m.pastDeals.filter((d) => d.status === "accepted" && Date.parse(d.decided_at ?? d.created_at) >= now.getTime() - 14 * 86_400_000);
      const all = [...m.incoming, ...m.outgoing, ...recent];
      if (!all.length) return { text: say(l, "No open deals.", "Koi khula deal nahi."), buttons: [b("DEALS", "Market"), b("SELLMENU", say(l, "Sell stock", "Maal bechein"))] };
      const rows: WaRow[] = all.slice(0, 10).map((d) => {
        const seller = d.seller_shop_id === shop.id;
        const other = m.shopNames.get(seller ? d.buyer_shop_id : d.seller_shop_id) ?? "";
        const state =
          d.status === "requested"
            ? seller
              ? say(l, "Waiting for you", "Aapka jawab chahiye")
              : say(l, "Waiting for seller", "Seller ka intezaar")
            : d.transport?.status === "booked"
              ? say(l, "Vehicle booked", "Gaadi booked")
              : say(l, "Accepted · no vehicle", "Accepted · gaadi nahi");
        return { id: `DEAL ${shortCode(d.id)}`, title: `${seller ? say(l, "Sell", "Bechna") : say(l, "Buy", "Lena")} ${d.qty} ${d.name}`, description: `${state} · ${other} · ${inr(d.total)}` };
      });
      return {
        text: say(l, `*Your deals* (${all.length})`, `*Aapke deals* (${all.length})`) + (m.incoming.length ? say(l, `\n${m.incoming.length} waiting for your answer.`, `\n${m.incoming.length} aapke jawab ka intezaar.`) : ""),
        list: { button: say(l, "Open a deal", "Deal kholein"), rows },
      };
    }

    case "DEAL": {
      const d = await deal();
      if (!d) return notFound(l, code, "deal");
      const names = new Map((await store.listShops()).map((s) => [s.id, s.name]));
      return { text: `${dealLine(d, shop.id, names, l)}\n${say(l, "Deal", "Deal")} ${code}`, buttons: dealButtons(d, shop.id, l) };
    }

    case "ACCEPT":
    case "DECLINE":
    case "CANCEL": {
      const d = await deal();
      if (!d) return notFound(l, code, "deal");
      const action = cmd.verb === "ACCEPT" ? "accept" : cmd.verb === "DECLINE" ? "decline" : "cancel";
      const autoDeclined: MarketDeal[] = [];
      const done = await decideDeal(store, shop.id, d.id, action, now, (x) => autoDeclined.push(x));
      if (action !== "cancel") await ctx.notify?.deal(done, action === "accept" ? "accepted" : "declined");
      else if (done.order_id) await ctx.notify?.deal(done, shop.id === done.seller_shop_id ? "released" : "cancelled");
      for (const x of autoDeclined) await ctx.notify?.deal(x, "declined");
      const names = new Map((await store.listShops()).map((s) => [s.id, s.name]));
      const other = names.get(shop.id === done.buyer_shop_id ? done.seller_shop_id : done.buyer_shop_id) ?? "the other shop";
      const what = `${done.qty} × ${done.name}`;
      if (action === "accept") {
        return {
          text: say(
            l,
            `Done. Sold ${what} to ${other} for ${inr(done.total)}. They'll pay you by UPI; when they say they've paid, check your bank and confirm the payment in the app. Your stock updates then.`,
            `Ho gaya. ${what} ${other} ko ${inr(done.total)} mein becha. Woh UPI se payment karenge; unke batane par bank mein dekh kar app mein payment confirm karein. Tab stock update hoga.`,
          ),
          buttons: dealButtons(done, shop.id, l),
        };
      }
      if (action === "decline") return { text: say(l, `Declined ${other}'s request for ${what}.`, `${other} ki ${what} ki request mana ki.`), buttons: [b("MYDEALS", say(l, "My deals", "Mere deals"))] };
      if (shop.id === done.seller_shop_id) return { text: say(l, `Cancelled ${other}'s unpaid order for ${what}.`, `${other} ka ${what} ka order cancel kiya.`), buttons: [b("MYDEALS", say(l, "My deals", "Mere deals"))] };
      return { text: say(l, `Cancelled your request for ${what}.`, `${what} ki request hata di.`), buttons: [b("DEALS", "Market")] };
    }

    case "SELLMENU": {
      const off = marketOff();
      if (off) return off;
      const m = await loadM();
      if (!m.suggestions.length) return { text: say(l, "Nothing is stuck on your shelves right now.", "Abhi koi maal atka hua nahi hai."), buttons: [b("DEALS", "Market")] };
      return {
        text: say(l, "*Stock you could sell to nearby shops*\nPick an item to choose a price.", "*Yeh maal paas ki dukaanon ko bech sakte hain*\nDaam chunne ke liye item chunein."),
        list: {
          button: say(l, "Choose item", "Item chunein"),
          rows: m.suggestions.slice(0, 10).map((s) => ({ id: `SELLPICK ${itemCode(s.sku_id)}`, title: s.name, description: `${s.qty} spare · ${s.why}` })),
        },
      };
    }

    case "SELLPICK": {
      const s = (await loadM()).suggestions.find((x) => itemCode(x.sku_id) === code);
      if (!s) return notFound(l, code, "item");
      const deeper = Math.min(s.discount_pct + 10, 60);
      const p2 = Math.round(s.unit_cost * (1 - deeper / 100));
      const p1 = Math.round(s.unit_price);
      const buyers = s.likely_buyers.slice(0, 2).map((x) => x.shop_name).join(", ");
      return {
        text: [
          `*${s.qty} × ${s.name}*`,
          s.why,
          say(l, `Your cost ${inr(s.unit_cost, { decimals: 2 })} each.`, `Aapki laagat ${inr(s.unit_cost, { decimals: 2 })} har ek.`),
          buyers ? say(l, `${buyers} sell this faster.`, `${buyers} ise tez bechti hain.`) : "",
          say(l, "At what price?", "Kis daam par?"),
        ]
          .filter(Boolean)
          .join("\n"),
        buttons: [
          b(`SELL ${code} ${s.qty} ${p1}`, `${inr(p1)} · ${s.discount_pct}% off`),
          ...(p2 < p1 ? [b(`SELL ${code} ${s.qty} ${p2}`, `${inr(p2)} · ${deeper}% off`)] : []),
          b("MENU", say(l, "Not now", "Abhi nahi")),
        ],
      };
    }

    case "SELL": {
      const snap = await buildSnapshot(store, shop.id, now);
      const row = snap?.inventory.find((r) => itemCode(r.sku.id) === code);
      if (!snap || !row) return notFound(l, code, "item");
      const listing = await publishListing(store, snap, { sku_id: row.sku.id, qty: cmd.qty ?? Math.floor(row.stats.stock), unit_price: cmd.price }, now);
      return {
        text: say(
          l,
          `Listed ${listing.qty_available} × ${listing.name} at ${inr(listing.unit_price, { decimals: 2 })} each. Nearby shops can see it now. Code ${shortCode(listing.id)}.`,
          `${listing.qty_available} × ${listing.name} ${inr(listing.unit_price, { decimals: 2 })} mein list kiya. Paas ki dukaanein ab dekh sakti hain. Code ${shortCode(listing.id)}.`,
        ),
        buttons: [b(`UNLIST ${shortCode(listing.id)}`, say(l, "Unlist", "Hatayein"))],
      };
    }

    case "UNLIST": {
      const mine = findByCode((await loadM()).myListings.filter((x) => x.status === "active"), code);
      if (!mine || mine === "ambiguous") return notFound(l, code, "listing");
      const declined: MarketDeal[] = [];
      await updateMyListing(store, shop.id, mine.id, { action: "withdraw" }, now, (x) => declined.push(x));
      for (const x of declined) await ctx.notify?.deal(x, "declined");
      return { text: say(l, `Removed ${mine.name} from the market.`, `${mine.name} market se hata diya.`), buttons: [b("SELLMENU", say(l, "Sell stock", "Maal bechein"))] };
    }

    case "ROUTE": {
      // A deal I'm part of, or a neighbour's listing (same rule as the directions API).
      const d = await deal();
      let other: Shop | null = null;
      if (d) other = await store.getShop(d.seller_shop_id === shop.id ? d.buyer_shop_id : d.seller_shop_id);
      else {
        const x = await theirListing();
        const seller = x ? await store.getShop(x.seller_shop_id) : null;
        if (seller && isNeighbour(shop, seller)) other = seller;
      }
      if (!other) return notFound(l, code, "deal or listing");
      const r = await directionsBetween(shop, other, ctx.fetchImpl);
      const dist = r.distance_km === null ? "" : `${r.distance_km} km${r.duration_min ? `, ~${r.duration_min} min ${say(l, "by road", "road se")}` : ""}`;
      return { text: [`📍 *${other.name}*`, r.to.address, dist, r.google_url].filter(Boolean).join("\n") };
    }

    case "VAN": {
      const d = await deal();
      if (d) {
        const v = await transportFor(store, shop.id, d.id, now, ctx.fetchImpl);
        if (v.booking?.status === "booked") return { text: bookingText(v.booking, v, l, ctx.verifiedOwner, shop.id, now), buttons: trackButtons(v, code, shop.id, l) };
        const rows = v.bookable ? vehicleRows(v, code, l) : [];
        const text = [quoteText(v, l), v.note ?? say(l, "Pick a vehicle. The price is final.", "Gaadi chunein. Daam pakka hai.")].join("\n\n");
        if (!rows.length) return { text, buttons: dealButtons(d, shop.id, l) };
        return { text, list: { button: say(l, "Choose vehicle", "Gaadi chunein"), rows } };
      }
      const x = await theirListing();
      if (!x) return notFound(l, code, "deal or listing");
      const v = await transportEstimate(store, shop.id, x.id, cmd.qty ?? 1, now, ctx.fetchImpl);
      const prices = v.vehicles
        .filter((q) => q.fits)
        .map((q) => `${q.recommended ? "★ " : ""}${q.label} ${inr(q.fare.total)}`)
        .join("\n");
      return {
        text: [quoteText(v, l), prices, say(l, `Estimate for ${v.qty}. You can book once the seller accepts.`, `${v.qty} ke liye andaza. Seller ke maanne ke baad book kar sakte hain.`)].filter(Boolean).join("\n\n"),
        buttons: [b(`BUY ${code} ${v.qty}`, `Buy ${v.qty} · ${inr(v.qty * x.unit_price)}`), b(`ROUTE ${code}`, "Directions")],
      };
    }

    case "BOOK": {
      const d = await deal();
      if (!d) return notFound(l, code, "deal");
      // The price is the owner's agreement to the fare; without it, show the prices first.
      if (!cmd.price) return run(store, shop, { verb: "VAN", code }, ctx, l);
      try {
        const bk = await bookTransport(store, shop.id, d.id, { vehicle: cmd.vehicle!, loading_help: !!cmd.help, expected_total: cmd.price }, now, undefined, ctx.fetchImpl);
        await ctx.notify?.transport({ ...d, transport: bk }, bk, "booked");
        const v = await transportFor(store, shop.id, d.id, now, ctx.fetchImpl);
        return { text: `✅ ${say(l, "Vehicle booked", "Gaadi book ho gayi")}\n${bookingText(bk, v, l, true, shop.id, now)}`, buttons: trackButtons(v, code, shop.id, l) };
      } catch (e) {
        // Price moved since the list was sent: show the new prices instead of charging them.
        if (e instanceof GuardrailError && /fare changed/.test(e.message)) {
          const again = await run(store, shop, { verb: "VAN", code }, ctx, l);
          return { ...again, text: `${e.message}\n\n${again.text}` };
        }
        throw e;
      }
    }

    case "TRACK": {
      const d = await deal();
      if (!d) return notFound(l, code, "deal");
      const v = await transportFor(store, shop.id, d.id, now, ctx.fetchImpl);
      if (v.booking?.status !== "booked") return { text: say(l, "No vehicle is booked for this deal.", "Is deal ke liye koi gaadi book nahi hai."), buttons: dealButtons(d, shop.id, l) };
      return { text: bookingText(v.booking, v, l, ctx.verifiedOwner, shop.id, now), buttons: trackButtons(v, code, shop.id, l) };
    }

    case "CANCELVAN": {
      const d = await deal();
      if (!d) return notFound(l, code, "deal");
      const bk = await cancelTransport(store, shop.id, d.id, now);
      await ctx.notify?.transport({ ...d, transport: bk }, bk, "cancelled");
      return { text: say(l, `Vehicle cancelled for ${d.qty} × ${d.name}. No charge.`, `${d.qty} × ${d.name} ki gaadi cancel. Koi charge nahi.`), buttons: [b(`VAN ${code}`, say(l, "Book again", "Phir se book karein"))] };
    }
  }
}

function trackButtons(v: TransportView, code: string, me: string, l: Lang): WaButton[] {
  const st = v.status?.stage;
  const out = [b(`TRACK ${code}`, say(l, "Refresh", "Taaza karein"))];
  if (v.booking?.booked_by_shop_id === me && (st === "assigned" || st === "at_pickup")) out.push(b(`CANCELVAN ${code}`, say(l, "Cancel vehicle", "Gaadi cancel")));
  out.push(b(`ROUTE ${code}`, "Directions"));
  return out;
}
