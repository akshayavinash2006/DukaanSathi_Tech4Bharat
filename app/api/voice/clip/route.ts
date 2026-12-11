import { getStore } from "@/lib/db";
import { validClipLink } from "@/lib/voice-reply";

// Serves a spoken bot reply (MP3) to Twilio, which needs a URL to send WhatsApp audio.
// The link is signed and expires in minutes; the clip is our generated speech, never the
// owner's recording, and is deleted once WhatsApp reports delivery (./status).

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const p = q.get("p");
  if (!validClipLink(p, q.get("e"), q.get("s"))) return new Response("Not found", { status: 404 });
  const mp3 = await getStore().getVoiceClip(p);
  if (!mp3) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(mp3), { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, no-store" } });
}
