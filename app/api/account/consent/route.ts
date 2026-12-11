import { getStore } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { NOTICE_VERSION } from "@/lib/privacy";
import { shopOr401 } from "@/lib/session";

// The owner accepts the current privacy notice (DPDP s.6), e.g. after it changed to cover voice.
export async function POST() {
  const s = await shopOr401();
  if ("error" in s) return s.error;
  try {
    if (s.shop.is_demo) return Response.json({ ok: true });
    await getStore().updateShop(s.shop.id, { privacy_notice_version: NOTICE_VERSION, privacy_consent_at: new Date().toISOString() });
    return Response.json({ ok: true, version: NOTICE_VERSION });
  } catch (e) {
    return errorResponse(e);
  }
}
