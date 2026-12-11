import { after } from "next/server";
import { ensureSeeded, getStore } from "@/lib/db";
import { MAX_VOICE_SECONDS, handleInbound } from "@/lib/inbound";
import { speakTelegram } from "@/lib/voice-reply";
import { rateLimited } from "@/lib/rate-limit";
import { downloadTelegramFile, sendTelegram, sendTyping, telegramConfigured, tg, validWebhookSecret } from "@/lib/telegram";
import type { Shop } from "@/lib/types";

export const maxDuration = 60;

// Telegram bot webhook. Register it once with /api/telegram/setup?key=<CRON_SECRET>,
// which points the bot at https://<your-app>/api/telegram with a secret header.

interface TgFile {
  file_id: string;
  file_size?: number;
  mime_type?: string;
}

interface TgMessage {
  message_id: number;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: TgFile[];
  voice?: TgFile & { duration?: number };
  audio?: TgFile;
  document?: TgFile;
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; data?: string; message?: TgMessage };
}

const LINK_WINDOW_MS = 15 * 60_000;

const WELCOME =
  "👋 Namaste! I'm Dukaan Saathi.\n\nTo connect your shop, open *Settings → Telegram* in the app and tap *Open Telegram*. Or send `LINK` and the 8-digit code from Settings.";

export async function POST(req: Request) {
  if (!telegramConfigured()) return new Response("Telegram is not configured", { status: 503 });
  if (!validWebhookSecret(req.headers.get("x-telegram-bot-api-secret-token"))) return new Response("Invalid secret", { status: 403 });

  const update = (await req.json().catch(() => null)) as TgUpdate | null;
  const cb = update?.callback_query;
  const msg = update?.message ?? cb?.message;
  // Only private chats: a shop's data shouldn't land in a group.
  if (!msg || msg.chat.type !== "private") return Response.json({ ok: true });
  const chatId = String(msg.chat.id);
  const started = Date.now();

  // Answer within Telegram's timeout and do the work afterwards (the agent can take a while).
  after(async () => {
    try {
      if (cb) await tg("answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});
      await handle(chatId, cb ? { message_id: msg.message_id, chat: msg.chat, text: cb.data ?? "" } : msg, started);
    } catch (e) {
      console.error("telegram reply failed", e);
      await sendTelegram(chatId, { text: "Sorry, something went wrong. Please try again." }).catch(() => {});
    }
  });
  return Response.json({ ok: true });
}

async function handle(chatId: string, msg: TgMessage, started: number): Promise<void> {
  const store = getStore();
  await ensureSeeded(store);
  const text = (msg.text ?? msg.caption ?? "").trim();

  // "/start 12345678" (from the t.me link in Settings) or "LINK 12345678": link this chat to the shop that issued the code.
  const link = text.match(/^\/start\s+(\d{6,8})$/i) ?? text.match(/^\/?link\s+(\d{6,8})$/i);
  if (link) {
    // Cap guesses per chat. Codes are 8 digits and live 15 minutes, so many accounts still can't
    // guess one; there's deliberately no global cap, which anyone could exhaust to block linking.
    if (rateLimited(`tg-link:${chatId}`, 5, LINK_WINDOW_MS)) {
      return sendTelegram(chatId, { text: "Too many link attempts. Please wait 15 minutes and try again." });
    }
    const target = await store.findShopByLinkCode(link[1]);
    if (!target || !target.link_code_expires || Date.parse(target.link_code_expires) < Date.now()) {
      return sendTelegram(chatId, { text: "That code has expired or is wrong. Get a new one from Settings in the app." });
    }
    const previous = await store.findShopByTelegram(chatId);
    if (previous && previous.id !== target.id) await store.updateShop(previous.id, { telegram_chat_id: null });
    await store.updateShop(target.id, { telegram_chat_id: chatId, link_code: null, link_code_expires: null });
    return sendTelegram(chatId, { text: `✅ Linked to *${target.name}*. You'll get the morning brief here, and you can reply HAAN/YES to approve orders.` });
  }

  let shop: Shop | null = await store.findShopByTelegram(chatId);
  const verifiedOwner = !!shop;
  if (/^\/(start|help)$/i.test(text) && !shop) return sendTelegram(chatId, { text: WELCOME });
  if (!shop && process.env.WHATSAPP_DEMO_FALLBACK !== "false") {
    // Unlinked chat: talk to the demo shop (read/update only; approvals need a linked chat).
    const demos = (await store.listShops()).filter((s) => s.is_demo);
    shop = demos.find((s) => s.id === process.env.WHATSAPP_DEMO_SHOP_ID) ?? demos[0] ?? null;
  }
  if (!shop) return sendTelegram(chatId, { text: "This chat isn't linked to a shop yet. In the app, open Settings → Telegram to link it." });
  if (/^\/(start|help)$/i.test(text)) {
    return sendTelegram(chatId, { text: `You're talking to *${shop.name}*. Ask about stock, send a photo of a bill or khata page, or a voice note.` });
  }

  await sendTyping(chatId);
  const media: { base64: string; mimeType: string }[] = [];
  const files: [TgFile | undefined, string][] = [
    [msg.photo?.at(-1), "image/jpeg"], // the largest size
    [msg.voice, msg.voice?.mime_type ?? "audio/ogg"],
    [msg.audio, msg.audio?.mime_type ?? "audio/mpeg"],
    [msg.document?.mime_type?.startsWith("image/") ? msg.document : undefined, msg.document?.mime_type ?? ""],
  ];
  for (const [f, mime] of files) {
    if (!f) continue;
    // Too-long voice notes are refused by handleInbound without being downloaded.
    if (f === msg.voice && (msg.voice?.duration ?? 0) > MAX_VOICE_SECONDS) {
      media.push({ base64: "", mimeType: mime });
      continue;
    }
    try {
      media.push(await downloadTelegramFile(f.file_id, mime));
    } catch (e) {
      console.warn("telegram media download failed", e);
    }
  }
  const reply = await handleInbound(store, shop, { text, media, verifiedOwner, sender: `tg:${chatId}`, voiceSeconds: msg.voice?.duration, receivedAt: started });
  await sendTelegram(chatId, reply);
  if (reply.speak) await speakTelegram(chatId, reply.speak, started);
}
