import { z } from "zod";
import { LANGS } from "@/lib/lang";
import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { shopOr401 } from "@/lib/session";

// The WhatsApp number is not editable here: it's set only by the LINK code
// flow, which proves the owner actually has that phone.
const Body = z.object({
  shop_name: z.string().trim().min(2, "Shop name needs at least 2 letters").max(80, "Shop name is too long").optional(),
  // Correcting your own name (DPDP s.12).
  owner_name: z.string().trim().min(1, "Enter your name").max(60, "Name is too long").optional(),
  cash_budget: z.number().int("Budget must be a whole number").min(0, "Budget can't be negative").max(10_000_000, "Budget can be at most ₹1,00,00,000").optional(),
  language: z.enum(LANGS).optional(),
  voice_replies: z.boolean().optional(),
  open_to_joint_orders: z.boolean().optional(),
  share_insights: z.boolean().optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  market_radius_km: z.number().min(1).max(15).optional(),
});

/** Fields whose zod messages above are written for owners. */
const FRIENDLY = new Set(["shop_name", "owner_name", "cash_budget"]);

export async function PATCH(req: Request) {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  try {
    const { shop_name, owner_name, share_insights, ...rest } = Body.parse(await req.json());
    const store = getStore();
    // Demo shops are shared by every visitor. Their data-sharing consent is fixed (the public
    // insights page depends on it), so one visitor can't switch it off for everyone.
    const consent = share_insights !== undefined && !s.shop.is_demo ? { share_insights } : {};
    await store.updateShop(s.shop.id, { ...rest, ...consent, ...(shop_name && !s.shop.is_demo ? { name: shop_name } : {}), ...(owner_name && !s.shop.is_demo ? { owner_name } : {}) });
    return Response.json({ shop: await store.getShop(s.shop.id) });
  } catch (e) {
    if (e instanceof z.ZodError) {
      const issue = e.issues[0];
      const friendly = issue && FRIENDLY.has(String(issue.path[0]));
      return Response.json({ error: friendly ? issue.message : "Something in the form looks wrong. Check it and try again." }, { status: 400 });
    }
    return errorResponse(e);
  }
}
