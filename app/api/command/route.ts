import { after } from "next/server";
import { z } from "zod";
import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { commandNotify } from "@/lib/inbound";
import { clientIp, rateLimited } from "@/lib/rate-limit";
import { shopOr401 } from "@/lib/session";
import { parseCommand, runCommand } from "@/lib/wa-commands";

export const maxDuration = 30;

// A button tapped under a chat or live Talk reply. The button's id is a command ("BUY 7631 5"),
// run by the same deterministic code as WhatsApp and Telegram taps, never by the AI. The shop
// comes from the session cookie, which allows the same actions as the Market screen.

const Body = z.object({ command: z.string().max(64) });

export async function POST(req: Request) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  if (rateLimited(`command:${s.shop.id}:${clientIp(req)}`, 30, 60_000)) {
    return Response.json({ error: "Too many taps. Wait a minute and try again." }, { status: 429 });
  }
  try {
    const cmd = parseCommand(Body.parse(await req.json()).command);
    if (!cmd) return Response.json({ error: "That button doesn't work any more. Please ask again." }, { status: 400 });
    const store = getStore();
    const tell = commandNotify(store);
    const reply = await runCommand(store, s.shop, cmd, {
      verifiedOwner: true,
      inApp: true,
      // Tell the other shop after answering, so the owner doesn't wait for it.
      notify: {
        deal: async (...a) => after(() => tell.deal(...a)),
        transport: async (...a) => after(() => tell.transport(...a)),
        pledge: async (...a) => after(() => tell.pledge(...a)),
      },
    });
    return Response.json({ text: reply.text, actions: reply.list?.rows ?? reply.buttons ?? [] });
  } catch (e) {
    return errorResponse(e);
  }
}
