import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number }) => Promise<Buffer>;

// ---------------------------------------------------------------------------
// Passwords: scrypt with a random per-user salt. Stored as scrypt$salt$hash.
// ---------------------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1 };
const KEYLEN = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize("NFKC"), salt, KEYLEN, SCRYPT);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, saltB64, hashB64] = stored.split("$");
  if (kind !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const actual = await scrypt(password.normalize("NFKC"), Buffer.from(saltB64, "base64"), expected.length, SCRYPT);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Hash work for unknown usernames too, so response time doesn't reveal which usernames exist. */
export const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$" + Buffer.alloc(KEYLEN).toString("base64");

export function validateUsername(u: string): string | null {
  if (!/^[a-z0-9_.]{3,32}$/.test(u)) return "Username: 3–32 characters, lowercase letters, numbers, _ or .";
  return null;
}

export function validatePassword(p: string): string | null {
  if (p.length < 8) return "Password must be at least 8 characters";
  if (p.length > 200) return "Password is too long";
  return null;
}

// ---------------------------------------------------------------------------
// Sessions: a signed cookie, no session table. HMAC-SHA256 over the payload.
// ---------------------------------------------------------------------------

export interface SessionPayload {
  s: string; // shop id ("" in a porter session)
  u: string | null; // user id (null for demo shops)
  e: number; // expiry, epoch seconds
  /** Absent in shop sessions (and in every cookie made before porters existed). */
  k?: "porter";
  p?: string; // porter id, in a porter session
}

export const SESSION_TTL_DAYS = 30;

// Kept on globalThis so dev-mode module reloads don't rotate it (which would log everyone out).
const g = globalThis as unknown as { __dukaanSessionSecret?: string; __dukaanSecretWarned?: boolean };

/** Server-only secrets that are the same on every instance of one deployment. */
const STABLE_SECRETS = ["SUPABASE_SERVICE_ROLE_KEY", "CRON_SECRET", "TWILIO_AUTH_TOKEN", "TELEGRAM_BOT_TOKEN", "GEMINI_API_KEY"] as const;

/**
 * SESSION_SECRET if set. Otherwise one derived from another server secret (the same on every
 * serverless instance, so a cookie signed on one verifies on the next), or, only if there is
 * none at all, a per-process random value: then sessions reset on restart and, on serverless,
 * break between instances, so production logs a loud warning.
 */
export function sessionSecret(): string {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const base = STABLE_SECRETS.find((k) => process.env[k]);
  // (The Supabase form is unchanged from before, so existing logins stay valid.)
  if (base) return createHash("sha256").update((base === "SUPABASE_SERVICE_ROLE_KEY" ? "dukaan-session:" : `dukaan-session:${base}:`) + process.env[base]).digest("hex");
  if (process.env.NODE_ENV === "production" && !g.__dukaanSecretWarned) {
    g.__dukaanSecretWarned = true;
    console.error("SESSION_SECRET is not set: sessions use a per-process key and will log people out between server instances. Set SESSION_SECRET (openssl rand -hex 32).");
  }
  g.__dukaanSessionSecret ??= randomBytes(32).toString("hex");
  return g.__dukaanSessionSecret;
}

const b64url = (b: Buffer) => b.toString("base64url");
const sign = (data: string, secret: string) => b64url(createHmac("sha256", secret).update(data).digest());

export function signSession(p: Omit<SessionPayload, "e">, secret = sessionSecret(), now = Date.now()): string {
  const payload: SessionPayload = { ...p, e: Math.floor(now / 1000) + SESSION_TTL_DAYS * 86400 };
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${sign(body, secret)}`;
}

/**
 * Signs an assistant reply for one shop, so the browser can send chat history back without
 * being able to put words in the assistant's mouth (lib/agent history check).
 */
export function signReply(shopId: string, text: string, secret = sessionSecret()): string {
  return sign(`reply:${shopId}:${text}`, secret);
}

export function validReply(shopId: string, text: string, sig: string | undefined, secret = sessionSecret()): boolean {
  if (!sig) return false;
  const a = Buffer.from(signReply(shopId, text, secret));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Signs a short-lived capability (voice clip links, live voice sessions). `purpose` keeps signatures from being reused across features. */
export function signToken(purpose: string, data: string, secret = sessionSecret()): string {
  return sign(`${purpose}:${data}`, secret);
}

export function validToken(purpose: string, data: string, sig: string | null | undefined, secret = sessionSecret()): boolean {
  if (!sig) return false;
  const a = Buffer.from(signToken(purpose, data, secret));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifySession(token: string | undefined, secret = sessionSecret(), now = Date.now()): SessionPayload | null {
  if (!token) return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = Buffer.from(sign(body, secret));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as SessionPayload;
    if (typeof p.s !== "string" || typeof p.e !== "number" || p.e * 1000 < now) return null;
    if (p.k !== undefined && (p.k !== "porter" || typeof p.p !== "string" || typeof p.u !== "string")) return null;
    return p;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Shop setup helpers
// ---------------------------------------------------------------------------

/** First digit of an Indian PIN code → postal region (used for festival calendars). */
export function regionFromPincode(pin: string): "north" | "south" | "east" | "west" {
  const d = pin.trim()[0];
  if (d === "1" || d === "2") return "north";
  if (d === "3" || d === "4") return "west";
  if (d === "5" || d === "6") return "south";
  return "east";
}

/** Neighbouring shops share a cluster: same PIN code. */
export function clusterFromPincode(pin: string): string {
  return `pin-${pin.trim()}`;
}

/** 8 digits: 100 million possibilities against a 15-minute code and 5 tries per sender, so guessing is hopeless. */
export function newLinkCode(): string {
  return String(randomBytes(4).readUInt32BE() % 100_000_000).padStart(8, "0");
}

export const LINK_TTL_MS = 15 * 60_000;

/**
 * One code links either WhatsApp or Telegram: if the shop already has an unexpired code,
 * reuse it, so getting a Telegram code doesn't cancel the WhatsApp one the owner just got.
 */
export async function issueLinkCode(store: { findShopByLinkCode(c: string): Promise<{ id: string } | null>; updateShop(id: string, p: { link_code: string; link_code_expires: string }): Promise<void> }, shop: { id: string; link_code: string | null; link_code_expires: string | null }, now = Date.now()): Promise<{ code: string; expires: string }> {
  if (shop.link_code && shop.link_code_expires && Date.parse(shop.link_code_expires) - now > 2 * 60_000) {
    return { code: shop.link_code, expires: shop.link_code_expires };
  }
  let code = newLinkCode();
  for (let i = 0; i < 5 && (await store.findShopByLinkCode(code)); i++) code = newLinkCode();
  const expires = new Date(now + LINK_TTL_MS).toISOString();
  await store.updateShop(shop.id, { link_code: code, link_code_expires: expires });
  return { code, expires };
}
