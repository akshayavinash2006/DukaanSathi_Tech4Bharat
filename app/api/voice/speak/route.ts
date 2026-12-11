import { z } from "zod";
import { validReply } from "@/lib/auth";
import { synthesize, toWav } from "@/lib/ai/speech";
import { geminiConfigured } from "@/lib/ai/gemini";
import { errorResponse } from "@/lib/http";
import { LANGS } from "@/lib/lang";
import { needsNoticeConsent } from "@/lib/privacy";
import { clientIp, rateLimited } from "@/lib/rate-limit";
import { shopOr401 } from "@/lib/session";

export const maxDuration = 60;

// Reads an assistant reply aloud for the web chat (WAV). Only replies this server signed can be
// spoken, so the endpoint can't be used as a general text-to-speech service on our key.

const Body = z.object({ text: z.string().min(1).max(4000), sig: z.string().max(100), lang: z.enum(LANGS).optional() });

export async function POST(req: Request) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  if (!geminiConfigured()) return Response.json({ error: "Voice isn't set up on this server." }, { status: 501 });
  if (needsNoticeConsent(s.shop, true)) return Response.json({ error: "Please agree to the updated privacy notice to use voice." }, { status: 403 });
  const ip = clientIp(req);
  if (rateLimited(`voice-speak:${s.shop.id}:${ip}`, 20, 60_000) || (s.shop.is_demo && rateLimited(`voice-speak-demo-day:${ip}`, 100, 24 * 60 * 60_000))) {
    return Response.json({ error: "Too many voice replies. Wait a minute and try again." }, { status: 429 });
  }
  try {
    const body = Body.parse(await req.json());
    if (!validReply(s.shop.id, body.text, body.sig)) return Response.json({ error: "Not found" }, { status: 404 });
    const speech = await synthesize(body.text, body.lang ?? s.shop.language);
    if (!speech) return new Response(null, { status: 204 });
    return new Response(new Uint8Array(toWav(speech)), { headers: { "Content-Type": "audio/wav", "Cache-Control": "private, no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
