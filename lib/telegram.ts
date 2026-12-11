import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { hasOptions, normalizeReply, type WaReply } from "./wa-reply";

// Minimal Telegram Bot API client over REST (https://core.telegram.org/bots/api).
// Unlike WhatsApp there is no 24-hour window and no templates: once the owner
// has pressed Start, the bot can message them at any time, with buttons.

const API = "https://api.telegram.org";

export function telegramConfigured(): boolean {
  return !!process.env.TELEGRAM_BOT_TOKEN?.trim();
}

function token(): string {
  const t = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!t) throw new Error("Telegram is not configured");
  return t;
}

/**
 * Telegram sends this back in the X-Telegram-Bot-Api-Secret-Token header on every
 * webhook call. TELEGRAM_WEBHOOK_SECRET if set, otherwise derived from the token,
 * so the token is the only thing you have to configure. Allowed: A-Z a-z 0-9 _ -
 */
export function webhookSecret(): string {
  const s = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  if (s) return s;
  return createHash("sha256").update("dukaan-saathi-telegram:" + token()).digest("hex").slice(0, 48);
}

export function validWebhookSecret(header: string | null): boolean {
  if (!header || !telegramConfigured()) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(webhookSecret());
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function tg<T = unknown>(method: string, body: object, fetchImpl: typeof fetch = fetch): Promise<T> {
  const res = await fetchImpl(`${API}/bot${token()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!res.ok || !json.ok) throw new Error(`Telegram ${method} failed: ${res.status} ${json.description ?? ""}`.trim());
  return json.result as T;
}

let botUsername: string | null = null;

/** The bot's @username, for t.me links. Looked up once from the token. */
export async function getBotUsername(): Promise<string | null> {
  if (botUsername) return botUsername;
  if (!telegramConfigured()) return null;
  try {
    const me = await tg<{ username?: string }>("getMe", {});
    botUsername = me.username ?? null;
  } catch (e) {
    console.warn("telegram getMe failed", e);
  }
  return botUsername;
}

/** Telegram messages cap at 4096 chars; split on line breaks. */
function chunk(text: string, max = 4000): string[] {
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

/** Buttons and list rows become an inline keyboard. Each button's data is its command ("ACCEPT 7631"). */
export function keyboardFor(r: WaReply): { inline_keyboard: { text: string; callback_data: string }[][] } | undefined {
  if (!hasOptions(r)) return undefined;
  const n = normalizeReply(r);
  // callback_data is limited to 64 bytes; command ids are short, but drop any that aren't.
  const fits = (id: string) => Buffer.byteLength(id) <= 64;
  if (n.list?.rows.length) {
    return { inline_keyboard: n.list.rows.filter((x) => fits(x.id)).map((x) => [{ text: x.description ? `${x.title} · ${x.description}`.slice(0, 60) : x.title, callback_data: x.id }]) };
  }
  const buttons = (n.buttons ?? []).filter((x) => fits(x.id)).map((x) => ({ text: x.title, callback_data: x.id }));
  return buttons.length ? { inline_keyboard: [buttons] } : undefined;
}

/**
 * Sends a reply: text (WhatsApp-style *bold* works as Telegram Markdown), with
 * the buttons on the last part. If Markdown doesn't parse (a stray * or _), it
 * resends as plain text.
 */
export async function sendTelegram(chatId: string, reply: WaReply, fetchImpl: typeof fetch = fetch): Promise<void> {
  const parts = chunk(reply.text || "👍");
  const keyboard = keyboardFor(reply);
  for (let i = 0; i < parts.length; i++) {
    const body = { chat_id: chatId, text: parts[i], ...(i === parts.length - 1 && keyboard ? { reply_markup: keyboard } : {}) };
    try {
      await tg("sendMessage", { ...body, parse_mode: "Markdown" }, fetchImpl);
    } catch {
      await tg("sendMessage", body, fetchImpl);
    }
  }
}

/** Sends a spoken reply as a Telegram voice message (MP3 upload; nothing is stored on our side). */
export async function sendTelegramVoice(chatId: string, mp3: Buffer, fetchImpl: typeof fetch = fetch): Promise<void> {
  const form = new FormData();
  form.set("chat_id", chatId);
  form.set("voice", new Blob([new Uint8Array(mp3)], { type: "audio/mpeg" }), "saathi.mp3");
  const res = await fetchImpl(`${API}/bot${token()}/sendVoice`, { method: "POST", body: form });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!res.ok || !json.ok) throw new Error(`Telegram sendVoice failed: ${res.status} ${json.description ?? ""}`.trim());
}

/** Shows "typing…" while the agent works. Best effort. */
export async function sendTyping(chatId: string): Promise<void> {
  await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
}

const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

/** Downloads a photo or voice note the owner sent, by its file_id. */
export async function downloadTelegramFile(fileId: string, mimeHint: string): Promise<{ base64: string; mimeType: string }> {
  const file = await tg<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
  if (!file.file_path) throw new Error("Telegram file has no path");
  if (file.file_size && file.file_size > MAX_MEDIA_BYTES) throw new Error("Media too large");
  const res = await fetch(`${API}/file/bot${token()}/${file.file_path}`);
  if (!res.ok) throw new Error(`Telegram file download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_MEDIA_BYTES) throw new Error("Media too large");
  // Telegram serves files as application/octet-stream, so trust the message type instead.
  return { base64: buf.toString("base64"), mimeType: mimeHint };
}
