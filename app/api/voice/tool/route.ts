import { z } from "zod";
import { TOOL_DECLARATIONS, runTool, type ToolContext } from "@/lib/agent/tools";
import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { checkLiveSession } from "@/lib/live-session";
import { rateLimited } from "@/lib/rate-limit";
import { shopOr401 } from "@/lib/session";
import { truncate, uid } from "@/lib/util";

export const maxDuration = 30;

// Runs one tool the live voice model asked for, on the server, exactly as the chat agent would.
// The browser only relays the call: the tool list is ours, the shop comes from the session
// cookie, and no tool can approve, place or cancel an order, or change the budget.

const NAMES = new Set(TOOL_DECLARATIONS.map((d) => d.name));
const Body = z.object({ session: z.string().max(300), name: z.string().max(60), args: z.record(z.string(), z.unknown()).default({}) });

export async function POST(req: Request) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  try {
    const body = Body.parse(await req.json());
    const sid = checkLiveSession(body.session, s.shop.id);
    if (!sid) return Response.json({ error: "Voice session expired. Start again." }, { status: 401 });
    if (!NAMES.has(body.name)) return Response.json({ error: "Unknown tool" }, { status: 400 });
    if (rateLimited(`voice-tool:${sid}`, 30, 60_000)) return Response.json({ error: "Too many requests" }, { status: 429 });
    const store = getStore();
    const now = new Date();
    const ctx: ToolContext = { store, shopId: s.shop.id, now, channel: "web", createdOrderIds: [] };
    const result = await runTool(body.name, body.args, ctx);
    // Audit what ran, from the server's own record (not from the browser).
    await store.addAgentRun({
      id: uid("run"),
      shop_id: s.shop.id,
      channel: "web",
      input: `🎙️ live ${sid}: tool call`,
      steps: [{ tool: body.name, args: body.args, result: truncate(JSON.stringify(result), 600) }],
      output: "",
      created_at: now.toISOString(),
    });
    return Response.json({ result: result && typeof result === "object" && !Array.isArray(result) ? result : { result }, orderIds: ctx.createdOrderIds, actions: ctx.actions ?? [] });
  } catch (e) {
    return errorResponse(e);
  }
}
