import "server-only";
import { CATALOG } from "@/data/catalog";
import { MASTER_CATALOG } from "@/data/catalog-master";
import type { MasterRow } from "./catalog-types";
import type { Category, Sku } from "./types";

// The browsable master catalog (~8k Indian kirana items) next to the 70 hand-written core items.
//
// Only the items a shop has touched (bought, ordered, counted, aliased) enter its snapshot, so prompts,
// the bill matcher and the planner stay small. Everything else is looked up here on demand.

const CORE_IDS = new Set(CATALOG.map((s) => s.id));

let master: Map<string, Sku> | null = null;
function masterMap(): Map<string, Sku> {
  if (!master) {
    master = new Map();
    for (const r of MASTER_CATALOG) {
      const { sub: _sub, barcode: _b, tags: _t, rank: _r, ...sku } = r;
      master.set(r.id, { ...sku, aliases: [] });
    }
  }
  return master;
}

/** A master-catalog item by id (not core, not custom). */
export function masterSku(id: string): Sku | undefined {
  return masterMap().get(id);
}

/** Any catalog item by id: core first, then master. Custom (shop) items are not included. */
export function catalogSku(id: string): Sku | undefined {
  return CORE_IDS.has(id) ? CATALOG.find((s) => s.id === id) : masterSku(id);
}

/**
 * The items a shop works with: all core items, its custom items, and the master items whose ids it has
 * touched (stock batches, events, orders, learned aliases).
 */
export function knownSkus(custom: Sku[], touchedIds: Iterable<string>): Sku[] {
  const out: Sku[] = [...CATALOG, ...custom];
  const seen = new Set(out.map((s) => s.id));
  for (const id of touchedIds) {
    if (seen.has(id)) continue;
    const sku = masterSku(id);
    if (sku) {
      out.push(sku);
      seen.add(id);
    }
  }
  return out;
}

/** Returns `skus` plus any master items among `ids` that it doesn't already hold. */
export function withCatalogItems(skus: Map<string, Sku>, ids: Iterable<string>): Map<string, Sku> {
  let out = skus;
  for (const id of ids) {
    if (out.has(id)) continue;
    const sku = masterSku(id);
    if (!sku) continue;
    if (out === skus) out = new Map(skus);
    out.set(id, sku);
  }
  return out;
}

// ---------- search ----------

export interface CatalogHit {
  id: string;
  name: string;
  brand: string;
  category: Category;
  sub: string;
  pack: string;
  mrp: number;
  /** Typical cost to the shop; 0 when no price is known (some Open Food Facts items). */
  cost: number;
  case_qty: number;
  custom?: boolean;
}

interface Indexed {
  hit: CatalogHit;
  /** Every searchable word: name, brand, aisle, product type, aliases. */
  words: string[];
  /** Words of the item's name, and of its aisle (or, for core items, its local-name aliases). */
  nameWords: string[];
  aisleWords: string[];
  name: string;
  rank: number;
}

const words = (s: string) => norm(s).split(" ").filter(Boolean);

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9ऀ-ൿ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Everyday words owners type, mapped to the English words the catalog uses.
const SYNONYMS: Record<string, string[]> = {
  chawal: ["rice"],
  akki: ["rice"],
  arisi: ["rice"],
  aata: ["atta"],
  gehu: ["wheat", "atta"],
  dal: ["dal", "pulses"],
  daal: ["dal"],
  bele: ["dal"],
  paruppu: ["dal"],
  tel: ["oil"],
  enne: ["oil"],
  ennai: ["oil"],
  namak: ["salt"],
  uppu: ["salt"],
  cheeni: ["sugar"],
  chini: ["sugar"],
  shakkar: ["sugar"],
  sakkare: ["sugar"],
  gud: ["jaggery"],
  bella: ["jaggery"],
  doodh: ["milk"],
  haalu: ["milk"],
  paal: ["milk"],
  dahi: ["curd"],
  mosaru: ["curd"],
  makhan: ["butter"],
  ghee: ["ghee"],
  tuppa: ["ghee"],
  nei: ["ghee"],
  chai: ["tea"],
  patti: ["tea"],
  kaapi: ["coffee"],
  sabun: ["soap"],
  manjan: ["toothpaste"],
  paste: ["toothpaste"],
  machis: ["match"],
  agarbatti: ["agarbatti", "incense"],
  kapoor: ["camphor"],
  mirchi: ["chilli"],
  haldi: ["turmeric"],
  jeera: ["cumin", "jeera"],
  dhania: ["coriander"],
  biskut: ["biscuit"],
  namkeen: ["namkeen", "snacks"],
  chips: ["chips"],
  washing: ["detergent"],
  bartan: ["dishwash"],
  sooji: ["rava", "sooji"],
  suji: ["rava", "sooji"],
  maida: ["maida", "flour"],
  besan: ["besan", "gram"],
};

let index: Indexed[] | null = null;
function buildIndex(): Indexed[] {
  if (index) return index;
  const rows: Indexed[] = [];
  for (const s of CATALOG) {
    const hit: CatalogHit = {
      id: s.id,
      name: s.name,
      brand: s.brand,
      category: s.category,
      sub: "",
      pack: s.pack,
      mrp: s.mrp,
      cost: s.cost,
      case_qty: s.case_qty,
    };
    rows.push({ hit, words: words([s.name, s.brand, ...s.aliases].join(" ")), nameWords: words(s.name), aisleWords: words(s.aliases.join(" ")), name: norm(s.name), rank: 12 });
  }
  for (const r of MASTER_CATALOG as MasterRow[]) {
    const hit: CatalogHit = {
      id: r.id,
      name: r.name,
      brand: r.brand,
      category: r.category,
      sub: r.sub,
      pack: r.pack,
      mrp: r.mrp,
      cost: r.cost,
      case_qty: r.case_qty,
    };
    rows.push({ hit, words: words([r.name, r.brand, r.sub, ...r.tags].join(" ")), nameWords: words(r.name), aisleWords: words(r.sub), name: norm(r.name), rank: r.rank });
  }
  index = rows;
  return rows;
}

/**
 * How well one typed word fits an item: -1 if it doesn't match at all. Matching the aisle ("Rice")
 * beats matching the name ("Rice Bran Oil"), which beats matching only the brand or product type.
 */
function termScore(row: Indexed, term: string): number {
  const alts = [term, ...(SYNONYMS[term] ?? [])];
  const hits = (ws: string[]) => alts.some((t) => ws.some((w) => w.startsWith(t)));
  if (hits(row.aisleWords)) return 4;
  if (hits(row.nameWords)) return 3;
  return hits(row.words) ? 1 : -1;
}

export interface SearchOptions {
  q?: string;
  category?: Category;
  sub?: string;
  limit?: number;
  offset?: number;
  /** The shop's own custom items, searched alongside the catalog. */
  custom?: Sku[];
  /** Ids to show first when there is no query (the shop's own items, recent orders). */
  boost?: Set<string>;
}

/** Word-prefix search over core + master + the shop's custom items. Every typed word must match. */
export function searchCatalog(opts: SearchOptions): {
  items: CatalogHit[];
  total: number;
} {
  const terms = norm(opts.q ?? "")
    .split(" ")
    .filter(Boolean)
    .slice(0, 6);
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 60);
  const offset = Math.max(opts.offset ?? 0, 0);
  const boost = opts.boost ?? new Set<string>();
  const customRows: Indexed[] = (opts.custom ?? []).map((s) => ({
    hit: {
      id: s.id,
      name: s.name,
      brand: s.brand,
      category: s.category,
      sub: "",
      pack: s.pack,
      mrp: s.mrp,
      cost: s.cost,
      case_qty: s.case_qty,
      custom: true,
    },
    words: words([s.name, s.brand, ...s.aliases].join(" ")),
    nameWords: words(s.name),
    aisleWords: words(s.aliases.join(" ")),
    name: norm(s.name),
    rank: 12,
  }));
  const scored: { row: Indexed; score: number }[] = [];
  const phrase = terms.join(" ");
  for (const row of [...customRows, ...buildIndex()]) {
    if (opts.category && row.hit.category !== opts.category) continue;
    if (opts.sub && row.hit.sub !== opts.sub) continue;
    let fit = 0;
    let missed = false;
    for (const t of terms) {
      const sc = termScore(row, t);
      if (sc < 0) {
        missed = true;
        break;
      }
      fit += sc;
    }
    if (missed) continue;
    // Relevance first, popularity second: rank is a 0..~12 popularity score.
    let score = fit * 4 + row.rank + (boost.has(row.hit.id) ? 20 : 0);
    if (phrase && row.name.startsWith(phrase)) score += 6;
    else if (phrase && row.name.includes(phrase)) score += 3;
    if (terms.length && norm(row.hit.brand).startsWith(terms[0])) score += 2;
    scored.push({ row, score });
  }
  scored.sort((a, b) => b.score - a.score || a.row.hit.name.localeCompare(b.row.hit.name));
  return {
    items: scored.slice(offset, offset + limit).map((s) => s.row.hit),
    total: scored.length,
  };
}

/** Aisles per category with item counts, for the picker's filter chips. */
export function catalogAisles(): {
  category: Category;
  subs: { sub: string; count: number }[];
}[] {
  const m = new Map<Category, Map<string, number>>();
  for (const r of MASTER_CATALOG) {
    if (!m.has(r.category)) m.set(r.category, new Map());
    const subs = m.get(r.category)!;
    subs.set(r.sub, (subs.get(r.sub) ?? 0) + 1);
  }
  return [...m.entries()].map(([category, subs]) => ({
    category,
    subs: [...subs.entries()].sort((a, b) => b[1] - a[1]).map(([sub, count]) => ({ sub, count })),
  }));
}
