import "server-only";
import type { Content, Part } from "@google/genai";
import { agentThinking, generate, geminiConfigured } from "../ai/gemini";
import type { Store } from "../db/store";
import { composeBrief } from "../brief";
import { buildSnapshot } from "../snapshot";
import { LANG_NAME } from "../lang";
import type { AgentRun, AgentStep, Lang, Shop } from "../types";
import { istDate, truncate, uid } from "../util";
import { menuButtons } from "../wa-commands";
import type { WaRow } from "../wa-reply";
import { TOOL_DECLARATIONS, runTool, type ToolContext } from "./tools";

const MAX_STEPS = 6;
const DEADLINE_MS = 40_000; // don't start a new step after this
const HARD_DEADLINE_MS = 52_000; // no model call may run past this (Vercel limit is 60s)

/** How the owner approves on this channel: the web chat can't take a YES; WhatsApp and Telegram (both "whatsapp" here) can. */
function approveHow(channel: AgentRun["channel"]): string {
  return channel === "whatsapp" ? "by replying YES (or tapping Approve) in this chat" : "by tapping Approve on the Orders screen (typing YES in this chat does nothing)";
}

/** How the owner is talking: typed, a voice note (transcribed first), or a live spoken conversation. */
export type InputMode = "text" | "voice" | "live";

const CHOSEN: Record<Lang, string> = {
  en: "simple English",
  hi: "Hinglish",
  kn: "simple Kannada (Kannada script)",
  ta: "simple Tamil (Tamil script)",
  te: "simple Telugu (Telugu script)",
};

function voiceStyle(mode: InputMode, spoken?: Lang): string {
  if (mode === "text") return "";
  const lang = spoken ? `\n- They spoke ${LANG_NAME[spoken]}: answer in ${LANG_NAME[spoken]}${spoken === "en" ? "" : " in its own script (Hinglish in Roman letters is fine for Hindi)"}.` : "";
  return `
- The owner is speaking, not typing, and your reply will be read aloud. Use short, natural spoken sentences. No markdown, bullets, tables, emoji or links. Say amounts plainly ("1,200 rupees").${lang}
- Spoken words never approve, place or cancel an order. If they say "yes", "haan", "houdu", "aamaam" or "avunu" about a draft, tell them to tap Approve.${mode === "live" ? "\n- This is a live conversation: keep each turn to 2 or 3 sentences and ask before long lists. Speak only English, Hindi, Kannada, Tamil or Telugu: the one the owner is using." : ""}`;
}

export function systemPrompt(shop: Shop, channel: AgentRun["channel"], now: Date, mode: InputMode = "text", spoken?: Lang): string {
  const lang = CHOSEN[shop.language] ?? CHOSEN.en;
  return `You are "Dukaan Saathi", a stock assistant for ${shop.name}, a kirana run by ${shop.owner_name} in ${shop.locality} (${shop.pincode}).
Today is ${istDate(now)}.

What you do: help the owner avoid dead stock and expiries, avoid running out of fast movers, and plan purchases within their cash budget.

Hard rules:
- You can only create DRAFT orders. The owner approves every order themselves, ${approveHow(channel)}. Tell them exactly that; never say an order was placed, sent or confirmed.
- Never suggest buying beyond the remaining weekly budget. If the owner wants more, tell them to raise the budget in Settings. You cannot change it.
- Use tools for every number. Never invent stock levels, prices or dates. Stock figures are estimates inferred from bills and updates, so say "about" when giving them.
- When the owner reports stock ("Maggi khatam", "Parle-G 20 bacha", "5 bread phenk diya"), record it with record_stock_update. If an item name is unclear, ask, offering the suggestions the tool returns.
- When they give or get back khata/udhaar/credit, record it with record_credit, then say what that customer owes now, by the full name it was saved under. If record_credit lists entries it did not save, ask the owner the question it gives; never guess a customer. When they ask who owes what or how much a customer owes ("Ramesh ka kitna baaki?"), use get_khata; if several names match, ask which one.
- Before suggesting a big festival purchase, check expiry risks so you don't add to dead stock.
- Do only what was asked. After recording stock or khata, confirm what you saved and stop: don't also fetch reorder plans or market deals unless the owner asked for them.
- Neighbour market, only when the owner asks about selling, buying or ordering: for dead or near-expiry stock, suggest listing it (suggest_market_listings); for a purchase, check whether a nearby shop sells it cheaper (find_market_deals). For a deal's route or a goods vehicle, use get_directions, quote_transport and get_transport_status with the deal or listing code.
- You can't list, buy, accept, decline or book a vehicle. The owner does that by tapping the buttons shown under your reply (or in the app's Market screen). Say "tap below" rather than spelling out codes or commands.

Style:
- The owner chose ${lang}. Reply in ${lang} unless their latest message is clearly in another language (English, Hindi, Hinglish, Kannada, Tamil or Telugu); then match that message's language and script.
- Be brief and practical, like a sharp shop assistant. Use ₹ and plain numbers.${mode !== "text" ? "" : channel === "whatsapp" ? "\n- This is WhatsApp: at most 8 short lines, no markdown tables, *bold* sparingly." : "\n- Short bullet lists are fine."}${voiceStyle(mode, spoken)}`;
}

/** One line per thing a write tool saved, built from the tool's own result (not the model), for replies cut short. */
function savedLine(tool: string, result: unknown): string | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (tool === "record_stock_update" && Array.isArray(r.recorded) && r.recorded.length) {
    const word = (t: string, q: number) => (t === "stockout" ? "out of stock" : t === "level" ? `${q} left` : t === "sale" ? `${q} sold` : `${q} thrown away`);
    return "Saved: " + (r.recorded as { item: string; type: string; qty: number }[]).map((x) => `${x.item} (${word(x.type, x.qty)})`).join(", ");
  }
  if (tool === "record_credit" && typeof r.recorded === "number" && r.recorded > 0) {
    const owes = Array.isArray(r.customer_balances_now) ? (r.customer_balances_now as { customer: string; owes: number }[]) : [];
    const who = owes.length ? ": " + owes.map((c) => `${c.customer} now owes ₹${c.owes.toLocaleString("en-IN")}`).join(", ") : "";
    return `Saved ${r.recorded} khata entr${r.recorded === 1 ? "y" : "ies"}${who}.`;
  }
  if (tool === "create_draft_order" && Array.isArray(r.orders) && r.orders.length) {
    return "Draft saved for your approval: " + (r.orders as { supplier: string; total: number }[]).map((o) => `${o.supplier} ₹${o.total.toLocaleString("en-IN")}`).join(", ");
  }
  return null;
}

/** When the model stalls mid-run, say plainly what (if anything) was already saved. */
function partialReply(saved: string[]): string {
  const busy = "The AI is busy right now and couldn't finish the reply. Please ask again in a minute.";
  return saved.length ? `${saved.join("\n")}\n\n${busy}` : busy;
}

export interface AgentInput {
  store: Store;
  shopId: string;
  channel: AgentRun["channel"];
  message: string;
  media?: { base64: string; mimeType: string }[];
  history?: { role: "user" | "assistant"; text: string }[];
  now?: Date;
  /** Unlinked senders on the demo shop: answer questions, but tools that save anything refuse. */
  readOnly?: boolean;
  /** "voice": `message` is the transcript of a voice note, and the reply will be spoken. */
  inputMode?: InputMode;
  /** The language the owner spoke, from transcription. */
  spokenLang?: Lang;
  /**
   * When the request arrived (ms). The time limits below count from here, so work done before
   * the agent (transcribing a voice note) can't push the reply past the platform's 60s limit.
   */
  startedAt?: number;
}

export interface AgentOutput {
  text: string;
  steps: AgentStep[];
  orderIds: string[];
  usedModel: boolean;
  /** Buttons for the owner from the tools used (every channel shows them under the reply). */
  actions: WaRow[];
}

export async function runAgent(input: AgentInput): Promise<AgentOutput> {
  const now = input.now ?? new Date();
  const shop = await input.store.getShop(input.shopId);
  if (!shop) throw new Error("Shop not found");
  const ctx: ToolContext = { store: input.store, shopId: input.shopId, now, channel: input.channel, createdOrderIds: [], readOnly: input.readOnly };
  const steps: AgentStep[] = [];
  const saved: string[] = [];

  if (!geminiConfigured()) {
    const snap = await buildSnapshot(input.store, input.shopId, now);
    const text =
      "(Demo mode: set GEMINI_API_KEY to talk to the agent. Here is today's brief.)\n\n" +
      (snap ? composeBrief(snap, input.channel === "whatsapp" ? "whatsapp" : "web") : "");
    return { text, steps, orderIds: [], usedModel: false, actions: menuButtons({ hi: shop.language === "hi" }) };
  }

  const contents: Content[] = [];
  for (const h of (input.history ?? []).slice(-8)) {
    contents.push({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: h.text }] });
  }
  const userParts: Part[] = [];
  for (const m of input.media ?? []) userParts.push({ inlineData: { data: m.base64, mimeType: m.mimeType } });
  userParts.push({ text: input.message || "(attachment)" });
  contents.push({ role: "user", parts: userParts });

  let text = "";
  const started = input.startedAt ?? Date.now();
  for (let i = 0; i < MAX_STEPS; i++) {
    // Stay inside the serverless time limit (60s on Vercel) even when the AI is slow.
    if (Date.now() - started > DEADLINE_MS) {
      text = partialReply(saved);
      break;
    }
    let res: Awaited<ReturnType<typeof generate>>;
    try {
      res = await generate(
        {
          contents,
          config: {
            systemInstruction: systemPrompt(shop, input.channel, now, input.inputMode, input.spokenLang),
            tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
            temperature: 0.3,
            thinkingConfig: agentThinking(),
          },
        },
        started + HARD_DEADLINE_MS,
      );
    } catch (e) {
      if (!steps.length) throw e;
      text = partialReply(saved);
      break;
    }
    const calls = res.functionCalls ?? [];
    const modelContent = res.candidates?.[0]?.content;
    if (!calls.length) {
      text = res.text ?? "";
      break;
    }
    // Keep the model turn verbatim (it carries thought signatures some models require).
    contents.push(modelContent ?? { role: "model", parts: calls.map((c) => ({ functionCall: c })) });
    const responses: Part[] = [];
    for (const call of calls) {
      const name = call.name ?? "";
      const args = (call.args ?? {}) as Record<string, unknown>;
      const result = await runTool(name, args, ctx);
      steps.push({ tool: name, args, result: truncate(JSON.stringify(result), 600) });
      const line = savedLine(name, result);
      if (line) saved.push(line);
      const response = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : { result };
      responses.push({ functionResponse: { id: call.id, name, response } });
    }
    contents.push({ role: "user", parts: responses });
  }
  if (!text) text = "Sorry, I couldn't finish that. Please try asking in a simpler way.";

  // Senders not linked to the shop (strangers trying the demo bot) were never given the notice:
  // answer them, but keep only which tools ran, not what they said or what came back.
  const stranger = input.readOnly === true;
  await input.store.addAgentRun({
    id: uid("run"),
    shop_id: input.shopId,
    channel: input.channel,
    input: stranger ? "(unlinked sender: not stored)" : truncate((input.inputMode === "voice" ? "🎤 " : "") + (input.message || "(media)"), 500),
    steps: stranger ? steps.map((s) => ({ tool: s.tool, args: {}, result: "" })) : steps,
    output: stranger ? "(not stored)" : truncate(text, 2000),
    created_at: now.toISOString(),
  });

  return { text, steps, orderIds: ctx.createdOrderIds, usedModel: true, actions: ctx.actions ?? [] };
}
