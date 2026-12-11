import "server-only";
import { synthesize } from "./ai/speech";
import { toMp3 } from "./ai/mp3";
import { signToken, validToken } from "./auth";
import type { Store } from "./db/store";
import { RETENTION } from "./privacy";
import { sendTelegramVoice } from "./telegram";
import type { Lang } from "./types";
import { sendWhatsAppAudio } from "./whatsapp";

// Sends a bot reply aloud, after its text has gone. Webhooks run on Vercel with a 60s limit,
// so speech is skipped when the text reply already took most of it: the owner has the
// answer in writing either way.

/** Don't start speech after this long into the request. */
export const SPEAK_BUDGET_MS = 40_000;
/** No speech call may run past this (Vercel's limit is 60s). */
const HARD_DEADLINE_MS = 55_000;
/** How long a WhatsApp clip link works. Twilio fetches it within seconds. */
const CLIP_LINK_MS = 10 * 60_000;

async function spokenMp3(speak: { text: string; lang: Lang }, started: number): Promise<Buffer | null> {
  if (Date.now() - started > SPEAK_BUDGET_MS) return null;
  const speech = await synthesize(speak.text, speak.lang, started + HARD_DEADLINE_MS);
  return speech ? toMp3(speech) : null;
}

/** Best effort: a failed voice reply is logged, never shown, since the text is already there. */
export async function speakTelegram(chatId: string, speak: { text: string; lang: Lang }, started: number): Promise<void> {
  try {
    const mp3 = await spokenMp3(speak, started);
    if (mp3) await sendTelegramVoice(chatId, mp3);
  } catch (e) {
    console.warn("telegram voice reply skipped", e instanceof Error ? e.message.slice(0, 200) : e);
  }
}

/** Signed, expiring link to a reply clip, served by /api/voice/clip. */
export function clipLink(origin: string, path: string, now = Date.now()): { url: string; status: string } {
  const e = String(now + CLIP_LINK_MS);
  const q = new URLSearchParams({ p: path, e, s: signToken("voice-clip", `${path}:${e}`) }).toString();
  return { url: `${origin}/api/voice/clip?${q}`, status: `${origin}/api/voice/clip/status?${q}` };
}

/** Checks a clip link's signature and expiry. `allowExpired` lets the delivery report delete it late. */
export function validClipLink(p: string | null, e: string | null, s: string | null, now = Date.now(), allowExpired = false): p is string {
  if (!p || !e || !/^[\w-]+\/[\w-]+\.mp3$/.test(p)) return false;
  if (!validToken("voice-clip", `${p}:${e}`, s)) return false;
  return allowExpired || Number(e) > now;
}

export async function speakWhatsApp(store: Store, shopId: string, phone: string, speak: { text: string; lang: Lang }, started: number, origin: string): Promise<void> {
  try {
    const mp3 = await spokenMp3(speak, started);
    if (!mp3) return;
    const path = await store.putVoiceClip(shopId, mp3);
    const link = clipLink(origin, path);
    try {
      await sendWhatsAppAudio(phone, link.url, link.status);
    } catch (e) {
      await store.deleteVoiceClip(path).catch(() => {});
      throw e;
    }
    // Sweep clips whose delivery report never came.
    await store.purgeVoiceClips(new Date(Date.now() - RETENTION.voiceReplyClipsHours * 3_600_000).toISOString()).catch(() => {});
  } catch (e) {
    console.warn("whatsapp voice reply skipped", e instanceof Error ? e.message.slice(0, 200) : e);
  }
}
