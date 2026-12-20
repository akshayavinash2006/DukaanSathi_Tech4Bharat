import { z } from "zod";
import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { decideOrder, editDraft, receiveOrder } from "@/lib/orders";
import { shopOr401 } from "@/lib/session";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve") }),
  z.object({ action: z.literal("reject") }),
  z.object({ action: z.literal("cancel") }),
  z.object({
    action: z.literal("edit"),
    items: z.array(z.object({ sku_id: z.string().max(80), qty: z.number().int().min(0).max(5000) })).max(200),
    // Only used for items with no known price; never overrides one.
    prices: z.array(z.object({ sku_id: z.string().max(80), unit_cost: z.number().positive().max(100000) })).max(200).optional(),
  }),
  // The order arrived: add what came to stock. Leave items out to take the order as placed.
  z.object({
    action: z.literal("receive"),
    items: z.array(z.object({ sku_id: z.string().max(80), qty: z.number().int().min(0).max(5000) })).max(200).optional(),
  }),
  // "Already added" / "didn't come": stop asking, add nothing.
  z.object({ action: z.literal("skip_receive") }),
]);

/** The owner's decision. The session cookie identifies the owner of this shop. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  try {
    const { id } = await params;
    const body = Body.parse(await req.json());
    const store = getStore();
    if (body.action === "receive" || body.action === "skip_receive") {
      const res = await receiveOrder(store, s.shop.id, id, body.action === "receive" ? { items: body.items } : { skip: true });
      return Response.json(res);
    }
    const order = body.action === "edit" ? await editDraft(store, s.shop.id, id, body.items, body.prices) : await decideOrder(store, s.shop.id, id, body.action, "owner");
    return Response.json({ order });
  } catch (e) {
    return errorResponse(e);
  }
}
