import "server-only";
import { runAgent } from "./agent/orchestrator";
import { geminiConfigured } from "./ai/gemini";
import { readDocument, reviewLines } from "./ai/read-document";
import type { Store } from "./db/store";
import { PublicError } from "./errors";
import { GuardrailError } from "./guardrails";
import { commitBill, recordCredit, recordStockEvents } from "./ingest";
import { normalizeName, similarity } from "./sku-match";
import { notifyDeal, notifyTransport } from "./market-notify";
import { decideOrder } from "./orders";
import { buildSnapshot } from "./snapshot";
import { transcribe } from "./ai/speech";
import { pick } from "./lang";
import { NOTICE_VERSION, needsNoticeConsent } from "./privacy";
import type { Shop } from "./types";
import { inr, istDate, round, truncate } from "./util";
import { rateLimited } from "./rate-limit";
import { parseCommand, runCommand, type CommandContext } from "./wa-commands";
import { notifyPledge } from "./joint-notify";
import type { WaReply, WaRow } from "./wa-reply";

// Approvals spend money, so only a reply that is *just* the keyword counts (or a tapped YES/NO
// button, which sends exactly that). "Haan Maggi khatam" or "ok thanks" is a normal message for
// the agent, never an approval of every draft.
const END = String.raw`\s*[.!🙏👍✅❌]*\s*$`;
// Typed only: a voice note never reaches these (it could be misheard), see step 3.
const YES = new RegExp(String.raw`^\s*(yes|y|haan|haa|ha|han|ok|okay|approve|approved|houdu|aamaam|avunu|sari|हाँ|हां|ಹೌದು|ಸರಿ|ஆம்|சரி|అవును|సరే)` + END, "iu");
const NO = new RegExp(String.raw`^\s*(no|n|nahi|nahin|nako|cancel|reject|beda|vendam|vaddu|ledu|नहीं|ಬೇಡ|ಇಲ್ಲ|வேண்டாம்|இல்லை|వద్దు|లేదు)` + END, "iu");

/** Longest voice note we transcribe. Longer ones are likely background audio, and cost more. */
export const MAX_VOICE_SECONDS = 120;

export interface Inbound {
  text: string;
  media: { base64: string; mimeType: string }[];
  /** True only when the sender's number is this shop's registered owner number. */
  verifiedOwner: boolean;
  /** Who sent it ("wa:+91…" or "tg:<chat id>"), for per-sender limits on AI use. */
  sender?: string;
  /** Length of an attached voice note, when the channel says (Telegram does). */
  voiceSeconds?: number;
  /** When the webhook received it (ms): AI time limits count from here. */
  receivedAt?: number;
}

/** Most of the 60s request a voice note may spend on transcription, leaving the rest for the answer. */
const TRANSCRIBE_BUDGET_MS = 25_000;

/** Spoken replies cost a TTS call each: cap them per sender. */
function ttsLimited(msg: Inbound): boolean {
  return rateLimited(`bot-tts:${msg.sender ?? "unknown"}`, 30, 60 * 60_000);
}


const noticeUrl = () => `${(process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "")}/privacy`;

/** Voice and notice commands: deterministic, owner only. */
async function settingCommand(store: Store, shop: Shop, msg: Inbound): Promise<WaReply | null> {
  const m = msg.text.trim().match(/^(agree|voice\s+on|voice\s+off)$/i);
  if (!m || msg.media.length) return null;
  const L = shop.language;
  if (!msg.verifiedOwner) {
    return { text: pick(L, { en: "Link this chat in Settings first.", hi: "Pehle Settings mein yeh chat jodein." }) };
  }
  const word = m[1].toLowerCase().replace(/\s+/g, " ");
  if (word === "agree") {
    if (!shop.is_demo) await store.updateShop(shop.id, { privacy_notice_version: NOTICE_VERSION, privacy_consent_at: new Date().toISOString() });
    return { text: pick(L, { en: "✅ Thanks. You can send voice notes now.", hi: "✅ Dhanyavaad. Ab aap voice note bhej sakte hain.", kn: "✅ ಧನ್ಯವಾದ. ಈಗ ವಾಯ್ಸ್ ನೋಟ್ ಕಳುಹಿಸಬಹುದು.", ta: "✅ நன்றி. இப்போது வாய்ஸ் நோட் அனுப்பலாம்.", te: "✅ ధన్యవాదాలు. ఇప్పుడు వాయిస్ నోట్ పంపవచ్చు." }) };
  }
  const on = word === "voice on";
  await store.updateShop(shop.id, { voice_replies: on });
  return on
    ? { text: pick(L, { en: "🔊 Voice replies on. When you speak, I'll answer by voice too.", hi: "🔊 Awaaz mein jawab chalu. Aap bolenge to main bhi bolkar jawab dunga.", kn: "🔊 ಧ್ವನಿ ಉತ್ತರ ಆನ್. ನೀವು ಮಾತಾಡಿದರೆ ನಾನೂ ಮಾತಿನಲ್ಲಿ ಉತ್ತರಿಸುತ್ತೇನೆ.", ta: "🔊 குரல் பதில் ஆன். நீங்கள் பேசினால் நானும் பேசி பதில் சொல்வேன்.", te: "🔊 వాయిస్ జవాబులు ఆన్. మీరు మాట్లాడితే నేనూ మాటలతో జవాబిస్తాను." }), buttons: [{ id: "VOICE OFF", title: "Voice off" }] }
    : { text: pick(L, { en: "🔇 Voice replies off. I'll answer in text only.", hi: "🔇 Awaaz mein jawab band. Sirf likh kar jawab dunga.", kn: "🔇 ಧ್ವನಿ ಉತ್ತರ ಆಫ್. ಬರಹದಲ್ಲಿ ಮಾತ್ರ ಉತ್ತರಿಸುತ್ತೇನೆ.", ta: "🔇 குரல் பதில் ஆஃப். எழுத்தில் மட்டும் பதில் தருவேன்.", te: "🔇 వాయిస్ జవాబులు ఆఫ్. రాతలో మాత్రమే జవాబిస్తాను." }), buttons: [{ id: "VOICE ON", title: "Voice on" }] };
}

/** AI (agent and photo reading) is the costly part: cap it per sender, tighter for strangers on the demo. */
function aiLimited(msg: Inbound): boolean {
  const who = msg.sender ?? "unknown";
  if (msg.verifiedOwner) return rateLimited(`bot-ai:${who}`, 20, 60_000);
  return rateLimited(`bot-ai:${who}`, 6, 60_000) || rateLimited(`bot-ai-day:${who}`, 60, 24 * 60 * 60_000);
}

/** How a command tells the other shop (their Telegram or WhatsApp). Also used by the app's chat buttons. */
export function commandNotify(store: Store): Required<NonNullable<CommandContext["notify"]>> {
  return {
    deal: (d, e) => notifyDeal(store, d, e),
    transport: (d, b, e) => notifyTransport(store, d, b, e),
    pledge: (p, from, sku, qty) => notifyPledge(store, p, from, sku, qty),
  };
}

/** Handles one WhatsApp or Telegram message (typed, or a button/list tap) and returns the reply. */
export async function handleInbound(store: Store, shop: Shop, msg: Inbound): Promise<WaReply> {
  const hi = shop.language === "hi";

  const setting = await settingCommand(store, shop, msg);
  if (setting) return setting;

  // 0) Market, directions and vehicle commands. Every button we send carries one
  // of these, so taps land here. Deterministic, like approvals. This runs before
  // YES/NO because "CANCEL 7631" must not reject drafts (a bare "cancel" still does).
  const cmd = msg.media.length ? null : parseCommand(msg.text);
  if (cmd) {
    return runCommand(store, shop, cmd, {
      verifiedOwner: msg.verifiedOwner,
      notify: commandNotify(store),
    });
  }

  // 1) Approve / reject drafts. Deterministic: the LLM is never involved in approvals.
  if (!msg.media.length && (YES.test(msg.text) || NO.test(msg.text))) {
    const snap = await buildSnapshot(store, shop.id);
    if (snap?.pending.length) {
      if (!msg.verifiedOwner) {
        return {
          text: hi
            ? "Order approve karne ke liye Settings mein apna WhatsApp ya Telegram jodein."
            : "To approve orders here, link this WhatsApp number or Telegram chat in Settings.",
        };
      }
      const decision = YES.test(msg.text) ? "approve" : "reject";
      const done: string[] = [];
      const failed: string[] = [];
      for (const o of snap.pending) {
        try {
          await decideOrder(store, shop.id, o.id, decision, "owner");
          done.push(`${o.distributor_name.split(" (")[0]} ${inr(o.total)}`);
        } catch (e) {
          failed.push(`${o.distributor_name.split(" (")[0]}: ${e instanceof GuardrailError ? e.message : "error"}`);
        }
      }
      const head =
        decision === "approve"
          ? hi ? "✅ Approve ho gaya. Salesman ko yeh order dein:" : "✅ Approved. Give these to the salesman:"
          : hi ? "❌ Draft cancel kar diya." : "❌ Drafts dropped.";
      return { text: [head, ...done.map((d) => `• ${d}`), ...(failed.length ? ["", ...failed] : [])].join("\n") };
    }
  }

  if (aiLimited(msg)) {
    return { text: hi ? "Bahut saare message aa gaye. Ek minute baad phir likhein." : "That's a lot of messages. Please wait a minute and try again." };
  }

  // 2) Photos: bill, khata page or shelf.
  const images = msg.media.filter((m) => m.mimeType.startsWith("image/"));
  if (images.length && geminiConfigured()) {
    // Strangers talking to the demo shop can look, not change its records.
    if (!msg.verifiedOwner) {
      return {
        text: hi
          ? "Photo se bill/khata save karne ke liye Settings mein apna WhatsApp ya Telegram jodein."
          : "To save bills or khata from photos, link this WhatsApp number or Telegram chat in Settings.",
      };
    }
    const replies: string[] = [];
    for (const img of images.slice(0, 3)) replies.push(await ingestPhoto(store, shop, img, msg.text));
    return { text: replies.join("\n\n") };
  }

  // 3) Voice notes: transcribe first, then the agent answers the words. The transcript never goes
  // through the command parser or the YES/NO approval above: a misheard "haan" or code must not act.
  const audio = msg.media.find((m) => m.mimeType.startsWith("audio/"));
  if (audio && geminiConfigured()) return voiceNote(store, shop, msg, audio);

  // 4) Everything else (typed text) goes to the agent.
  const out = await runAgent({ store, shopId: shop.id, channel: "whatsapp", message: msg.text, readOnly: !msg.verifiedOwner, startedAt: msg.receivedAt });
  return withActions(out.text, out.actions ?? [], hi);
}

/** The AI never acts on the market itself; what it found comes back as buttons for the owner to tap. */
function withActions(text: string, actions: WaRow[], hi: boolean): WaReply {
  if (actions.length > 3) return { text, list: { button: hi ? "Chunein" : "Choose", rows: actions.slice(0, 10) } };
  return actions.length ? { text, buttons: actions } : { text };
}

async function voiceNote(store: Store, shop: Shop, msg: Inbound, audio: { base64: string; mimeType: string }): Promise<WaReply> {
  const L = shop.language;
  if (needsNoticeConsent(shop, msg.verifiedOwner)) {
    return {
      text: pick(L, {
        en: `We've updated our privacy notice for voice. What you say is turned into text to answer you, and the recording is not kept. Read it: ${noticeUrl()}\n\nTap I agree to use voice.`,
        hi: `Humne awaaz ke liye privacy notice badla hai. Aapki baat jawab dene ke liye likhe shabdon mein badli jaati hai, recording rakhi nahi jaati. Padhein: ${noticeUrl()}\n\nAwaaz ke liye "I agree" dabayein.`,
      }),
      buttons: [{ id: "AGREE", title: "I agree" }],
    };
  }
  if ((msg.voiceSeconds ?? 0) > MAX_VOICE_SECONDS) {
    return { text: pick(L, { en: "That voice note is too long. Please keep it under 2 minutes.", hi: "Voice note bahut lamba hai. 2 minute se chhota bhejein.", kn: "ವಾಯ್ಸ್ ನೋಟ್ ತುಂಬಾ ಉದ್ದವಾಗಿದೆ. 2 ನಿಮಿಷಕ್ಕಿಂತ ಕಡಿಮೆ ಕಳುಹಿಸಿ.", ta: "வாய்ஸ் நோட் மிக நீளம். 2 நிமிடத்துக்குள் அனுப்புங்கள்.", te: "వాయిస్ నోట్ చాలా పొడవుగా ఉంది. 2 నిమిషాల లోపు పంపండి." }) };
  }
  const t0 = msg.receivedAt ?? Date.now();
  let heard: Awaited<ReturnType<typeof transcribe>>;
  try {
    heard = await transcribe(audio, t0 + TRANSCRIBE_BUDGET_MS);
  } catch (e) {
    if (!(e instanceof PublicError)) throw e;
    return { text: pick(L, { en: "The AI is busy right now and couldn't listen to that. Please send it again in a minute, or type it.", hi: "AI abhi vyast hai, voice note sun nahi paya. Ek minute baad phir bhejein, ya likh kar bhejein.", kn: "AI ಈಗ ಬ್ಯುಸಿಯಾಗಿದೆ, ವಾಯ್ಸ್ ನೋಟ್ ಕೇಳಲಾಗಲಿಲ್ಲ. ಒಂದು ನಿಮಿಷದ ನಂತರ ಮತ್ತೆ ಕಳುಹಿಸಿ, ಅಥವಾ ಟೈಪ್ ಮಾಡಿ.", ta: "AI இப்போது பிஸியாக உள்ளது, வாய்ஸ் நோட்டைக் கேட்க முடியவில்லை. ஒரு நிமிடம் கழித்து மீண்டும் அனுப்புங்கள், அல்லது டைப் செய்யுங்கள்.", te: "AI ఇప్పుడు బిజీగా ఉంది, వాయిస్ నోట్ వినలేకపోయింది. ఒక నిమిషం తర్వాత మళ్ళీ పంపండి, లేదా టైప్ చేయండి." }) };
  }
  if (!heard.text) {
    return { text: pick(L, { en: "Sorry, I couldn't hear that clearly. Please try again, closer to the phone.", hi: "Maaf kijiye, saaf sunai nahi diya. Phone ke paas bolkar phir bhejein.", kn: "ಕ್ಷಮಿಸಿ, ಸರಿಯಾಗಿ ಕೇಳಿಸಲಿಲ್ಲ. ಫೋನ್ ಹತ್ತಿರ ಮಾತಾಡಿ ಮತ್ತೆ ಕಳುಹಿಸಿ.", ta: "மன்னிக்கவும், தெளிவாக கேட்கவில்லை. போனுக்கு அருகில் பேசி மீண்டும் அனுப்புங்கள்.", te: "క్షమించండి, సరిగ్గా వినిపించలేదు. ఫోన్ దగ్గరగా మాట్లాడి మళ్ళీ పంపండి." }) };
  }
  const message = msg.text.trim() ? `${msg.text.trim()}\n${heard.text}` : heard.text;
  const out = await runAgent({ store, shopId: shop.id, channel: "whatsapp", message, inputMode: "voice", spokenLang: heard.lang, readOnly: !msg.verifiedOwner, startedAt: t0 });
  const reply = withActions(`🎤 “${truncate(heard.text, 200)}”\n\n${out.text}`, out.actions ?? [], heard.lang === "hi");
  // Mirror the owner: they spoke, so speak back, unless they turned voice replies off.
  if (out.usedModel && shop.voice_replies !== false && !ttsLimited(msg)) reply.speak = { text: out.text, lang: heard.lang };
  return reply;
}

/** A bill saved in the last week with the same date, a matching supplier name and the same total. */
export async function recentSameBill(
  store: Store,
  shopId: string,
  distributor: string,
  billDate: string,
  lines: { qty: number; unit_cost: number | null; sku_id: string | null }[],
) {
  const total = Math.round(lines.reduce((s, l) => s + Math.round(l.qty) * (l.unit_cost ?? 0), 0));
  if (!total) return null;
  const since = Date.now() - 7 * 86_400_000;
  const name = normalizeName(distributor || "Unknown supplier");
  return (
    (await store.listBills(shopId)).find(
      (b) => Date.parse(b.created_at) >= since && b.bill_date === billDate && Math.abs(b.total - total) <= 1 && similarity(name, normalizeName(b.distributor_name)) >= 0.5,
    ) ?? null
  );
}

async function ingestPhoto(store: Store, shop: Shop, img: { base64: string; mimeType: string }, caption: string): Promise<string> {
  const snap = await buildSnapshot(store, shop.id);
  if (!snap) return "Shop not found";
  const hint = /khata|udhar|udhaar|credit/i.test(caption) ? "khata" : /shelf|rack/i.test(caption) ? "shelf" : undefined;
  const doc = await readDocument({ base64: img.base64, mimeType: img.mimeType, skus: [...snap.skuMap.values()], hint, today: istDate() });

  if (doc.doc_type === "distributor_bill" && doc.items.length) {
    const lines = reviewLines(doc, snap.matcher, snap.skuMap);
    const sure = lines.filter((l) => l.confident && l.sku_id);
    const unsure = lines.filter((l) => !(l.confident && l.sku_id));
    // A resent photo (e.g. after a delivery failure) must not add the stock twice.
    // Same per-unit cost rule as commitBill, so the totals compare like for like.
    const costed = sure.map((l) => ({ ...l, unit_cost: l.unit_cost && l.unit_cost > 0 ? round(l.unit_cost) : (snap.skuMap.get(l.sku_id!)?.cost ?? 0) }));
    const dup = await recentSameBill(store, shop.id, doc.distributor_name ?? "", doc.bill_date ?? istDate(), costed);
    if (dup) {
      return shop.language === "hi"
        ? `🧾 Yeh bill (${dup.distributor_name}, ${dup.bill_date}, ${inr(dup.total)}) pehle hi save ho chuka hai. Naya bill hai to Scan screen se jodein.`
        : `🧾 This bill (${dup.distributor_name}, ${dup.bill_date}, ${inr(dup.total)}) is already saved. If it's a different bill, add it from the Scan screen.`;
    }
    const res = await commitBill(store, shop.id, {
      distributor_name: doc.distributor_name ?? "Unknown supplier",
      bill_date: doc.bill_date,
      lines: sure.map((l) => ({ raw_name: l.raw_name, sku_id: l.sku_id, qty: l.qty, unit_cost: l.unit_cost, mrp: l.mrp, expiry_date: l.expiry_date })),
      parsed: doc,
    });
    const estimated = res.lines.filter((l) => l.expiry_estimated).length;
    const out = [`🧾 ${res.distributor}: ${res.lines.length} items saved (${inr(res.total)}).`];
    if (estimated) out.push(`Expiry not visible for ${estimated}; estimated from shelf life.`);
    if (unsure.length) {
      out.push("Not sure about these, please check them on the Scan screen:");
      for (const u of unsure.slice(0, 6)) out.push(`• "${u.raw_name}"${u.sku_name ? ` → ${u.sku_name}?` : ""}`);
    }
    return out.join("\n");
  }
  if (doc.doc_type === "khata" && doc.khata_entries.length) {
    const n = await recordCredit(store, shop.id, doc.khata_entries, "whatsapp");
    const after = await buildSnapshot(store, shop.id);
    return `📒 ${n} khata entries saved. Outstanding credit: ${inr(after?.budget.credit_outstanding ?? 0)}.`;
  }
  if (doc.doc_type === "shelf" && doc.shelf_counts.length) {
    const res = await recordStockEvents(store, shop.id, doc.shelf_counts.map((c) => ({ name: c.raw_name, sku_id: c.sku_id, type: "level" as const, qty: c.qty })), "whatsapp");
    return `📦 Counted ${res.filter((r) => r.matched).length} items from the shelf photo. Thanks, the forecast is updated.`;
  }
  return "I couldn't read that photo. Send a clear photo of a bill, a khata page or a shelf.";
}
