"use client";

import { AlertTriangle, BookOpen, Camera, CheckCircle2, FileText, LayoutGrid, Loader2, PackagePlus, RotateCcw, ShoppingBag, Sparkles, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { t, type Key } from "@/lib/i18n";
import type { Lang } from "@/lib/types";
import { cn, inr } from "@/lib/util";
import { api } from "./actions";
import { Badge, Card, btn } from "./ui";

type Kind = "distributor_bill" | "khata" | "shelf";

interface Line {
  raw_name: string;
  sku_id: string | null;
  sku_name: string | null;
  confident: boolean;
  alternatives: { sku_id: string; name: string }[];
  qty: number;
  unit_cost: number | null;
  mrp: number | null;
  expiry_date: string | null;
  category: string;
  warning: string | null;
  stock_now: number;
}

interface KhataEntry {
  customer: string;
  amount: number;
  kind: "given" | "repaid";
  date?: string | null;
}

interface ShelfCount {
  raw_name: string;
  qty: number;
  sku_id: string | null;
  sku_name: string | null;
}

interface ScanResult {
  kind: Kind | "other";
  distributor_name: string;
  bill_date: string;
  bill_total: number | null;
  notes: string | null;
  lines: Line[];
  khata_entries: KhataEntry[];
  shelf_counts: ShelfCount[];
  image_path: string | null;
  demo: boolean;
  catalog: { id: string; name: string }[];
}

type EditLine = Line & { include: boolean; mode: "match" | "new"; new_name: string };
type EditKhata = KhataEntry & { include: boolean };
type EditShelf = ShelfCount & { include: boolean };

const KINDS: { id: Kind; label: Key; prompt: Key; icon: typeof FileText }[] = [
  { id: "distributor_bill", label: "kindBill", prompt: "photoOfBill", icon: FileText },
  { id: "khata", label: "kindKhata", prompt: "photoOfKhata", icon: BookOpen },
  { id: "shelf", label: "kindShelf", prompt: "photoOfShelf", icon: LayoutGrid },
];

const field = "w-full rounded-xl border border-line bg-surface-2 px-3 py-2 text-ink outline-none";

/**
 * Phone photos are 3–8MB. Downscale to ~1600px JPEG so they fit Vercel's request limit and upload fast on 4G.
 * Returns the original file (with its real type) when the browser can't decode it, e.g. HEIC on most browsers.
 */
async function downscale(file: File, max = 1600): Promise<File> {
  if (!file.type.startsWith("image/") || file.type === "image/heic" || file.type === "image/heif") return file;
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return file;
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.85));
  // Only call it a JPEG if it really was re-encoded as one.
  return blob ? new File([blob], "photo.jpg", { type: "image/jpeg" }) : file;
}

export function ScanFlow({ aiEnabled, lang: L = "en" }: { aiEnabled: boolean; lang?: Lang }) {
  const [kind, setKind] = useState<Kind>("distributor_bill");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [lines, setLines] = useState<EditLine[]>([]);
  const [khata, setKhata] = useState<EditKhata[]>([]);
  const [shelf, setShelf] = useState<EditShelf[]>([]);
  const [dist, setDist] = useState("");
  const [date, setDate] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  // Is this bill stock coming in (supplier bill) or stock going out (sold to customers)?
  const [direction, setDirection] = useState<"restock" | "sale">("restock");
  const fileRef = useRef<HTMLInputElement>(null);

  async function scan(file: File | null, sample = false) {
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const fd = new FormData();
      fd.set("hint", kind);
      if (sample) fd.set("sample", "1");
      if (file) fd.set("file", await downscale(file));
      const res = await fetch("/api/scan", { method: "POST", body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? t("couldntRead", L));
      const r = data as ScanResult;
      setResult(r);
      setDirection("restock");
      setDist(r.distributor_name);
      setDate(r.bill_date);
      // Unmatched lines start as "Choose item…": creating a new item must be a deliberate choice,
      // otherwise one tap turns every abbreviation the matcher missed into a duplicate product.
      setLines(r.lines.map((l) => ({ ...l, include: l.qty > 0, mode: "match", new_name: l.raw_name })));
      setKhata(r.khata_entries.map((k) => ({ ...k, include: true })));
      setShelf(r.shelf_counts.map((c) => ({ ...c, include: true })));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function commit() {
    if (!result) return;
    setBusy(true);
    setError(null);
    try {
      if (result.kind === "khata") {
        const entries = khata.filter((k) => k.include && k.customer.trim() && k.amount > 0).map(({ customer, amount, kind, date }) => ({ customer: customer.trim(), amount, kind, date }));
        const r = await api<{ result: { recorded: number } }>("/api/scan/commit", { body: { kind: "khata", entries } });
        setSaved(t("khataSaved", L, { n: r.result.recorded }));
      } else if (result.kind === "shelf") {
        const counts = shelf.filter((c) => c.include && c.sku_id).map((c) => ({ sku_id: c.sku_id!, raw_name: c.raw_name, qty: c.qty }));
        const r = await api<{ result: { recorded: number } }>("/api/scan/commit", { body: { kind: "shelf", counts } });
        setSaved(t("shelfSaved", L, { n: r.result.recorded }));
      } else if (direction === "sale") {
        const payload = lines.filter((l) => l.include && l.mode === "match" && l.sku_id).map((l) => ({ sku_id: l.sku_id!, raw_name: l.raw_name, qty: l.qty, unit_price: l.unit_cost && l.unit_cost > 0 ? l.unit_cost : null }));
        const r = await api<{ result: { recorded: number; units: number } }>("/api/scan/commit", { body: { kind: "sale", sale_date: date, lines: payload } });
        setSaved(t("saleSaved", L, { u: r.result.units, n: r.result.recorded }));
      } else {
        const payload = lines
          .filter((l) => l.include)
          .map((l) => ({
            raw_name: l.raw_name,
            sku_id: l.mode === "match" ? l.sku_id : null,
            new_item: l.mode === "new" ? { name: l.new_name || l.raw_name, category: l.category, mrp: l.mrp } : undefined,
            qty: l.qty,
            unit_cost: l.unit_cost,
            mrp: l.mrp,
            expiry_date: l.expiry_date,
          }));
        const r = await api<{ result: { total: number; lines: unknown[]; learned_aliases: number; new_items: number; distributor: string } }>("/api/scan/commit", {
          body: { kind: "distributor_bill", distributor_name: dist, bill_date: date, image_path: result.image_path, lines: payload },
        });
        setSaved(
          t("billSaved", L, { n: r.result.lines.length, d: r.result.distributor, x: inr(r.result.total) }) +
            (r.result.learned_aliases ? t("learned", L, { n: r.result.learned_aliases }) : "") +
            (r.result.new_items ? t("createdNew", L, { n: r.result.new_items }) : ""),
        );
      }
      setResult(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const update = (i: number, patch: Partial<EditLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const updateKhata = (i: number, patch: Partial<EditKhata>) => setKhata((ks) => ks.map((k, j) => (j === i ? { ...k, ...patch } : k)));
  const updateShelf = (i: number, patch: Partial<EditShelf>) => setShelf((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const nameOf = (id: string) => result?.catalog.find((c) => c.id === id)?.name ?? null;

  if (saved) {
    return (
      <Card className="py-10 text-center">
        <div className="mx-auto grid h-16 w-16 place-items-center rounded-full bg-good-soft">
          <CheckCircle2 className="h-8 w-8 text-good-text" />
        </div>
        <p className="mx-auto mt-4 max-w-xs font-medium">{saved}</p>
        <div className="mt-6 flex justify-center gap-2">
          <Link href="/dashboard" className={btn.primary}>
            {t("done", L)}
          </Link>
          <button className={btn.secondary} onClick={() => setSaved(null)}>
            {t("scanAnother", L)}
          </button>
        </div>
      </Card>
    );
  }

  if (!result) {
    const current = KINDS.find((k) => k.id === kind)!;
    return (
      <div className="space-y-6">
        <h1 className="rise text-2xl font-semibold tracking-tight">{t("scanTitle", L)}</h1>
        <div className="rise grid grid-cols-3 gap-1 rounded-2xl bg-surface p-1" style={{ ["--d" as string]: "40ms" }}>
          {KINDS.map((k) => (
            <button
              key={k.id}
              onClick={() => setKind(k.id)}
              className={cn("flex flex-col items-center gap-1 rounded-xl py-2.5 text-xs font-medium transition", kind === k.id ? "bg-surface-3 text-ink" : "text-ink-3 hover:text-ink-2")}
            >
              <k.icon className={cn("h-5 w-5", kind === k.id && "text-brand")} />
              {t(k.label, L)}
            </button>
          ))}
        </div>

        <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => scan(e.target.files?.[0] ?? null)} />
        <button
          className="rise group relative mx-auto grid aspect-square w-56 place-items-center rounded-md disabled:opacity-40"
          style={{ ["--d" as string]: "80ms" }}
          disabled={busy || !aiEnabled}
          onClick={() => fileRef.current?.click()}
          aria-label={t("takePhoto", L)}
        >
          <span className={cn("absolute inset-0 rounded-md border-2 border-dashed border-ink bg-surface transition", busy ? "animate-pulse" : "group-hover:bg-brand-soft")} />
          <span className="btn-glow relative grid h-32 w-32 place-items-center rounded-md text-brand-ink transition group-active:translate-x-1 group-active:translate-y-1 group-active:shadow-none">
            {busy ? <Loader2 className="h-10 w-10 animate-spin" /> : <Camera className="h-11 w-11" strokeWidth={1.8} />}
          </span>
        </button>
        <p className="-mt-2 text-center text-sm text-ink-3">{busy ? t("reading", L) : aiEnabled ? t(current.prompt, L) : t("needGemini", L)}</p>

        <button className={btn.secondary + " w-full"} disabled={busy} onClick={() => scan(null, true)}>
          <Sparkles className="h-4 w-4 text-brand" /> {t("trySample", L)}
        </button>
        {error && <p className="text-center text-sm text-critical">{error}</p>}
      </div>
    );
  }

  // ---------- Review: khata / shelf ----------
  if (result.kind === "khata" || result.kind === "shelf") {
    const isKhata = result.kind === "khata";
    const canSave = isKhata ? khata.some((k) => k.include && k.customer.trim() && k.amount > 0) : shelf.some((c) => c.include && c.sku_id);
    return (
      <div className="space-y-4">
        <div>
          <h1 className="text-lg font-semibold">{t(isKhata ? "khataFound" : "shelfFound", L)}</h1>
          <p className="mt-0.5 text-sm text-ink-3">{t("checkFix", L)}</p>
        </div>
        <ul className="space-y-2">
          {isKhata
            ? khata.map((k, i) => (
                <li key={i} className={cn("rounded-2xl border border-line bg-surface p-3", !k.include && "opacity-50")}>
                  <div className="grid grid-cols-[minmax(0,1fr)_6rem_auto] items-end gap-2 text-xs text-ink-3">
                    <label className="min-w-0">
                      {t("customer", L)}
                      <input value={k.customer} onChange={(e) => updateKhata(i, { customer: e.target.value })} className={field + " mt-0.5 text-sm"} />
                    </label>
                    <label>
                      {t("amount", L)}
                      <input
                        inputMode="numeric"
                        value={k.amount || ""}
                        onChange={(e) => updateKhata(i, { amount: Number(e.target.value.replace(/\D/g, "")) || 0 })}
                        className={field + " tabular mt-0.5 text-sm"}
                      />
                    </label>
                    <button className="grid h-10 w-10 place-items-center rounded-xl text-ink-3 hover:text-critical" onClick={() => updateKhata(i, { include: !k.include })} aria-label={t("remove", L)}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-1 rounded-xl bg-surface-2 p-1 text-xs font-medium">
                    {(["given", "repaid"] as const).map((v) => (
                      <button key={v} onClick={() => updateKhata(i, { kind: v })} className={cn("rounded-lg py-1.5 transition", k.kind === v ? "bg-surface text-ink shadow-sm" : "text-ink-3")}>
                        {t(v, L)}
                      </button>
                    ))}
                  </div>
                </li>
              ))
            : shelf.map((c, i) => (
                <li key={i} className={cn("rounded-2xl border bg-surface p-3", c.sku_id ? "border-line" : "border-warning/40", !c.include && "opacity-50")}>
                  <div className="flex items-center justify-between gap-2">
                    <code className="truncate text-xs text-ink-3">{c.raw_name}</code>
                    {!c.sku_id && <Badge tone="warning">{t("notMatched", L)}</Badge>}
                  </div>
                  <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_4.5rem_auto] items-center gap-2">
                    <select className={field + " min-w-0 px-2 text-sm"} value={c.sku_id ?? ""} onChange={(e) => updateShelf(i, { sku_id: e.target.value || null, sku_name: nameOf(e.target.value) })}>
                      <option value="">{t("chooseItem", L)}</option>
                      {result.catalog.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.name}
                        </option>
                      ))}
                    </select>
                    <input
                      inputMode="numeric"
                      value={c.qty}
                      onChange={(e) => updateShelf(i, { qty: Number(e.target.value.replace(/\D/g, "")) || 0 })}
                      className={field + " tabular px-2 text-sm"}
                      aria-label={t("qtyPcs", L)}
                    />
                    <button className="grid h-10 w-10 place-items-center rounded-xl text-ink-3 hover:text-critical" onClick={() => updateShelf(i, { include: !c.include })} aria-label={t("remove", L)}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </li>
              ))}
        </ul>
        <div className="flex gap-2">
          <button className={btn.primary + " flex-1"} disabled={busy || !canSave} onClick={commit}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t("save", L)}
          </button>
          <button className={btn.secondary} onClick={() => setResult(null)}>
            <RotateCcw className="h-4 w-4" /> {t("retake", L)}
          </button>
        </div>
        {error && <p className="text-sm text-critical">{error}</p>}
      </div>
    );
  }

  if (result.kind === "other" || lines.length === 0) {
    return (
      <Card className="text-center">
        <p className="font-medium">{t("noBillFound", L)}</p>
        <p className="mt-1 text-sm text-ink-2">{t("noBillHint", L)}</p>
        <button className={btn.secondary + " mt-4"} onClick={() => setResult(null)}>
          <RotateCcw className="h-4 w-4" /> {t("retake", L)}
        </button>
      </Card>
    );
  }

  // ---------- Review: bill ----------
  const included = lines.filter((l) => l.include);
  const total = Math.round(included.reduce((s, l) => s + l.qty * (l.unit_cost ?? 0), 0));
  const unsure = lines.filter((l) => !l.confident).length;
  const isSale = direction === "sale";
  // You can only sell items you already stock, so a sale can't create new items.
  const saleBlocked = isSale && included.some((l) => l.mode === "new");

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{t("checkBill", L)}</h1>
        <p className="mt-1 flex flex-wrap gap-2 text-sm">
          <Badge tone="good">{t("matchedN", L, { n: lines.length - unsure })}</Badge>
          {unsure > 0 && <Badge tone="warning">{t("toCheckN", L, { n: unsure })}</Badge>}
          {result.demo && (
            <Badge tone="neutral" icon={false}>
              {t("sample", L)}
            </Badge>
          )}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-1 rounded-2xl bg-surface p-1" role="radiogroup" aria-label={t("billFor", L)}>
        {(
          [
            { id: "restock", label: "restock", sub: "restockSub", icon: PackagePlus },
            { id: "sale", label: "sale", sub: "saleSub", icon: ShoppingBag },
          ] as const
        ).map((d) => (
          <button
            key={d.id}
            role="radio"
            aria-checked={direction === d.id}
            onClick={() => setDirection(d.id)}
            className={cn("flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-medium transition", direction === d.id ? "bg-surface-3 text-ink" : "text-ink-3 hover:text-ink-2")}
          >
            <d.icon className={cn("h-4 w-4", direction === d.id && "text-brand")} />
            <span className="text-left leading-tight">
              {t(d.label, L)}
              <span className="block text-[11px] font-normal text-ink-3">{t(d.sub, L)}</span>
            </span>
          </button>
        ))}
      </div>

      <Card className={cn("grid gap-3", isSale ? "grid-cols-1" : "grid-cols-[1fr_auto]")}>
        {!isSale && (
          <label className="text-xs text-ink-3">
            {t("supplier", L)}
            <input value={dist} onChange={(e) => setDist(e.target.value)} className={field + " mt-1"} />
          </label>
        )}
        <label className="text-xs text-ink-3">
          {t(isSale ? "saleDate" : "billDate", L)}
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={field + " mt-1"} />
        </label>
      </Card>

      <ul className="space-y-2">
        {lines.map((l, i) => {
          const expiryBeforeBill = !isSale && !!l.expiry_date && !!date && l.expiry_date < date;
          const oversell = isSale && l.mode === "match" && !!l.sku_id && l.qty > Math.max(l.stock_now, 0) + 2;
          return (
            <li key={i} className={cn("rounded-3xl border bg-surface p-3.5", !l.include ? "border-line opacity-60" : l.confident ? "border-line" : "border-warning/40")}>
              <div className="flex items-start gap-2">
                <input type="checkbox" checked={l.include} onChange={(e) => update(i, { include: e.target.checked })} className="mt-1 h-4 w-4 accent-[var(--brand)]" aria-label="include line" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <code className="truncate text-xs text-ink-3">{l.raw_name}</code>
                    {l.confident ? <Badge tone="good">{t("matched", L)}</Badge> : <Badge tone="warning">{t("check", L)}</Badge>}
                  </div>
                  <select
                    className="mt-1.5 w-full rounded-xl border border-line bg-surface-2 px-2 py-2 text-sm"
                    value={l.mode === "new" ? "__new" : l.sku_id ?? ""}
                    onChange={(e) =>
                      e.target.value === "__new"
                        ? update(i, { mode: "new" })
                        : update(i, { mode: "match", sku_id: e.target.value || null, sku_name: nameOf(e.target.value), confident: !!e.target.value })
                    }
                  >
                    {!l.sku_id && l.mode === "match" && <option value="">{t("chooseItem", L)}</option>}
                    {(l.sku_id || l.alternatives.length > 0) && (
                      <optgroup label={t("suggestions", L)}>
                        {l.sku_id && <option value={l.sku_id}>{l.sku_name}</option>}
                        {l.alternatives.map((a) => (
                          <option key={a.sku_id} value={a.sku_id}>
                            {a.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {(!isSale || l.mode === "new") && <option value="__new">{t("newItem", L)}</option>}
                    <optgroup label={t("allItems", L)}>
                      {result.catalog.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                  {l.include && l.mode === "match" && !l.sku_id && <p className="mt-2 text-xs text-warning-text">{t("pickOrNew", L)}</p>}
                  {l.mode === "new" && isSale && l.include && <p className="mt-2 text-xs text-critical">{t("saleNoNew", L)}</p>}
                  {l.mode === "new" && !isSale && (
                    <input value={l.new_name} onChange={(e) => update(i, { new_name: e.target.value })} placeholder={t("itemName", L)} className="mt-2 w-full rounded-xl border border-line bg-surface-2 px-3 py-2 text-sm outline-none" />
                  )}
                  <div className={cn("mt-2 grid gap-2 text-xs text-ink-3 [&_input]:min-w-0 [&_label]:min-w-0", isSale ? "grid-cols-[3.75rem_4.25rem]" : "grid-cols-[3.75rem_4.25rem_minmax(0,1fr)]")}>
                    <label>
                      {t("qtyPcs", L)}
                      <input inputMode="numeric" value={l.qty} onChange={(e) => update(i, { qty: Number(e.target.value.replace(/\D/g, "")) || 0 })} className="tabular mt-0.5 w-full rounded-lg border border-line bg-surface-2 px-2 py-1.5 text-ink outline-none" />
                    </label>
                    <label>
                      {t(isSale ? "pricePc" : "costPc", L)}
                      <input inputMode="decimal" value={l.unit_cost ?? ""} onChange={(e) => update(i, { unit_cost: e.target.value === "" ? null : Number(e.target.value) || 0 })} className="tabular mt-0.5 w-full rounded-lg border border-line bg-surface-2 px-2 py-1.5 text-ink outline-none" />
                    </label>
                    {!isSale && (
                      <label>
                        {t("expiry", L)}
                        <input type="date" value={l.expiry_date ?? ""} onChange={(e) => update(i, { expiry_date: e.target.value || null })} className="mt-0.5 w-full rounded-lg border border-line bg-surface-2 px-1 py-1.5 text-ink outline-none" />
                      </label>
                    )}
                  </div>
                  {[l.warning && !isSale ? l.warning : null, expiryBeforeBill ? t("expiryBeforeBill", L) : null, oversell ? t("moreThanStock", L, { n: Math.max(l.stock_now, 0) }) : null]
                    .filter(Boolean)
                    .map((w) => (
                      <p key={w} className="mt-2 flex items-start gap-1.5 rounded-lg bg-warning-soft px-2 py-1.5 text-xs text-ink">
                        <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0 text-[#b47b00]" /> {w}
                      </p>
                    ))}
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="sticky bottom-24 rounded-md dock p-3">
        <div className="mb-2 flex justify-between text-sm">
          <span className="text-ink-2">{included.length === 1 ? t("item", L) : t("items", L, { n: included.length })}</span>
          <span className="tabular font-semibold">
            {inr(total)}
            {result.bill_total ? <span className="font-normal text-ink-3">{t("billSays", L, { x: inr(result.bill_total) })}</span> : null}
          </span>
        </div>
        <div className="flex gap-2">
          <button className={btn.primary + " flex-1"} disabled={busy || saleBlocked || included.length === 0 || included.some((l) => l.mode === "match" && !l.sku_id)} onClick={commit}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t(isSale ? "removeFromStock" : "addToStock", L)}
          </button>
          <button className={btn.secondary} onClick={() => setResult(null)} aria-label={t("retake", L)}>
            <RotateCcw className="h-4 w-4" />
          </button>
        </div>
        {error && <p className="mt-2 text-sm text-critical">{error}</p>}
      </div>
    </div>
  );
}
