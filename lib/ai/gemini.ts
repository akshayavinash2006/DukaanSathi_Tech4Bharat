import "server-only";
import { PublicError } from "../errors";
import { GoogleGenAI, ThinkingLevel, type GenerateContentParameters, type GenerateContentResponse, type Part, type ThinkingConfig } from "@google/genai";
import type { z } from "zod";

let vertexClient: GoogleGenAI | null = null;
const keyClients = new Map<string, GoogleGenAI>();

/**
 * Vertex AI (GOOGLE_CLOUD_PROJECT set) keeps prompts in a chosen Google Cloud region, India's
 * asia-south1 by default, under Google Cloud's data terms, which don't use them for training.
 * Otherwise the Gemini API key is used: use a paid-tier key in production, since the unpaid
 * tier's terms let Google use prompts (bill photos, khata, voice notes) to improve its products.
 */
function vertexConfig() {
  const project = process.env.GOOGLE_CLOUD_PROJECT?.trim();
  if (!project) return null;
  const json = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON?.trim();
  return { vertexai: true as const, project, location: process.env.GOOGLE_CLOUD_LOCATION?.trim() || "asia-south1", ...(json ? { googleAuthOptions: { credentials: JSON.parse(json) } } : {}) };
}

/** The Live API's short-lived browser tokens exist only on the Gemini API (key), not on Vertex AI. */
export function liveConfigured(): boolean {
  return !!process.env.GEMINI_API_KEY && process.env.GEMINI_LIVE !== "false";
}

/**
 * Gemini API keys, tried in order: GEMINI_API_KEY first, then the comma-separated
 * GEMINI_API_KEYS. When one key's quota runs out, calls move on to the next. Rate limits
 * are counted per Google Cloud project, so keys only add quota when each comes from a
 * different project.
 */
export function apiKeys(): string[] {
  const all = [process.env.GEMINI_API_KEY, ...(process.env.GEMINI_API_KEYS ?? "").split(",")].map((k) => k?.trim() ?? "");
  return [...new Set(all.filter(Boolean))];
}

export function geminiConfigured(): boolean {
  return apiKeys().length > 0 || !!process.env.GOOGLE_CLOUD_PROJECT;
}

/** The client for one API key (the first by default), or the Vertex AI client when that's configured. */
export function gemini(key?: string): GoogleGenAI {
  const vertex = vertexConfig();
  if (vertex) return (vertexClient ??= new GoogleGenAI(vertex));
  const k = key ?? apiKeys()[0];
  if (!k) throw new PublicError("AI isn't set up on this server (GEMINI_API_KEY is missing).");
  let c = keyClients.get(k);
  if (!c) keyClients.set(k, (c = new GoogleGenAI({ apiKey: k })));
  return c;
}

/** Override with GEMINI_MODEL (any model your key lists for generateContent on the v1 API). */
export const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";

/** Tried in order when the primary model is overloaded, rate-limited or unavailable. */
const FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash,gemini-3.5-flash-lite")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function transient(e: unknown): boolean {
  return /\b(429|500|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand|not found|NOT_FOUND|timeout|timed out|aborted|ETIMEDOUT|ECONNRESET|fetch failed/i.test(
    errText(e),
  );
}

/** This key's quota for this model is used up (the next key may still have some). */
function quotaExhausted(e: unknown): boolean {
  return /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(errText(e));
}

/** The key itself was refused (wrong, expired or blocked). */
function badKey(e: unknown): boolean {
  return /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED|\b403\b/i.test(errText(e));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * generateContent with resilience, over every model and API key:
 * - quota used up (429): that key rests for that model (a minute, or an hour for a daily
 *   limit) and the next key is tried on the same model, then the next model;
 * - key refused: with more than one key, that key rests for an hour and the next is tried;
 * - model overloaded or unavailable: that model rests for a minute on every key and the
 *   next model is tried.
 * Rest times are kept per server instance, so later steps of the same agent run go straight to
 * a model and key that are answering. Other errors (bad request) throw at once.
 */
export async function generate(
  params: Omit<GenerateContentParameters, "model">,
  /** Absolute time (ms) by which we must have an answer or give up. */
  deadline = Date.now() + 45_000,
  /** Models to try in order, for calls that need a different family (speech generation). */
  modelList?: string[],
): Promise<GenerateContentResponse> {
  const now = Date.now();
  const models = modelList?.length ? modelList : [MODEL, ...FALLBACKS.filter((m) => m !== MODEL)];
  // Vertex AI has no keys; with no key at all, gemini() throws the "not set up" error.
  const keys: (string | undefined)[] = vertexConfig() || !apiKeys().length ? [undefined] : apiKeys();
  const keyNo = (k: string | undefined) => keys.indexOf(k) + 1;
  const resting = (model: string, key: string | undefined) =>
    [`m:${model}`, `k:${key}`, `p:${model}|${key}`].some((c) => (cooldown.get(c) ?? 0) >= now);
  const pairs = models.flatMap((model) => keys.map((key) => ({ model, key })));
  // Skip what's resting; if everything is, try it all anyway.
  const fresh = pairs.filter((p) => !resting(p.model, p.key));
  const attempts = fresh.length ? fresh : pairs;
  const skipModels = new Set<string>();
  const skipKeys = new Set<string | undefined>();
  let last: unknown;
  for (const { model, key } of attempts) {
    if (skipModels.has(model) || skipKeys.has(key)) continue;
    // Gemini rejects request deadlines under 10s (400 INVALID_ARGUMENT), so don't start one.
    if (deadline - Date.now() < MIN_CALL_MS) break;
    const call = (config: GenerateContentParameters["config"]) =>
      gemini(key).models.generateContent({
        ...params,
        model,
        // A busy model can accept a request and then stall; cap each attempt.
        config: { ...config, httpOptions: { ...config?.httpOptions, timeout: Math.min(CALL_TIMEOUT_MS, deadline - Date.now()) } },
      });
    try {
      let res: GenerateContentResponse;
      try {
        res = await call(params.config);
      } catch (e) {
        // A model that doesn't support the requested thinking setting rejects it: ask again without it.
        if (!params.config?.thinkingConfig || transient(e) || !/thinking/i.test(errText(e)) || deadline - Date.now() < MIN_CALL_MS) throw e;
        const { thinkingConfig: _drop, ...rest } = params.config;
        res = await call(rest);
      }
      cooldown.delete(`m:${model}`);
      return res;
    } catch (e) {
      last = e;
      // Never log the key itself, only its position.
      const where = `${model}${keys.length > 1 ? ` (key ${keyNo(key)})` : ""}`;
      if (badKey(e) && keys.length > 1) {
        cooldown.set(`k:${key}`, Date.now() + BAD_KEY_MS);
        skipKeys.add(key);
        console.warn(`Gemini key ${keyNo(key)} was refused; trying the next key`);
        continue;
      }
      if (!transient(e)) throw e;
      if (quotaExhausted(e)) {
        cooldown.set(`p:${model}|${key}`, Date.now() + (/per ?day/i.test(errText(e)) ? DAILY_COOLDOWN_MS : COOLDOWN_MS));
        console.warn(`Gemini ${where} is out of quota; trying the next ${keys.length > 1 ? "key or model" : "model"}`);
        continue;
      }
      cooldown.set(`m:${model}`, Date.now() + COOLDOWN_MS);
      skipModels.add(model);
      console.warn(`Gemini ${where} failed (${errText(e).slice(0, 80)}); trying next`);
      await sleep(300);
    }
  }
  // Provider detail goes to the server log only; owners get a plain message.
  console.error("Gemini: all models failed", errText(last).slice(0, 300));
  throw new PublicError("The AI service is busy right now. Please try again in a minute.");
}

const COOLDOWN_MS = 60_000;
/** A daily free-tier limit resets at midnight Pacific; check back hourly rather than track the clock. */
const DAILY_COOLDOWN_MS = 60 * 60_000;
const BAD_KEY_MS = 60 * 60_000;
const MIN_CALL_MS = 10_000;
const CALL_TIMEOUT_MS = Math.max(MIN_CALL_MS, Number(process.env.GEMINI_TIMEOUT_MS) || 20_000);
/** Rest-until times: "m:<model>" for every key, "k:<key>" for every model, "p:<model>|<key>" for one pair. */
const cooldown = new Map<string, number>();

/**
 * How much the chat agent lets the model think before answering. Each agent step is a separate
 * model call, so unlimited thinking adds seconds per step. GEMINI_THINKING_LEVEL overrides
 * (minimal, low, medium, high), and "off" leaves it to the model's default.
 */
export function agentThinking(): ThinkingConfig | undefined {
  const v = (process.env.GEMINI_THINKING_LEVEL || "low").trim().toUpperCase();
  if (v === "OFF") return undefined;
  const level = (Object.values(ThinkingLevel) as string[]).includes(v) ? (v as ThinkingLevel) : ThinkingLevel.LOW;
  return { thinkingLevel: level };
}

export function mediaPart(base64: string, mimeType: string): Part {
  return { inlineData: { data: base64, mimeType } };
}

/**
 * One structured call: JSON Schema in, validated object out. Optional fields
 * are left out of `required` instead of being nullable, which every Gemini
 * model handles reliably.
 */
export async function generateJson<T>(opts: { system: string; parts: Part[]; jsonSchema: object; schema: z.ZodType<T>; temperature?: number; deadline?: number }): Promise<T> {
  const res = await generate({
    contents: [{ role: "user", parts: opts.parts }],
    config: {
      systemInstruction: opts.system,
      responseMimeType: "application/json",
      responseJsonSchema: opts.jsonSchema,
      temperature: opts.temperature ?? 0.1,
    },
  }, opts.deadline);
  const text = res.text ?? "";
  // A garbled reply is the model's fault, not the caller's: don't let it surface as a 400 "Invalid request".
  const unreadable = (detail: unknown) => {
    console.error("Gemini returned unusable JSON", detail instanceof Error ? detail.message.slice(0, 300) : detail);
    return new PublicError("The AI couldn't read that clearly. Please try again.", 502);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    try {
      raw = m ? JSON.parse(m[0]) : undefined;
    } catch (e) {
      throw unreadable(e);
    }
    if (raw === undefined) throw unreadable(text.slice(0, 200));
  }
  const parsed = opts.schema.safeParse(raw);
  if (!parsed.success) throw unreadable(parsed.error);
  return parsed.data;
}
