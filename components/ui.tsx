import { AlertTriangle, CheckCircle2, CircleAlert } from "lucide-react";
import type { BudgetView } from "@/lib/guardrails";
import { SALE_CHANNELS, type SaleChannel, type SalesSummary } from "@/lib/sales";
import { t } from "@/lib/i18n";
import type { Lang } from "@/lib/types";
import { cn, inr } from "@/lib/util";
import { CountUp } from "./count-up";

/** `tilt` is accepted for old call sites and ignored: the 3D hover was retired. */
export function Card({ className, children, delay = 0 }: { className?: string; children: React.ReactNode; delay?: number; tilt?: boolean }) {
  // Entrance stagger is capped so content further down never waits long.
  const delayStyle = { ["--d" as string]: `${Math.min(delay, 160)}ms` };
  return (
    <section className={cn("rise paper rounded-md p-4", className)} style={delayStyle}>
      {children}
    </section>
  );
}

export function SectionTitle({ children, right, icon: Icon }: { children: React.ReactNode; right?: React.ReactNode; icon?: React.ComponentType<{ className?: string }> }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="mono flex items-center gap-2 text-[12px] font-bold text-ink">
        {Icon ? <Icon className="h-4 w-4" /> : <span className="h-2.5 w-2.5 shrink-0 bg-brand ring-2 ring-ink" aria-hidden />}
        {children}
      </h2>
      {right}
    </div>
  );
}

type Tone = "critical" | "warning" | "good" | "neutral" | "brand";

const toneClass: Record<Tone, string> = {
  critical: "bg-critical-soft text-[#8f1608]",
  warning: "bg-warning-soft text-warning-text",
  good: "bg-good-soft text-good-text",
  neutral: "bg-surface text-ink-2",
  brand: "bg-brand text-ink",
};

const toneIcon: Record<Tone, React.ComponentType<{ className?: string }> | null> = {
  critical: CircleAlert,
  warning: AlertTriangle,
  good: CheckCircle2,
  neutral: null,
  brand: null,
};

/** Status always travels as icon + label, never colour alone. */
export function Badge({ tone = "neutral", children, icon = true }: { tone?: Tone; children: React.ReactNode; icon?: boolean }) {
  const Icon = icon ? toneIcon[tone] : null;
  return (
    <span className={cn("mono inline-flex items-center gap-1 border-[1.5px] border-ink px-1.5 py-0.5 text-[10.5px] font-bold whitespace-nowrap", toneClass[tone])}>
      {Icon && <Icon className="h-3.5 w-3.5" />}
      {children}
    </span>
  );
}

export function Stat({ label, value, sub, tone, prefix }: { label: string; value: number | string; sub?: string; tone?: Tone; prefix?: string }) {
  const Icon = tone ? toneIcon[tone] : null;
  return (
    <div className="paper rounded-md p-3">
      <div className="mono flex items-center gap-1 text-[10.5px] text-ink-3">
        {Icon && <Icon className={cn("h-3.5 w-3.5 shrink-0", tone === "critical" && "text-critical", tone === "warning" && "text-warning-text", tone === "good" && "text-good-text")} />}
        <span className="truncate">{label}</span>
      </div>
      <div className="tabular mt-1 font-display text-2xl text-ink normal-case">{typeof value === "number" ? <CountUp value={value} prefix={prefix} /> : value}</div>
      {sub && <div className="mt-0.5 truncate text-xs text-ink-3">{sub}</div>}
    </div>
  );
}

/*
 * Buttons: every pressable compresses into its hard shadow on :active (see
 * globals.css), so the press registers under the finger, not on release.
 */
const press = "transition-[transform,background-color,color,box-shadow,opacity] disabled:pointer-events-none disabled:opacity-40";

export const btn = {
  primary: `btn-glow inline-flex items-center justify-center gap-2 rounded-md px-4 py-3 text-[15px] font-bold text-brand-ink disabled:shadow-none ${press}`,
  secondary: `paper inline-flex items-center justify-center gap-2 rounded-md px-4 py-3 text-sm font-bold text-ink hover:bg-brand-soft ${press}`,
  cta: `btn-marigold inline-flex items-center justify-center gap-2 rounded-md px-5 py-3 text-sm font-bold text-white ${press}`,
  ghost: `inline-flex items-center justify-center gap-1.5 rounded-md border-2 border-transparent px-2.5 py-1.5 text-sm font-semibold text-ink-2 hover:border-ink hover:bg-brand hover:text-ink active:translate-x-[2px] active:translate-y-[2px] ${press}`,
  danger: `paper inline-flex items-center justify-center gap-2 rounded-md px-4 py-3 text-sm font-bold text-critical hover:bg-critical-soft ${press}`,
};

export const input =
  "w-full rounded-md border-2 border-ink bg-surface px-3.5 py-3 text-ink outline-none transition-[box-shadow,background-color] placeholder:text-ink-3 focus:bg-brand-soft focus:shadow-[4px_4px_0_0_var(--ink)]";

/**
 * Weekly budget: approved spend + khata reserve as filled segments, the rest
 * as remaining track. Legend carries identity; segments animate in.
 */
/**
 * Weekly budget: approved orders, drafts waiting for approval, the khata reserve, and what's left.
 * Drafts aren't spent yet, but "left" excludes them so it matches the suggested order.
 */
export function BudgetMeter({ budget, pending = 0, lang = "en" }: { budget: BudgetView; pending?: number; lang?: Lang }) {
  const total = Math.max(1, budget.weekly_budget);
  const spent = Math.min(budget.committed_7d, total);
  const drafts = Math.min(Math.max(0, pending), budget.available);
  const reserve = Math.min(budget.credit_reserve, total - spent - drafts);
  const left = Math.max(0, budget.available - drafts);
  const pct = (n: number) => `${(n / total) * 100}%`;
  return (
    <div>
      <div className="flex items-end justify-between">
        <div>
          <div className="mono text-[10.5px] text-ink-3">{t("leftThisWeek", lang)}</div>
          <div className="tabular font-display text-4xl">
            <CountUp value={left} prefix="₹" />
          </div>
        </div>
        <div className="tabular pb-1 text-xs text-ink-3">{t("ofBudget", lang, { x: inr(budget.weekly_budget) })}</div>
      </div>
      <div
        className="mt-3 flex h-4 w-full gap-[2px] overflow-hidden border-2 border-ink bg-track"
        role="img"
        aria-label={`${t("approved", lang)} ${inr(spent)}, ${t("drafts", lang)} ${inr(drafts)}, ${t("khataReserve", lang)} ${inr(reserve)}, ${t("left", lang)} ${inr(left)}`}
      >
        {spent > 0 && <div className="bar-grow h-full bg-series-1" style={{ width: pct(spent) }} title={`${t("approved", lang)}: ${inr(spent)}`} />}
        {drafts > 0 && (
          <div className="bar-grow h-full bg-warning" style={{ width: pct(drafts), ["--d" as string]: "200ms" }} title={`${t("drafts", lang)}: ${inr(drafts)}`} />
        )}
        {reserve > 0 && (
          <div className="bar-grow h-full bg-series-2" style={{ width: pct(reserve), ["--d" as string]: "350ms" }} title={`${t("khataReserve", lang)}: ${inr(reserve)}`} />
        )}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2">
        <Legend color="bg-series-1" label={t("approved", lang)} value={spent} />
        {drafts > 0 && <Legend color="bg-warning" label={t("drafts", lang)} value={drafts} />}
        <Legend color="bg-series-2" label={t("khataReserve", lang)} value={reserve} />
        <Legend color="bg-track" label={t("left", lang)} value={left} />
      </div>
    </div>
  );
}

const SALE_COLOR: Record<SaleChannel, string> = {
  counter: "bg-series-1",
  chat: "bg-good",
  bill: "bg-warning",
  upi: "bg-navy",
  market: "bg-series-2",
};

/** This week's logged sales as one stacked bar, split by where each sale came from. */
export function SalesMeter({ sales, lang = "en" }: { sales: SalesSummary; lang?: Lang }) {
  const total = Math.max(1, sales.total);
  const parts = SALE_CHANNELS.filter((c) => sales.by[c].value > 0);
  return (
    <div>
      <div className="flex items-end justify-between">
        <div>
          <div className="mono text-[10.5px] text-ink-3">{t("salesThisWeek", lang)}</div>
          <div className="tabular font-display text-4xl">
            <CountUp value={sales.total} prefix="₹" />
          </div>
        </div>
        {sales.units > 0 && <div className="tabular pb-1 text-xs text-ink-3">{t("salesUnits", lang, { n: sales.units })}</div>}
      </div>
      <div
        className="mt-3 flex h-4 w-full gap-[2px] overflow-hidden border-2 border-ink bg-track"
        role="img"
        aria-label={parts.map((c) => `${t(`src_${c}` as const, lang)} ${inr(sales.by[c].value)}`).join(", ") || t("salesEmpty", lang)}
      >
        {parts.map((c, i) => (
          <div
            key={c}
            className={cn("bar-grow h-full", SALE_COLOR[c])}
            style={{ width: `${(sales.by[c].value / total) * 100}%`, ["--d" as string]: `${i * 150}ms` }}
            title={`${t(`src_${c}` as const, lang)}: ${inr(sales.by[c].value)}`}
          />
        ))}
      </div>
      {parts.length > 0 ? (
        <>
          <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2">
            {parts.map((c) => (
              <Legend key={c} color={SALE_COLOR[c]} label={t(`src_${c}` as const, lang)} value={sales.by[c].value} />
            ))}
          </div>
          <p className="mt-2 text-[11px] text-ink-3">{t("salesNote", lang)}</p>
        </>
      ) : (
        <p className="mt-2.5 text-xs text-ink-3">{t("salesEmpty", lang)}</p>
      )}
    </div>
  );
}

function Legend({ color, label, value }: { color: string; label: string; value: number }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn("h-2.5 w-2.5 ring-[1.5px] ring-ink", color)} />
      {label} <span className="tabular text-ink">{inr(value)}</span>
    </span>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="well rounded-md px-3 py-5 text-center text-sm text-ink-2">{children}</p>;
}
