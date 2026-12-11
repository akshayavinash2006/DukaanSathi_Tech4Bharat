import "server-only";
import { Mp3Encoder } from "@breezystack/lamejs";
import type { Speech } from "./speech";

// WhatsApp and Telegram don't play WAV voice notes, so bot replies are sent as MP3.
// @breezystack/lamejs is a pure-JS encoder (no native code), so it runs on Vercel.

/** Encodes mono 16-bit PCM as a 48 kbps MP3. */
export function toMp3({ pcm, sampleRate }: Speech): Buffer {
  // Copy first: a Buffer can sit at an odd offset in Node's pool, which Int16Array refuses.
  const samples = new Int16Array(Uint8Array.from(pcm).buffer, 0, Math.floor(pcm.byteLength / 2));
  const enc = new Mp3Encoder(1, sampleRate, 48);
  const out: Buffer[] = [];
  const BLOCK = 1152 * 20;
  for (let i = 0; i < samples.length; i += BLOCK) {
    const chunk = enc.encodeBuffer(samples.subarray(i, i + BLOCK));
    if (chunk.length) out.push(Buffer.from(chunk));
  }
  const tail = enc.flush();
  if (tail.length) out.push(Buffer.from(tail));
  return Buffer.concat(out);
}
