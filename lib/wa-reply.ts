import type { Lang } from "./types";
import { hashString } from "./util";

// A WhatsApp reply: text, plus either up to 3 buttons or a pick-list of up to
// 10 rows. Every button/row id is a command ("ACCEPT 7631"), so a tap comes
// back to the webhook as that command and runs through the same deterministic
// parser as typed text (lib/wa-commands.ts). No per-chat state is kept.

export interface WaButton {
  id: string;
  title: string;
}

export interface WaRow extends WaButton {
  description?: string;
}

export interface WaReply {
  text: string;
  buttons?: WaButton[];
  list?: { button: string; rows: WaRow[] };
  /** Say this aloud as well (the owner spoke to us). Sent after the text, by the webhook. */
  speak?: { text: string; lang: Lang };
}

/** WhatsApp limits for quick-reply buttons and list pickers. */
export const WA_LIMITS = { buttons: 3, buttonTitle: 20, rows: 10, rowTitle: 24, rowDescription: 72, listButton: 20, body: 1024 } as const;

export const clip = (s: string, n: number): string => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…");

/** Clips titles and counts to what WhatsApp accepts. */
export function normalizeReply(r: WaReply): WaReply {
  const out: WaReply = { text: r.text };
  if (r.list?.rows.length) {
    out.list = {
      button: clip(r.list.button, WA_LIMITS.listButton),
      rows: r.list.rows.slice(0, WA_LIMITS.rows).map((x) => ({ id: x.id, title: clip(x.title, WA_LIMITS.rowTitle), ...(x.description ? { description: clip(x.description, WA_LIMITS.rowDescription) } : {}) })),
    };
  } else if (r.buttons?.length) {
    out.buttons = r.buttons.slice(0, WA_LIMITS.buttons).map((b) => ({ id: b.id, title: clip(b.title, WA_LIMITS.buttonTitle) }));
  }
  return out;
}

/** Plain-text version: the options become commands to type. Used when buttons can't be sent. */
export function replyText(r: WaReply): string {
  const opts = r.list?.rows.length ? r.list.rows : (r.buttons ?? []);
  if (!opts.length) return r.text;
  return `${r.text}\n\n${opts.map((o) => `• ${o.title}: reply *${o.id}*`).join("\n")}`;
}

export const hasOptions = (r: WaReply): boolean => !!(r.buttons?.length || r.list?.rows.length);

/** Short code for a deal or listing id: the first 4 characters of its random part ("deal_76317d6b…" → "7631"). */
export function shortCode(id: string): string {
  const tail = id.split(/[_-]/).pop() ?? id;
  return tail.slice(0, 4).toUpperCase();
}

/** Short code for a catalog item (sell suggestions have no id of their own). */
export function itemCode(skuId: string): string {
  return Math.abs(hashString(skuId)).toString(36).toUpperCase().padStart(4, "0").slice(-4);
}
