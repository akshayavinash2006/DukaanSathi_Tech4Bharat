import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// End-to-end voice against the REAL Gemini API. Opt-in: it spends API quota, so it runs only with
//   GEMINI_E2E=1 GEMINI_API_KEY=<paid-tier test key> npx vitest run tests/voice-gemini.e2e.test.ts
// Supabase, Twilio and Telegram are never called: the store is in memory and nothing is sent.
// Spoken audio is made with Gemini TTS and fed back in, so no microphone is needed.
// VOICE_E2E_OUT=<dir> also saves the generated speech as WAV files to listen to.

const RUN = process.env.GEMINI_E2E === "1" && !!process.env.GEMINI_API_KEY;

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void Promise.resolve().then(fn) }));
const who: { shopId: string | null } = { shopId: null };
vi.mock("@/lib/session", () => ({
  shopOr401: async () => {
    const shop = who.shopId ? await getStore().getShop(who.shopId) : null;
    return shop ? { shop } : { error: Response.json({ error: "Please log in" }, { status: 401 }) };
  },
}));

import { GoogleGenAI, Modality, type LiveServerMessage } from "@google/genai";
import { POST as agentRoute } from "@/app/api/agent/route";
import { POST as liveToken } from "@/app/api/voice/live-token/route";
import { POST as speakRoute } from "@/app/api/voice/speak/route";
import { POST as voiceTool } from "@/app/api/voice/tool/route";
import { toMp3 } from "@/lib/ai/mp3";
import { synthesize, toWav, transcribe, type Speech } from "@/lib/ai/speech";
import { getStore } from "@/lib/db";
import { MemoryStore } from "@/lib/db/memory";
import { handleInbound } from "@/lib/inbound";
import { generateSeed } from "@/lib/seed";
import type { Lang } from "@/lib/types";

const OUT = process.env.VOICE_E2E_OUT;
const save = (name: string, s: Speech) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, `${name}.wav`), toWav(s));
};
const wav = (s: Speech) => ({ base64: toWav(s).toString("base64"), mimeType: "audio/wav" });
const timed = async <T>(f: () => Promise<T>): Promise<[T, number]> => {
  const t = Date.now();
  return [await f(), Date.now() - t];
};

/** What a shop owner might say, and a word the transcript must contain. */
const SAID: Record<Lang, { text: string; expect: RegExp }> = {
  en: { text: "Maggi is finished. What should I order today?", expect: /maggi/i },
  hi: { text: "मैगी खत्म हो गया है। आज क्या ऑर्डर करूँ?", expect: /मैगी|maggi/i },
  kn: { text: "ಮ್ಯಾಗಿ ಖಾಲಿಯಾಗಿದೆ. ಇವತ್ತು ಏನು ಆರ್ಡರ್ ಮಾಡಲಿ?", expect: /ಮ್ಯಾಗಿ|maggi/i },
  ta: { text: "மேகி தீர்ந்துவிட்டது. இன்று என்ன ஆர்டர் செய்யலாம்?", expect: /மேகி|மேக்கி|maggi/i },
  te: { text: "మ్యాగీ అయిపోయింది. ఈరోజు ఏమి ఆర్డర్ చేయాలి?", expect: /మ్యాగీ|మ్యాగి|maggi/i },
};
const LANGS = Object.keys(SAID) as Lang[];

async function freshStore() {
  const store = new MemoryStore();
  await store.resetDemo(generateSeed());
  (globalThis as { __dukaanStore?: unknown }).__dukaanStore = store;
  return store;
}

/** 24 kHz TTS audio → the 16 kHz PCM the Live API takes from a microphone. */
function to16k({ pcm, sampleRate }: Speech): Buffer {
  const src = new Int16Array(Uint8Array.from(pcm).buffer);
  const n = Math.floor((src.length * 16000) / sampleRate);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const x = (i * sampleRate) / 16000;
    const a = src[Math.floor(x)] ?? 0;
    const b = src[Math.min(src.length - 1, Math.floor(x) + 1)] ?? a;
    out.writeInt16LE(Math.round(a + (b - a) * (x - Math.floor(x))), i * 2);
  }
  return out;
}

const speech: Partial<Record<Lang, Speech>> = {};
const log: string[] = [];
const note = (s: string) => {
  log.push(s);
  console.info(s);
};

describe.runIf(RUN)("voice against real Gemini", { timeout: 180_000 }, () => {
  it("speaks in all five languages (Gemini TTS) and encodes MP3 for the bots", async () => {
    for (const l of LANGS) {
      const [s, ms] = await timed(() => synthesize(SAID[l].text, l));
      expect(s, l).not.toBeNull();
      const secs = s!.pcm.length / 2 / s!.sampleRate;
      expect(secs, l).toBeGreaterThan(1);
      speech[l] = s!;
      save(`said-${l}`, s!);
      const mp3 = toMp3(s!);
      expect(mp3[0]).toBe(0xff);
      note(`TTS ${l}: ${secs.toFixed(1)}s of audio in ${ms} ms, ${s!.sampleRate} Hz, MP3 ${Math.round(mp3.length / 1024)} KB`);
    }
  });

  it("transcribes each language back, in its own script, with the right language", async () => {
    for (const l of LANGS) {
      const s = speech[l] ?? (await synthesize(SAID[l].text, l))!;
      const [heard, ms] = await timed(() => transcribe(wav(s)));
      note(`STT ${l}: "${heard.text}" → ${heard.lang} in ${ms} ms`);
      expect(heard.lang, l).toBe(l);
      expect(heard.text, l).toMatch(SAID[l].expect);
    }
  });

  it("a Telugu voice note on the bot: transcribed, stock recorded, Telugu reply, spoken back in time", async () => {
    const store = await freshStore();
    const shop = (await store.getShop("shop-sharma"))!;
    const started = Date.now();
    const s = speech.te ?? (await synthesize(SAID.te.text, "te"))!;
    const reply = await handleInbound(store, shop, { text: "", media: [wav(s)], verifiedOwner: true, sender: "tg:e2e-te" });
    const textMs = Date.now() - started;
    note(`Bot reply (te) in ${textMs} ms:\n${reply.text}`);
    expect(reply.text).toMatch(/^🎤 “/);
    expect(reply.text).toMatch(/[ఀ-౿]/); // Telugu script in the answer
    expect(reply.speak?.lang).toBe("te");
    const [run] = await store.listAgentRuns("shop-sharma", 1);
    note(`Tools: ${run.steps.map((x) => x.tool).join(", ") || "none"}`);
    expect(run.steps.some((x) => x.tool === "record_stock_update")).toBe(true);

    const [spoken, ttsMs] = await timed(() => synthesize(reply.speak!.text, "te"));
    expect(spoken).not.toBeNull();
    save("bot-reply-te", spoken!);
    const mp3 = toMp3(spoken!);
    const total = Date.now() - started;
    note(`Spoken reply: ${(spoken!.pcm.length / 2 / spoken!.sampleRate).toFixed(1)}s, TTS ${ttsMs} ms, MP3 ${Math.round(mp3.length / 1024)} KB; total ${total} ms`);
    expect(total).toBeLessThan(55_000);
  });

  it("a spoken 'yes' with drafts waiting never approves them", async () => {
    const store = await freshStore();
    const { createDraftOrders } = await import("@/lib/orders");
    const { buildSnapshot } = await import("@/lib/snapshot");
    await createDraftOrders(store, (await buildSnapshot(store, "shop-sharma"))!, "cron");
    const before = (await buildSnapshot(store, "shop-sharma"))!.pending.length;
    const s = (await synthesize("Haan, approve kar do.", "hi"))!;
    const reply = await handleInbound(store, (await store.getShop("shop-sharma"))!, { text: "", media: [wav(s)], verifiedOwner: true, sender: "tg:e2e-yes" });
    note(`Spoken yes → ${reply.text.slice(0, 160)}`);
    expect((await buildSnapshot(store, "shop-sharma"))!.pending.length).toBe(before);
  });

  it("web chat: Kannada voice note → reply signed, then played through /api/voice/speak", async () => {
    await freshStore();
    who.shopId = "shop-lakshmi";
    const s = speech.kn ?? (await synthesize(SAID.kn.text, "kn"))!;
    const res = await agentRoute(new Request("http://localhost/api/agent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "", audio: wav(s) }) }));
    const data = await res.json();
    note(`Web (kn): heard "${data.heard}" → ${String(data.text).slice(0, 200)}`);
    expect(res.status).toBe(200);
    expect(data.lang).toBe("kn");
    expect(data.speak).toBe(true);
    const audio = await speakRoute(new Request("http://localhost/api/voice/speak", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: data.text, sig: data.sig, lang: data.lang }) }));
    expect(audio.status).toBe(200);
    expect(audio.headers.get("content-type")).toBe("audio/wav");
    const bytes = Buffer.from(await audio.arrayBuffer());
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    if (OUT) writeFileSync(path.join(OUT, "web-reply-kn.wav"), bytes);
  });

  it("live talk: token locks the session; spoken Tamil question runs a tool on our server and gets a spoken answer", async () => {
    await freshStore();
    who.shopId = "shop-balaji";
    const tok = await liveToken(new Request("http://localhost/api/voice/live-token", { method: "POST" }));
    const { token, model, session: liveSession } = await tok.json();
    expect(tok.status).toBe(200);
    expect(token).toBeTruthy();

    const question = (await synthesize("இன்று எந்த பொருள்கள் எக்ஸ்பைர் ஆகப்போகின்றன?", "ta"))!;
    save("live-question-ta", question);
    const ai = new GoogleGenAI({ apiKey: token, httpOptions: { apiVersion: "v1alpha" } });
    const heard: string[] = [];
    const said: string[] = [];
    const tools: string[] = [];
    let audioChunks = 0;
    let done!: () => void;
    let fail!: (e: unknown) => void;
    const finished = new Promise<void>((res, rej) => ((done = res), (fail = rej)));
    const t0 = Date.now();
    let firstAudioMs = 0;
    const sessionPromise = ai.live.connect({
      model,
      config: { responseModalities: [Modality.AUDIO] },
      callbacks: {
        onmessage: async (m: LiveServerMessage) => {
          if (m.toolCall?.functionCalls?.length) {
            const functionResponses = [];
            for (const c of m.toolCall.functionCalls) {
              tools.push(c.name ?? "?");
              const r = await voiceTool(new Request("http://localhost/api/voice/tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: liveSession, name: c.name, args: c.args ?? {} }) }));
              const body = await r.json();
              functionResponses.push({ id: c.id, name: c.name, response: r.ok ? body.result : { error: body.error } });
            }
            (await sessionPromise).sendToolResponse({ functionResponses });
          }
          const sc = m.serverContent;
          if (sc?.inputTranscription?.text) heard.push(sc.inputTranscription.text);
          if (sc?.outputTranscription?.text) said.push(sc.outputTranscription.text);
          for (const p of sc?.modelTurn?.parts ?? []) {
            if (p.inlineData?.mimeType?.startsWith("audio/")) {
              audioChunks++;
              firstAudioMs ||= Date.now() - t0;
            }
          }
          if (sc?.turnComplete && audioChunks) done();
        },
        onerror: (e) => fail(new Error(`live error: ${(e as ErrorEvent).message}`)),
        onclose: (e) => (audioChunks ? done() : fail(new Error(`live closed: ${(e as CloseEvent).code} ${(e as CloseEvent).reason}`))),
      },
    });
    const live = await sessionPromise;
    // Stream the question like a microphone would: 100 ms chunks of 16 kHz PCM, then silence.
    const pcm = Buffer.concat([to16k(question), Buffer.alloc(16000 * 2 * 2)]);
    for (let i = 0; i < pcm.length; i += 3200) {
      live.sendRealtimeInput({ audio: { data: pcm.subarray(i, i + 3200).toString("base64"), mimeType: "audio/pcm;rate=16000" } });
      await new Promise((r) => setTimeout(r, 100));
    }
    await Promise.race([finished, new Promise((_, rej) => setTimeout(() => rej(new Error("no live answer in 60s")), 60_000))]);
    live.close();
    note(`Live (${model}): heard "${heard.join("")}"; tools ${tools.join(", ") || "none"}; said "${said.join("")}"; ${audioChunks} audio chunks, first after ${firstAudioMs} ms`);
    expect(audioChunks).toBeGreaterThan(0);
    expect(tools.length).toBeGreaterThan(0);
    const runs = await getStore().listAgentRuns("shop-balaji", 5);
    expect(runs.some((r) => r.input.startsWith("🎙️ live") && r.steps.length)).toBe(true);
  });

  it("summary", () => {
    if (OUT) {
      mkdirSync(OUT, { recursive: true });
      writeFileSync(path.join(OUT, "report.txt"), log.join("\n\n") + "\n");
    }
    expect(log.length).toBeGreaterThan(0);
  });
});
