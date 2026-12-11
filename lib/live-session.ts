import "server-only";
import { randomBytes } from "node:crypto";
import { signToken, validToken } from "./auth";

// A live voice session id, signed by us and bound to one shop. The browser holds it and sends it
// with every tool call and turn, so /api/voice/tool and /api/voice/turn can't be used without a
// session this server started for the same shop.

/** Longest live voice session. The browser ends it sooner after a minute of silence. */
export const LIVE_SESSION_MS = 10 * 60_000;

export function newLiveSession(shopId: string, now = Date.now()): string {
  const body = `${shopId}.${randomBytes(9).toString("base64url")}.${now + LIVE_SESSION_MS + 60_000}`;
  return `${body}.${signToken("live", body)}`;
}

/** The session's short id when it is valid for this shop and not expired, else null. */
export function checkLiveSession(session: string | undefined, shopId: string, now = Date.now()): string | null {
  if (!session) return null;
  const i = session.lastIndexOf(".");
  const body = session.slice(0, i);
  const [shop, id, exp] = body.split(".");
  if (shop !== shopId || !id || !(Number(exp) > now)) return null;
  return validToken("live", body, session.slice(i + 1)) ? id : null;
}
