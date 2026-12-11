import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { WA_LIMITS, clip, hasOptions, normalizeReply, replyText, type WaReply } from "./wa-reply";

// Minimal Twilio WhatsApp client over REST, so there's no SDK dependency.
// Works with the free Twilio WhatsApp Sandbox (no Meta approval needed for a demo).

export function twilioConfigured(): boolean {
  return !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WHATSAPP_FROM);
}

/** https://www.twilio.com/docs/usage/security#validating-requests */
export function validTwilioSignature(authToken: string, signature: string | null, url: string, params: Record<string, string>): boolean {
  if (!signature) return false;
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  const expected = createHmac("sha1", authToken).update(Buffer.from(data, "utf-8")).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function toWhatsApp(phone: string): string {
  return phone.startsWith("whatsapp:") ? phone : `whatsapp:${phone}`;
}

export function fromWhatsApp(addr: string): string {
  return addr.replace(/^whatsapp:/, "");
}

function authHeader(): string {
  return "Basic " + Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64");
}

/** WhatsApp messages cap at ~1600 chars; split on line breaks. */
export function chunk(text: string, max = 1500): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if ((cur + "\n" + line).length > max && cur) {
      out.push(cur);
      cur = line;
    } else cur = cur ? cur + "\n" + line : line;
  }
  if (cur) out.push(cur);
  return out.length ? out : [""];
}

export async function sendWhatsApp(to: string, body: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!twilioConfigured()) throw new Error("Twilio is not configured");
  const sid = process.env.TWILIO_ACCOUNT_SID!;
  for (const part of chunk(body)) {
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: { Authorization: authHeader(), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: toWhatsApp(process.env.TWILIO_WHATSAPP_FROM!), To: toWhatsApp(to), Body: part }),
    });
    if (!res.ok) throw new Error(`Twilio send failed: ${res.status} ${await res.text()}`);
  }
}

// ---------------------------------------------------------------------------
// Buttons and pick-lists (Twilio Content API: twilio/quick-reply, twilio/list-picker).
// Inside the 24-hour window after the owner's last message these need no Meta
// approval. Anything that fails falls back to plain text with typed commands.
// ---------------------------------------------------------------------------

const SESSION_MS = 23 * 60 * 60 * 1000; // a little under WhatsApp's 24h, to be safe
const lastInbound = new Map<string, number>();

/** Call on every inbound message: it opens the window for buttons in alerts. */
export function markInbound(phone: string, now = Date.now()): void {
  if (lastInbound.size > 5000) lastInbound.clear();
  lastInbound.set(phone, now);
}

/** Whether this number messaged us recently enough for buttons (best effort, per server instance). */
/**
 * Inside WhatsApp's 24-hour window? Checks this instance's memory and, when given, the time
 * stored on the shop (a cron run starts on a fresh instance whose memory is empty).
 */
export function inSession(phone: string, now = Date.now(), storedIso?: string | null): boolean {
  const t = Math.max(lastInbound.get(phone) ?? 0, storedIso ? Date.parse(storedIso) || 0 : 0);
  return t > 0 && now - t < SESSION_MS;
}

/** The approved template for messages the app starts outside the window (one variable: the message). */
export function notifyTemplateSid(): string | null {
  return process.env.TWILIO_NOTIFY_TEMPLATE_SID?.trim() || null;
}

/**
 * Sends the approved template with the message as its one variable. WhatsApp variables can't
 * hold line breaks or run long, so the text is flattened and trimmed.
 */
export async function sendTemplate(to: string, text: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const sid = notifyTemplateSid();
  if (!twilioConfigured() || !sid) throw new Error("No WhatsApp template configured");
  const flat = text.replace(/\s*\n+\s*/g, " · ").replace(/\s{2,}/g, " ").trim();
  const body = flat.length > 900 ? flat.slice(0, 899) + "…" : flat;
  const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: { Authorization: authHeader(), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ From: toWhatsApp(process.env.TWILIO_WHATSAPP_FROM!), To: toWhatsApp(to), ContentSid: sid, ContentVariables: JSON.stringify({ "1": body }) }),
  });
  if (!res.ok) throw new Error(`Twilio template send failed: ${res.status} ${await res.text()}`);
}

const contentCache = new Map<string, string>();

/** Creates (once per distinct payload) the Content template for an interactive reply. */
async function contentSidFor(r: WaReply, fetchImpl: typeof fetch): Promise<string> {
  const body = clip(r.text, WA_LIMITS.body);
  const types: Record<string, unknown> = { "twilio/text": { body: clip(replyText(r), 1600) } };
  if (r.list?.rows.length) {
    types["twilio/list-picker"] = { body, button: r.list.button, items: r.list.rows.map((x) => ({ id: x.id, item: x.title, ...(x.description ? { description: x.description } : {}) })) };
  } else {
    types["twilio/quick-reply"] = { body, actions: (r.buttons ?? []).map((x) => ({ id: x.id, title: x.title })) };
  }
  const key = createHash("sha1").update(JSON.stringify(types)).digest("hex");
  const hit = contentCache.get(key);
  if (hit) return hit;
  const res = await fetchImpl("https://content.twilio.com/v1/Content", {
    method: "POST",
    headers: { Authorization: authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify({ friendly_name: `ds_${key.slice(0, 24)}`, language: "en", types }),
  });
  if (!res.ok) throw new Error(`Twilio content create failed: ${res.status} ${await res.text()}`);
  const sid = ((await res.json()) as { sid?: string }).sid;
  if (!sid) throw new Error("Twilio content create returned no sid");
  if (contentCache.size > 500) contentCache.clear();
  contentCache.set(key, sid);
  return sid;
}

/**
 * WHATSAPP_BUTTONS=false sends every reply as text with typed commands. For
 * senders where buttons are accepted by Twilio but never delivered (that failure
 * is asynchronous, so the text fallback below can't catch it).
 */
export function buttonsEnabled(): boolean {
  return process.env.WHATSAPP_BUTTONS?.trim().toLowerCase() !== "false";
}

/**
 * Sends a reply with buttons or a pick-list when it can, otherwise as text with
 * the options written out as commands. `interactive: false` forces text (used
 * for alerts outside the 24-hour window).
 */
export async function sendReply(to: string, reply: WaReply, opts: { interactive?: boolean; fetchImpl?: typeof fetch } = {}): Promise<void> {
  const r = normalizeReply(reply);
  const f = opts.fetchImpl ?? fetch;
  if (!hasOptions(r) || opts.interactive === false || !buttonsEnabled()) return sendWhatsApp(to, replyText(r), f);
  try {
    // A long text goes first on its own; the interactive message keeps a short body.
    let shown = r;
    if (r.text.length > WA_LIMITS.body) {
      await sendWhatsApp(to, r.text, f);
      shown = { ...r, text: "👇" };
    }
    const sid = await contentSidFor(shown, f);
    const res = await f(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`, {
      method: "POST",
      headers: { Authorization: authHeader(), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: toWhatsApp(process.env.TWILIO_WHATSAPP_FROM!), To: toWhatsApp(to), ContentSid: sid }),
    });
    if (!res.ok) throw new Error(`Twilio send failed: ${res.status} ${await res.text()}`);
  } catch (e) {
    console.warn("interactive reply failed, sending text", e);
    await sendWhatsApp(to, replyText(r), f);
  }
}

/**
 * Sends a spoken reply as WhatsApp audio. Twilio fetches `mediaUrl` itself; `statusCallback`
 * tells us when it has, so the clip can be deleted at once.
 */
export async function sendWhatsAppAudio(to: string, mediaUrl: string, statusCallback?: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!twilioConfigured()) throw new Error("Twilio is not configured");
  const params = new URLSearchParams({ From: toWhatsApp(process.env.TWILIO_WHATSAPP_FROM!), To: toWhatsApp(to), MediaUrl: mediaUrl });
  if (statusCallback) params.set("StatusCallback", statusCallback);
  const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: { Authorization: authHeader(), "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  if (!res.ok) throw new Error(`Twilio audio send failed: ${res.status} ${await res.text()}`);
}

const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

export async function downloadMedia(url: string): Promise<{ base64: string; mimeType: string }> {
  // Only fetch from Twilio's media host, with our credentials.
  const u = new URL(url);
  if (!/(^|\.)twilio\.com$/.test(u.hostname)) throw new Error("Unexpected media host");
  const res = await fetch(url, { headers: { Authorization: authHeader() }, redirect: "follow" });
  if (!res.ok) throw new Error(`Media download failed: ${res.status}`);
  // Refuse big files before reading them into memory (Twilio sends Content-Length).
  if (Number(res.headers.get("content-length") ?? 0) > MAX_MEDIA_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new Error("Media too large");
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_MEDIA_BYTES) throw new Error("Media too large");
  return { base64: buf.toString("base64"), mimeType: (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0] };
}

export function twiml(message?: string): Response {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = message ? `<Response><Message>${esc(message)}</Message></Response>` : "<Response></Response>";
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { headers: { "Content-Type": "text/xml" } });
}
