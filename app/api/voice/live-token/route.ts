import { GoogleGenAI, Modality } from "@google/genai";
import { systemPrompt } from "@/lib/agent/orchestrator";
import { TOOL_DECLARATIONS } from "@/lib/agent/tools";
import { liveConfigured } from "@/lib/ai/gemini";
import { errorResponse } from "@/lib/http";
import { LIVE_SESSION_MS, newLiveSession } from "@/lib/live-session";
import { needsNoticeConsent } from "@/lib/privacy";
import { clientIp, rateLimited } from "@/lib/rate-limit";
import { shopOr401 } from "@/lib/session";

// Starts a live voice conversation (Gemini Live API). The browser talks to Google directly over a
// WebSocket using a single-use, short-lived token minted here, so our API key never reaches it.
// The token locks the model, the system prompt and the tools: the browser can't change them.
// Tools still run on our server (/api/voice/tool), under the same rules as the chat agent, and
// none of them can approve an order or change the budget.

const LIVE_MODEL = process.env.GEMINI_LIVE_MODEL?.trim() || "gemini-3.8-live";

export async function POST(req: Request) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  // Only the Gemini API (key) issues browser tokens; on Vertex alone the app falls back to voice notes.
  if (!liveConfigured()) return Response.json({ error: "Live talk isn't available on this server." }, { status: 501 });
  if (needsNoticeConsent(s.shop, true)) return Response.json({ error: "Please agree to the updated privacy notice to use voice." }, { status: 403 });
  const ip = clientIp(req);
  if (rateLimited(`voice-live:${s.shop.id}:${ip}`, 5, 10 * 60_000) || (s.shop.is_demo && rateLimited(`voice-live-demo-day:${ip}`, 20, 24 * 60 * 60_000))) {
    return Response.json({ error: "Too many live sessions. Wait a few minutes and try again." }, { status: 429 });
  }
  try {
    const now = Date.now();
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { apiVersion: "v1alpha" } });
    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime: new Date(now + LIVE_SESSION_MS).toISOString(),
        newSessionExpireTime: new Date(now + 60_000).toISOString(),
        // Setting the constraints locks every field below for sessions using this token.
        liveConnectConstraints: {
          model: LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: systemPrompt(s.shop, "web", new Date(now), "live"),
            tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: process.env.GEMINI_TTS_VOICE?.trim() || "Kore" } } },
          },
        },
        httpOptions: { apiVersion: "v1alpha" },
      },
    });
    if (!token.name) throw new Error("Live token missing");
    return Response.json({ token: token.name, model: LIVE_MODEL, session: newLiveSession(s.shop.id, now), maxMs: LIVE_SESSION_MS });
  } catch (e) {
    return errorResponse(e);
  }
}
