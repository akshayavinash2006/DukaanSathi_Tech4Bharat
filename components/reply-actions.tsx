"use client";

import type { WaRow } from "@/lib/wa-reply";

/** Buttons under a reply, as on Telegram. Rows with details stack; short buttons sit side by side. */
export function ReplyActions({ actions, disabled, onTap }: { actions: WaRow[]; disabled: boolean; onTap: (a: WaRow) => void }) {
  const stacked = actions.some((a) => a.description);
  return (
    <div className={stacked ? "mt-3 grid gap-2" : "mt-3 flex flex-wrap gap-2"}>
      {actions.slice(0, 10).map((a) => (
        <button
          key={a.id}
          type="button"
          disabled={disabled}
          onClick={() => onTap(a)}
          className="min-h-11 rounded-md bg-brand-soft px-3 py-2 text-left text-sm font-semibold text-brand disabled:opacity-50"
        >
          {a.title}
          {a.description && <span className="block text-xs font-normal text-ink-2">{a.description}</span>}
        </button>
      ))}
    </div>
  );
}
