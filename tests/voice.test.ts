import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Voice: voice notes are transcribed and answered, but never approve orders or run commands;
// spoken replies follow the owner's setting; reply clips are signed, short-lived and purged;
// live voice tools run on the server for the session's own shop only. Gemini is replaced by
// fakes; the store, inbound routing, agent loop and routes are the real ones.
vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void Promise.resolve().then(fn) }));

const ai = vi.hoisted(() => ({ transcript: "", language: "hi" as string, reply: "Theek hai.", transcribed: 0, agentCalls: 0 }));
vi.mock("@/lib/ai/gemini", async (orig) => ({
  ...(await orig<typeof import("@/lib/ai/gemini")>()),
  geminiConfigured: () => true,
  generateJson: async () => {
    ai.transcribed++;
    return { transcript: ai.transcript, language: ai.language };
  },
  generate: async () => {
    ai.agentCalls++;
    return { text: ai.reply, functionCalls: undefined, candidates: [{ content: { role: "model", parts: [{ text: ai.reply }] } }] };
  },
}));

const who: { shopId: string | null } = { shopId: null };
vi.mock("@/lib/session", () => ({
  shopOr401: async () => {
    const shop = who.shopId ? await getStore().getShop(who.shopId) : null;
    return shop ? { shop } : { error: Response.json({ error: "Please log in" }, { status: 401 }) };
  },
}));

import { POST as voiceTool } from "@/app/api/voice/tool/route";
import { toMp3 } from "@/lib/ai/mp3";
import { fromWav, speakable, toWav } from "@/lib/ai/speech";
import { getStore } from "@/lib/db";
import { MemoryStore } from "@/lib/db/memory";
import { handleInbound } from "@/lib/inbound";
import { checkLiveSession, newLiveSession } from "@/lib/live-session";
import { createDraftOrders } from "@/lib/orders";
import { NOTICE_VERSION, needsNoticeConsent } from "@/lib/privacy";
import { generateSeed } from "@/lib/seed";
import { buildSnapshot } from "@/lib/snapshot";
import type { Shop } from "@/lib/types";
import { clipLink, validClipLink } from "@/lib/voice-reply";

const NOW = new Date("2026-12-10T06:00:00Z");
const VOICE = [{ base64: "AAAA", mimeType: "audio/ogg" }];
let store: MemoryStore;
let n = 0;
const sender = () => `tg:test-${++n}`; // fresh rate-limit keys per call

beforeEach(async () => {
  store = new MemoryStore();
  await store.resetDemo(generateSeed(NOW));
  (globalThis as { __dukaanStore?: unknown }).__dukaanStore = store;
  Object.assign(ai, { transcript: "", language: "hi", reply: "Theek hai.", transcribed: 0, agentCalls: 0 });
});

const shop = async (id = "shop-sharma") => (await store.getShop(id))!;
const pending = async () => (await buildSnapshot(store, "shop-sharma"))!.pending.length;

describe("voice notes on the bots", { timeout: 20_000 }, () => {
  it("a spoken 'haan' never approves drafts: the agent answers instead", async () => {
    await createDraftOrders(store, (await buildSnapshot(store, "shop-sharma"))!, "cron");
    const before = await pending();
    expect(before).toBeGreaterThan(0);
    for (const [transcript, language] of [["haan", "hi"], ["YES", "en"], ["ಹೌದು", "kn"], ["అవును", "te"]]) {
      Object.assign(ai, { transcript, language });
      const r = await handleInbound(store, await shop(), { text: "", media: VOICE, verifiedOwner: true, sender: sender() });
      expect(r.text).toContain(`“${transcript}”`);
      expect(await pending()).toBe(before);
    }
    expect(ai.agentCalls).toBe(4);
  });

  it("a spoken command code is not run as a command", async () => {
    ai.transcript = "ACCEPT 7631";
    const r = await handleInbound(store, await shop(), { text: "", media: VOICE, verifiedOwner: true, sender: sender() });
    expect(ai.agentCalls).toBe(1);
    expect(r.text).toContain("Theek hai.");
  });

  it("typed approvals now understand Telugu, Kannada and Tamil", async () => {
    for (const text of ["avunu", "అవును", "ಸರಿ", "சரி"]) {
      await store.resetDemo(generateSeed(NOW));
      await createDraftOrders(store, (await buildSnapshot(store, "shop-sharma"))!, "cron");
      const r = await handleInbound(store, await shop(), { text, media: [], verifiedOwner: true, sender: sender() });
      expect({ text, approved: /Approve/.test(r.text), left: await pending() }).toEqual({ text, approved: true, left: 0 });
    }
  });

  it("speaks back in the spoken language, unless voice replies are off", async () => {
    Object.assign(ai, { transcript: "Maggi khaali aaytu", language: "kn" });
    const on = await handleInbound(store, await shop(), { text: "", media: VOICE, verifiedOwner: true, sender: sender() });
    expect(on.speak).toEqual({ text: "Theek hai.", lang: "kn" });

    await store.updateShop("shop-sharma", { voice_replies: false });
    const off = await handleInbound(store, await shop(), { text: "", media: VOICE, verifiedOwner: true, sender: sender() });
    expect(off.speak).toBeUndefined();

    const typed = await handleInbound(store, await shop(), { text: "Maggi khatam", media: [], verifiedOwner: true, sender: sender() });
    expect(typed.speak).toBeUndefined();
  });

  it("refuses too-long voice notes without transcribing them", async () => {
    const r = await handleInbound(store, await shop(), { text: "", media: VOICE, verifiedOwner: true, sender: sender(), voiceSeconds: 600 });
    expect(r.text).toMatch(/2 min/);
    expect(ai.transcribed).toBe(0);
  });

  it("VOICE OFF / VOICE ON are owner-only settings", async () => {
    const stranger = await handleInbound(store, await shop(), { text: "VOICE OFF", media: [], verifiedOwner: false, sender: sender() });
    expect(stranger.text).toMatch(/Settings|jodein/);
    expect((await shop()).voice_replies).not.toBe(false);
    await handleInbound(store, await shop(), { text: "voice off", media: [], verifiedOwner: true, sender: sender() });
    expect((await shop()).voice_replies).toBe(false);
    await handleInbound(store, await shop(), { text: "VOICE ON", media: [], verifiedOwner: true, sender: sender() });
    expect((await shop()).voice_replies).toBe(true);
  });
});

describe("voice waits for the updated privacy notice", { timeout: 20_000 }, () => {
  async function realShop(version: string | null): Promise<Shop> {
    const s: Shop = { ...(await shop()), id: "shop-real", is_demo: false, privacy_notice_version: version, privacy_consent_at: null };
    await store.createShop(s, []);
    return s;
  }

  it("an owner on an older notice gets the notice and an I agree button, and nothing is transcribed", async () => {
    const s = await realShop("2026-12-09");
    expect(needsNoticeConsent(s, true)).toBe(true);
    ai.transcript = "Maggi khatam";
    const r = await handleInbound(store, s, { text: "", media: VOICE, verifiedOwner: true, sender: sender() });
    expect(r.buttons?.[0].id).toBe("AGREE");
    expect(ai.transcribed).toBe(0);

    await handleInbound(store, s, { text: "AGREE", media: [], verifiedOwner: true, sender: sender() });
    const agreed = (await store.getShop("shop-real"))!;
    expect(agreed.privacy_notice_version).toBe(NOTICE_VERSION);
    expect(agreed.privacy_consent_at).toBeTruthy();
    const after = await handleInbound(store, agreed, { text: "", media: VOICE, verifiedOwner: true, sender: sender() });
    expect(after.text).toContain("“Maggi khatam”");
  });

  it("demo shops and strangers aren't asked (strangers' messages aren't stored)", async () => {
    expect(needsNoticeConsent(await shop(), true)).toBe(false);
    expect(needsNoticeConsent({ is_demo: false, privacy_notice_version: "old" }, false)).toBe(false);
  });

  it("the voice transcript is logged as text, never the audio", async () => {
    ai.transcript = "Parle-G 20 bacha";
    await handleInbound(store, await shop(), { text: "", media: VOICE, verifiedOwner: true, sender: sender() });
    const [run] = await store.listAgentRuns("shop-sharma", 1);
    expect(run.input).toBe("🎤 Parle-G 20 bacha");
    expect(JSON.stringify(run)).not.toContain("AAAA");
  });
});

describe("speech helpers", () => {
  it("speakable drops markdown, links, commands and emoji, and caps long replies", () => {
    const s = speakable("*Maggi*: 12 left 👍\n- Tap below\nhttps://x.y/z\n`ACCEPT 7631`\nReply BOOK 7631 AUTO", "en");
    expect(s).toBe("Maggi: 12 left\nTap below\nReply");
    const long = speakable("Order this. ".repeat(100), "ta");
    expect(long.length).toBeLessThan(700);
    expect(long).toMatch(/மெசேஜில்/);
  });

  it("toMp3 encodes speech as MP3 frames the bots can send", () => {
    // One second of a 440 Hz tone at 24 kHz.
    const pcm = Buffer.alloc(48000);
    for (let i = 0; i < 24000; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 8000), i * 2);
    const mp3 = toMp3({ pcm, sampleRate: 24000 });
    expect(mp3.length).toBeGreaterThan(1000);
    expect(mp3.length).toBeLessThan(pcm.length / 4);
    // MPEG audio frame sync: 11 set bits.
    expect(mp3[0]).toBe(0xff);
    expect(mp3[1] & 0xe0).toBe(0xe0);
  });

  it("fromWav reads back what toWav wrote (Gemini TTS may answer in WAV)", () => {
    const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
    expect(fromWav(toWav({ pcm, sampleRate: 22050 }))).toEqual({ pcm, sampleRate: 22050 });
  });

  it("toWav writes a valid 16-bit mono header", () => {
    const wav = toWav({ pcm: Buffer.alloc(4800), sampleRate: 24000 });
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(4800);
  });
});

describe("spoken reply clips", () => {
  it("links are signed and expire; the delivery report may still delete an expired one", () => {
    const t0 = Date.now();
    const link = new URL(clipLink("https://app.test", "shop-sharma/1-abc.mp3", t0).url);
    const [p, e, s] = ["p", "e", "s"].map((k) => link.searchParams.get(k));
    expect(validClipLink(p, e, s, t0)).toBe(true);
    expect(validClipLink("shop-lakshmi/1-abc.mp3", e, s, t0)).toBe(false);
    expect(validClipLink(p, String(Number(e) + 1), s, t0)).toBe(false);
    expect(validClipLink(p, e, s, t0 + 11 * 60_000)).toBe(false);
    expect(validClipLink(p, e, s, t0 + 11 * 60_000, true)).toBe(true);
    expect(validClipLink("../secrets.mp3", e, s, t0)).toBe(false);
  });

  it("are purged by age and with the shop's account", async () => {
    const old = await store.putVoiceClip("shop-real", Buffer.from("mp3"));
    expect(await store.getVoiceClip(old)).not.toBeNull();
    expect(await store.purgeVoiceClips(new Date(Date.now() - 60_000).toISOString())).toBe(0);
    expect(await store.purgeVoiceClips(new Date(Date.now() + 60_000).toISOString())).toBe(1);
    expect(await store.getVoiceClip(old)).toBeNull();

    await store.createShop({ ...(await shop()), id: "shop-gone", is_demo: false }, []);
    const clip = await store.putVoiceClip("shop-gone", Buffer.from("mp3"));
    await store.deleteShopAccount("shop-gone");
    expect(await store.getVoiceClip(clip)).toBeNull();
  });
});

describe("live voice tools", { timeout: 20_000 }, () => {
  const call = (body: unknown) => voiceTool(new Request("http://x/api/voice/tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

  it("sessions are bound to one shop and expire", () => {
    const s = newLiveSession("shop-sharma", NOW.getTime());
    expect(checkLiveSession(s, "shop-sharma", NOW.getTime())).toBeTruthy();
    expect(checkLiveSession(s, "shop-lakshmi", NOW.getTime())).toBeNull();
    expect(checkLiveSession(s.replace("shop-sharma", "shop-lakshmi"), "shop-lakshmi", NOW.getTime())).toBeNull();
    expect(checkLiveSession(s, "shop-sharma", NOW.getTime() + 60 * 60_000)).toBeNull();
  });

  it("runs our tools for the session's shop, audits them, and refuses others", async () => {
    who.shopId = "shop-sharma";
    const session = newLiveSession("shop-sharma");
    const ok = await call({ session, name: "get_shop_overview", args: {} });
    expect(ok.status).toBe(200);
    expect((await ok.json()).result).toBeTruthy();
    const [run] = await store.listAgentRuns("shop-sharma", 1);
    expect(run.steps[0].tool).toBe("get_shop_overview");

    expect((await call({ session, name: "approve_order", args: {} })).status).toBe(400);
    expect((await call({ session: newLiveSession("shop-lakshmi"), name: "get_shop_overview" })).status).toBe(401);
    who.shopId = null;
    expect((await call({ session, name: "get_shop_overview" })).status).toBe(401);
  });
});

describe("translations", () => {
  it("every UI string has English, Hindi, Kannada, Tamil and Telugu", () => {
    const src = readFileSync("lib/i18n.ts", "utf8");
    const entries = src.match(/^\s+\w+: \{ en: .*\},$/gm) ?? [];
    expect(entries.length).toBeGreaterThan(400);
    const missing = entries.filter((l) => !/ hi: "/.test(l) || !/ kn: "/.test(l) || !/ ta: "/.test(l) || !/ te: "/.test(l)).map((l) => l.trim().split(":")[0]);
    expect(missing).toEqual([]);
  });
});
