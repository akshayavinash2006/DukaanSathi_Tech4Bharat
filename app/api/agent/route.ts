import { ZodError, z } from "zod";
import { signReply, validReply } from "@/lib/auth";
import { GuardrailError } from "@/lib/guardrails";
import { runAgent } from "@/lib/agent/orchestrator";
import { transcribe } from "@/lib/ai/speech";
import { needsNoticeConsent } from "@/lib/privacy";
import type { Lang } from "@/lib/types";
import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { clientIp, rateLimited } from "@/lib/rate-limit";
import { shopOr401 } from "@/lib/session";

export const maxDuration = 60;

const Body = z.object({
  message: z.string().max(2000).default(""),
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(4000), sig: z.string().max(100).optional() })).max(20).default([]),
  audio: z.object({ base64: z.string().max(8_000_000), mimeType: z.string().regex(/^audio\//) }).optional(),
});

/**
 * Every message costs AI calls on the shared key, and demo shops need no login, so cap
 * per visitor and per shop. Demo shops get a daily cap too, so one visitor can't use
 * up the quota for everyone.
 */
function overLimit(req: Request, shopId: string, isDemo: boolean): boolean {
  const ip = clientIp(req);
  return (
    rateLimited(`agent-ip:${ip}`, 20, 60_000) ||
    rateLimited(`agent-shop:${shopId}:${ip}`, 12, 60_000) ||
    (isDemo && rateLimited(`agent-demo-day:${ip}`, 150, 24 * 60 * 60_000))
  );
}

export async function POST(req: Request) {
  const t0 = Date.now();
  const s = await shopOr401();
  if ("error" in s) return s.error;
  if (overLimit(req, s.shop.id, s.shop.is_demo)) {
    return Response.json({ error: "You're sending messages too fast. Wait a minute and try again." }, { status: 429 });
  }
  try {
    const body = Body.parse(await req.json());
    if (!body.message.trim() && !body.audio) return Response.json({ error: "Say something" }, { status: 400 });
    // Assistant turns must carry the signature we gave them; anything else the browser
    // claims the assistant said is dropped (it could be used to steer the model).
    const history = body.history.filter((h) => h.role === "user" || validReply(s.shop.id, h.text, h.sig)).map(({ role, text }) => ({ role, text }));
    // Voice notes are turned into text first (the recording is dropped after this request).
    let heard: { text: string; lang: Lang } | null = null;
    if (body.audio) {
      if (needsNoticeConsent(s.shop, true)) return Response.json({ error: "Please agree to the updated privacy notice (banner at the top) to use voice." }, { status: 403 });
      heard = await transcribe(body.audio, t0 + 25_000);
      if (!heard.text) return Response.json({ error: "Sorry, I couldn't hear that clearly. Please try again." }, { status: 422 });
    }
    const message = heard ? [body.message.trim(), heard.text].filter(Boolean).join("\n") : body.message;
    const out = await runAgent({
      store: getStore(),
      shopId: s.shop.id,
      channel: "web",
      message,
      history,
      inputMode: heard ? "voice" : "text",
      spokenLang: heard?.lang,
      startedAt: t0,
    });
    // Voice in, voice out (unless the owner turned it off): the browser fetches /api/voice/speak.
    const speak = !!heard && out.usedModel && s.shop.voice_replies !== false;
    return Response.json({ ...out, heard: heard?.text ?? null, lang: heard?.lang ?? s.shop.language, speak, sig: signReply(s.shop.id, out.text) });
  } catch (e) {
    if (e instanceof ZodError || e instanceof GuardrailError) return errorResponse(e);
    // AI/provider failures: log the details, show the owner something readable.
    console.error("agent failed", e);
    const busy = e instanceof Error && /busy|429|503|504|quota|deadline|timeout/i.test(e.message);
    return Response.json(
      { error: busy ? "The assistant is busy right now. Please try again in a minute." : "The assistant couldn't answer that. Please try again." },
      { status: busy ? 503 : 500 },
    );
  }
}
