import "server-only";
import { z } from "zod";
import { LANGS, pick } from "../lang";
import type { Lang } from "../types";
import { generate, generateJson, mediaPart } from "./gemini";

// Voice in and out, for the WhatsApp and Telegram bots and the web chat's voice notes.
// DPDP: audio is only ever held in memory for the length of one request. Nothing here
// stores, logs or returns the owner's recording; only the transcript leaves this module.

export interface Transcript {
  text: string;
  lang: Lang;
}

const TRANSCRIBE_SYSTEM = `You transcribe short voice notes from the owner of a small Indian grocery shop (kirana).
They speak English, Hindi, Hinglish, Kannada, Tamil or Telugu, often mixing in English product names (Maggi, Parle-G, Surf).
Write down exactly what was said, nothing else: no answer, no summary, no translation.
Use the script normally used for the language spoken (Kannada script for Kannada, Tamil script for Tamil, Telugu script for Telugu, Devanagari for Hindi). For Hindi mixed with English (Hinglish), use Roman letters.
Keep numbers as digits. If nothing intelligible was said, return an empty transcript.
"language" is the main language spoken: en, hi (Hindi or Hinglish), kn, ta or te.`;

const TranscriptSchema = z.object({ transcript: z.string().max(4000), language: z.enum(LANGS) });

/** Turns a voice note into text and its language. Throws PublicError when the AI is busy. */
export async function transcribe(audio: { base64: string; mimeType: string }, deadline = Date.now() + 25_000): Promise<Transcript> {
  const out = await generateJson({
    system: TRANSCRIBE_SYSTEM,
    parts: [mediaPart(audio.base64, audio.mimeType), { text: "Transcribe this voice note." }],
    jsonSchema: {
      type: "object",
      properties: { transcript: { type: "string" }, language: { type: "string", enum: [...LANGS] } },
      required: ["transcript", "language"],
    },
    schema: TranscriptSchema,
    temperature: 0,
    deadline,
  });
  return { text: out.transcript.trim(), lang: out.language };
}

/** Longest text we turn into speech; the rest stays in the written reply. */
export const SPEAK_MAX_CHARS = 600;

/**
 * The part of a written reply worth saying aloud: no markdown, links, typed commands
 * ("ACCEPT 7631") or bullets, and capped in length at a sentence boundary.
 */
export function speakable(text: string, lang: Lang): string {
  let s = text
    .replace(/^\s*Heard:.*$/im, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/`[^`]*`/g, "")
    .replace(/\b[A-Z]{3,}(?:\s+[A-Z0-9]{2,})+\b/g, "") // typed commands and codes
    .replace(/[*_#>~|]+/g, "")
    .replace(/^\s*(?:[-•]|\d+\.)\s+/gm, "")
    .replace(/[👇👉✅❌⚠️🙏👍🧾📒📦🎤]/gu, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  if (s.length > SPEAK_MAX_CHARS) {
    const cut = s.slice(0, SPEAK_MAX_CHARS);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("।"), cut.lastIndexOf("\n"), cut.lastIndexOf("? "));
    s = (end > 200 ? cut.slice(0, end + 1) : cut).trim();
    s += " " + pick(lang, { en: "The rest is in the message.", hi: "बाकी मैसेज में लिखा है।", kn: "ಉಳಿದದ್ದು ಮೆಸೇಜ್‌ನಲ್ಲಿದೆ.", ta: "மீதி மெசேஜில் உள்ளது.", te: "మిగతాది మెసేజ్‌లో ఉంది." });
  }
  return s;
}

/** Gemini TTS models, newest first. GEMINI_TTS_MODEL overrides the first choice. */
function ttsModels(): string[] {
  const first = process.env.GEMINI_TTS_MODEL?.trim();
  const list = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"];
  return first ? [first, ...list.filter((m) => m !== first)] : list;
}

export interface Speech {
  /** 16-bit little-endian mono PCM. */
  pcm: Buffer;
  sampleRate: number;
}

/** Speaks a reply in the owner's language with Gemini TTS. Returns null when there's nothing to say. */
export async function synthesize(text: string, lang: Lang, deadline = Date.now() + 25_000): Promise<Speech | null> {
  const say = speakable(text, lang);
  if (!say) return null;
  const res = await generate(
    {
      // Only the words: Gemini TTS reads any instruction aloud, refuses a system instruction, and
      // detects the language itself (checked against the live API, all five languages).
      contents: [{ role: "user", parts: [{ text: say }] }],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: process.env.GEMINI_TTS_VOICE?.trim() || "Kore" } } },
        // Speech settings exist only on v1beta; the SDK's default v1 rejects them ("Unknown name speechConfig").
        httpOptions: { apiVersion: "v1beta" },
      },
    },
    deadline,
    ttsModels(),
  );
  const part = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part?.inlineData?.data) return null;
  const bytes = Buffer.from(part.inlineData.data, "base64");
  // Gemini TTS answers either raw PCM ("audio/L16;rate=24000") or a WAV file ("audio/wav").
  if (/wav/i.test(part.inlineData.mimeType ?? "") || bytes.toString("ascii", 0, 4) === "RIFF") return fromWav(bytes);
  const rate = Number(part.inlineData.mimeType?.match(/rate=(\d+)/)?.[1]) || 24_000;
  return { pcm: bytes, sampleRate: rate };
}

/** Reads 16-bit mono PCM and its sample rate out of a WAV file. */
export function fromWav(wav: Buffer): Speech {
  let rate = 24_000;
  for (let i = 12; i + 8 <= wav.length; ) {
    const id = wav.toString("ascii", i, i + 4);
    const size = wav.readUInt32LE(i + 4);
    if (id === "fmt ") rate = wav.readUInt32LE(i + 12);
    // Streamed WAVs can carry a placeholder size: take the rest of the file.
    if (id === "data") return { pcm: wav.subarray(i + 8, size && i + 8 + size <= wav.length ? i + 8 + size : wav.length), sampleRate: rate };
    i += 8 + size + (size % 2);
  }
  return { pcm: wav.subarray(Math.min(44, wav.length)), sampleRate: rate };
}

/** Wraps PCM in a WAV header, for browsers. */
export function toWav({ pcm, sampleRate }: Speech): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); // PCM chunk size
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28); // byte rate
  h.writeUInt16LE(2, 32); // block align
  h.writeUInt16LE(16, 34); // bits per sample
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Seconds of audio in a Speech. */
export function durationSec({ pcm, sampleRate }: Speech): number {
  return pcm.length / 2 / sampleRate;
}
