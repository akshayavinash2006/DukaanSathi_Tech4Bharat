import { getStore } from "@/lib/db";
import { validClipLink } from "@/lib/voice-reply";
import { validTwilioSignature } from "@/lib/whatsapp";

// Twilio's delivery report for a spoken WhatsApp reply. Once the message has left Twilio,
// WhatsApp has the audio, so our copy is deleted straight away (DPDP: keep no longer than needed).

const DONE = new Set(["sent", "delivered", "read", "failed", "undelivered"]);

function publicUrl(req: Request): string {
  const u = new URL(req.url);
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "") + u.pathname + u.search;
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  return `${proto}://${host}${u.pathname}${u.search}`;
}

export async function POST(req: Request) {
  const form = await req.formData();
  const params: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (typeof v === "string") params[k] = v;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!token || !validTwilioSignature(token, req.headers.get("x-twilio-signature"), publicUrl(req), params)) {
    return new Response("Invalid signature", { status: 403 });
  }
  const q = new URL(req.url).searchParams;
  const p = q.get("p");
  if (!validClipLink(p, q.get("e"), q.get("s"), Date.now(), true)) return new Response("Not found", { status: 404 });
  if (DONE.has(params.MessageStatus ?? "")) await getStore().deleteVoiceClip(p).catch((e) => console.warn("voice clip delete failed", e));
  return new Response(null, { status: 204 });
}
