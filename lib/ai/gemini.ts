import "server-only";
import { PublicError } from "../errors";
import { GoogleGenAI, ThinkingLevel, type GenerateContentParameters, type GenerateContentResponse, type Part, type ThinkingConfig } from "@google/genai";
import type { z } from "zod";

let client: GoogleGenAI | null = null;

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

export function geminiConfigured(): boolean {
  return !!process.env.GEMINI_API_KEY || !!process.env.GOOGLE_CLOUD_PROJECT;
}

export function gemini(): GoogleGenAI {
  const vertex = vertexConfig();
  if (!vertex && !process.env.GEMINI_API_KEY) throw new PublicError("AI isn't set up on this server (GEMINI_API_KEY is missing).");
  client ??= new GoogleGenAI(vertex ?? { apiKey: process.env.GEMINI_API_KEY });
  return client;
}

/** Override with GEMINI_MODEL (any model your key lists for generateContent on the v1 API). */
export const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";

/** Tried in order when the primary model is overloaded, rate-limited or unavailable. */
const FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash,gemini-3.5-flash-lite")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

function transient(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\b(429|500|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand|not found|NOT_FOUND|timeout|timed out|aborted|ETIMEDOUT|ECONNRESET|fetch failed/i.test(
    msg,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * generateContent with resilience: on overload/rate-limit, fall through the
 * model list and put the busy model on a one-minute cooldown, so later steps of
 * the same agent run go straight to a model that's answering. Errors that
 * aren't transient (bad request, auth) throw at once.
 */
export async function generate(
  params: Omit<GenerateContentParameters, "model">,
  /** Absolute time (ms) by which we must have an answer or give up. */
  deadline = Date.now() + 45_000,
  /** Models to try in order, for calls that need a different family (speech generation). */
  modelList?: string[],
): Promise<GenerateContentResponse> {
  const now = Date.now();
  const all = modelList?.length ? modelList : [MODEL, ...FALLBACKS.filter((m) => m !== MODEL)];
  // Skip models that were overloaded in the last minute; if all are, try them anyway.
  const fresh = all.filter((m) => (cooldown.get(m) ?? 0) < now);
  const models = fresh.length ? fresh : all;
  let last: unknown;
  for (let i = 0; i < models.length; i++) {
    const remaining = deadline - Date.now();
    // Gemini rejects request deadlines under 10s (400 INVALID_ARGUMENT), so don't start one.
    if (remaining < MIN_CALL_MS) break;
    const call = (config: GenerateContentParameters["config"]) =>
      gemini().models.generateContent({
        ...params,
        model: models[i],
        // A busy model can accept a request and then stall; cap each attempt.
        config: { ...config, httpOptions: { ...config?.httpOptions, timeout: Math.min(CALL_TIMEOUT_MS, deadline - Date.now()) } },
      });
    try {
      let res: GenerateContentResponse;
      try {
        res = await call(params.config);
      } catch (e) {
        // A model that doesn't support the requested thinking setting rejects it: ask again without it.
        if (!params.config?.thinkingConfig || transient(e) || !/thinking/i.test(e instanceof Error ? e.message : String(e)) || deadline - Date.now() < MIN_CALL_MS) throw e;
        const { thinkingConfig: _drop, ...rest } = params.config;
        res = await call(rest);
      }
      cooldown.delete(models[i]);
      return res;
    } catch (e) {
      last = e;
      if (!transient(e)) throw e;
      cooldown.set(models[i], Date.now() + COOLDOWN_MS);
      console.warn(`Gemini ${models[i]} failed (${e instanceof Error ? e.message.slice(0, 80) : e}); trying next`);
      if (i < models.length - 1) await sleep(300);
    }
  }
  // Provider detail goes to the server log only; owners get a plain message.
  console.error("Gemini: all models failed", last instanceof Error ? last.message.slice(0, 300) : last);
  throw new PublicError("The AI service is busy right now. Please try again in a minute.");
}

const COOLDOWN_MS = 60_000;
const MIN_CALL_MS = 10_000;
const CALL_TIMEOUT_MS = Math.max(MIN_CALL_MS, Number(process.env.GEMINI_TIMEOUT_MS) || 20_000);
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
