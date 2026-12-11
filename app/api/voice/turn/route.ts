import { z } from "zod";
import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { checkLiveSession } from "@/lib/live-session";
import { rateLimited } from "@/lib/rate-limit";
import { shopOr401 } from "@/lib/session";
import { truncate, uid } from "@/lib/util";

// Logs one turn of a live voice conversation as text (what was heard and what Saathi said),
// like the chat agent's log. The audio itself is never sent here or stored.

const Body = z.object({ session: z.string().max(300), heard: z.string().max(4000).default(""), said: z.string().max(8000).default("") });

export async function POST(req: Request) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  try {
    const body = Body.parse(await req.json());
    const sid = checkLiveSession(body.session, s.shop.id);
    if (!sid) return Response.json({ error: "Voice session expired." }, { status: 401 });
    if (rateLimited(`voice-turn:${sid}`, 60, 60_000)) return Response.json({ error: "Too many requests" }, { status: 429 });
    if (!body.heard.trim() && !body.said.trim()) return new Response(null, { status: 204 });
    await getStore().addAgentRun({
      id: uid("run"),
      shop_id: s.shop.id,
      channel: "web",
      input: truncate(`🎙️ live ${sid}: ${body.heard.trim()}`, 500),
      steps: [],
      output: truncate(body.said.trim(), 2000),
      created_at: new Date().toISOString(),
    });
    return new Response(null, { status: 204 });
  } catch (e) {
    return errorResponse(e);
  }
}
