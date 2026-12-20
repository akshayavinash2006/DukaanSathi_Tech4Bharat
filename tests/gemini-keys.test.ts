import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("server-only", () => ({}));

// Each fake client answers according to `behaviour(key, model)`; calls are recorded.
const calls: { key: string; model: string }[] = [];
let behaviour: (key: string, model: string) => Error | null = () => null;

vi.mock("@google/genai", async (orig) => {
  const real = await orig<typeof import("@google/genai")>();
  class GoogleGenAI {
    models: { generateContent: (p: { model: string }) => Promise<unknown> };
    constructor(opts: { apiKey: string }) {
      this.models = {
        generateContent: async ({ model }) => {
          calls.push({ key: opts.apiKey, model });
          const err = behaviour(opts.apiKey, model);
          if (err) throw err;
          return { text: `${opts.apiKey}:${model}` };
        },
      };
    }
  }
  return { ...real, GoogleGenAI };
});

const quota = () => new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}');
const quotaDaily = () => new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}}');
const overloaded = () => new Error('{"error":{"code":503,"status":"UNAVAILABLE","message":"The model is overloaded"}}');
const invalid = () => new Error('{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"API key not valid. API_KEY_INVALID"}}');

async function load() {
  vi.resetModules(); // fresh cooldowns and clients per test
  return import("@/lib/ai/gemini");
}
const ask = (g: Awaited<ReturnType<typeof load>>) => g.generate({ contents: "hi" }, Date.now() + 45_000, ["m1", "m2"]);

describe("Gemini API key rotation", () => {
  beforeEach(() => {
    calls.length = 0;
    behaviour = () => null;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
    vi.stubEnv("GEMINI_API_KEY", "a");
    vi.stubEnv("GEMINI_API_KEYS", "b, c,a");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("lists GEMINI_API_KEY first, then GEMINI_API_KEYS, without duplicates", async () => {
    expect((await load()).apiKeys()).toEqual(["a", "b", "c"]);
  });

  it("moves to the next key on the same model when one runs out of quota, and skips it next time", async () => {
    const g = await load();
    behaviour = (key) => (key === "a" ? quota() : null);
    expect((await ask(g)).text).toBe("b:m1");
    calls.length = 0;
    expect((await ask(g)).text).toBe("b:m1");
    expect(calls).toEqual([{ key: "b", model: "m1" }]);
  });

  it("rests a key that hit a daily limit for longer than a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const g = await load();
      behaviour = (key) => (key === "a" ? quotaDaily() : null);
      await ask(g);
      vi.setSystemTime(Date.now() + 5 * 60_000);
      calls.length = 0;
      await ask(g);
      expect(calls[0].key).toBe("b");
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the next model only when every key is out of quota", async () => {
    const g = await load();
    behaviour = (_key, model) => (model === "m1" ? quota() : null);
    expect((await ask(g)).text).toBe("a:m2");
    expect(calls.map((c) => `${c.key}:${c.model}`)).toEqual(["a:m1", "b:m1", "c:m1", "a:m2"]);
  });

  it("moves to the next model, not the next key, when a model is overloaded", async () => {
    const g = await load();
    behaviour = (_key, model) => (model === "m1" ? overloaded() : null);
    expect((await ask(g)).text).toBe("a:m2");
    expect(calls).toHaveLength(2);
  });

  it("skips a refused key when there are others", async () => {
    const g = await load();
    behaviour = (key) => (key === "a" ? invalid() : null);
    expect((await ask(g)).text).toBe("b:m1");
  });

  it("still throws a refused key at once when it's the only one", async () => {
    vi.stubEnv("GEMINI_API_KEYS", "");
    const g = await load();
    behaviour = () => invalid();
    await expect(ask(g)).rejects.toThrow(/API key not valid/);
  });

  it("tells the owner the AI is busy when every key and model is out", async () => {
    const g = await load();
    behaviour = () => quota();
    await expect(ask(g)).rejects.toThrow(/busy right now/);
    expect(calls).toHaveLength(6);
  });
});
