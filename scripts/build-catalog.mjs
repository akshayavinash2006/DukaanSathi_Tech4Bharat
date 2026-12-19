#!/usr/bin/env node
// Builds data/catalog-master.ts, the browsable master catalog of Indian kirana items.
//
// Sources (downloaded into data/sources/, which is git-ignored):
//   data/sources/bigBasketProducts.csv  BigBasket product list (~27.5k rows: name, brand, category, MRP).
//   data/sources/off/*.json             Open Food Facts India products (barcode, name, brand, pack size), ODbL.
//
// BigBasket is the backbone (categories and prices). Open Food Facts adds barcodes and real pack sizes where
// a match is unambiguous, plus packaged-food items BigBasket lacks (those have no known price: mrp 0).
//
// Run: node scripts/build-catalog.mjs
// Ids are derived from the data, so re-running on the same sources gives the same ids. Never rename an id
// once shipped: orders, stock batches and aliases point at it.

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SRC = path.join(ROOT, "data/sources");
const OUT = path.join(ROOT, "data/catalog-master.ts");

// ---------- helpers ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

const clean = (s) => String(s ?? "").replace(/[`]/g, "'").replace(/\$\{/g, "$ {").replace(/\s+/g, " ").trim();
const norm = (s) => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const brandKey = (s) => norm(String(s).replace(/^xx:/, "")).replace(/\b(ltd|limited|pvt|private|india|foods?|products?|co|company)\b/g, "").replace(/\s+/g, "").replace(/s$/, "");
const slug = (s) => norm(s).replace(/ /g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
const STOP = new Set(["and", "with", "the", "of", "for", "in", "a", "pack", "pouch", "bottle", "jar", "box", "pc", "pcs", "g", "gm", "kg", "ml", "l", "ltr"]);
const SIZE_RE = /\b(\d+(?:\.\d+)?)\s?(kg|kgs|g|gm|gms|gram|grams|ml|l|ltr|litre|liter|pcs|pc|n|tabs?|sachets?)\b/i;
const tokens = (s) => new Set(norm(s).split(" ").filter((w) => w && !STOP.has(w) && !/^\d+(\.\d+)?$/.test(w)));
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}
/** "500 g" → grams-ish number for ordering pack sizes; null if unknown. */
function sizeValue(q) {
  const m = String(q).match(/(\d+(?:\.\d+)?)\s?(kg|g|gm|gms|ml|l|ltr|litre|cl)\b/i);
  if (!m) return null;
  const v = Number(m[1]);
  const u = m[2].toLowerCase();
  return u === "kg" || u === "l" || u === "ltr" || u === "litre" ? v * 1000 : u === "cl" ? v * 10 : v;
}
function prettySize(q) {
  const m = String(q).match(SIZE_RE);
  if (!m) return null;
  let u = m[2].toLowerCase();
  u = { kgs: "kg", gm: "g", gms: "g", gram: "g", grams: "g", ltr: "L", litre: "L", liter: "L", l: "L", pc: "pcs", n: "pcs", tab: "tabs", sachet: "sachets" }[u] ?? u;
  return `${Number(m[1])}${u === "pcs" || u === "tabs" || u === "sachets" ? " " : ""}${u}`;
}

// ---------- category mapping (BigBasket category | sub-category → our Category) ----------
const MAP = {
  "Foodgrains, Oil & Masala|Atta, Flours & Sooji": ["staples", "Atta & flours"],
  "Foodgrains, Oil & Masala|Dals & Pulses": ["staples", "Dals & pulses"],
  "Foodgrains, Oil & Masala|Rice & Rice Products": ["staples", "Rice"],
  "Foodgrains, Oil & Masala|Salt, Sugar & Jaggery": ["staples", "Salt, sugar & jaggery"],
  "Foodgrains, Oil & Masala|Edible Oils & Ghee": ["oil_ghee", "Oils & ghee"],
  "Foodgrains, Oil & Masala|Masalas & Spices": ["spices", "Masalas & spices"],
  "Foodgrains, Oil & Masala|Dry Fruits": ["sweets_dryfruits", "Dry fruits"],
  "Snacks & Branded Foods|Indian Mithai": ["sweets_dryfruits", "Mithai"],
  "Bakery, Cakes & Dairy|Dairy": ["dairy", "Dairy"],
  "Eggs, Meat & Fish|Eggs": ["dairy", "Eggs"],
  "Bakery, Cakes & Dairy|Breads & Buns": ["bakery", "Bread & buns"],
  "Bakery, Cakes & Dairy|Cookies, Rusk & Khari": ["bakery", "Rusk & khari"],
  "Bakery, Cakes & Dairy|Bakery Snacks": ["bakery", "Bakery snacks"],
  "Snacks & Branded Foods|Biscuits & Cookies": ["snacks", "Biscuits"],
  "Snacks & Branded Foods|Chocolates & Candies": ["snacks", "Chocolates & candies"],
  "Snacks & Branded Foods|Snacks & Namkeen": ["snacks", "Chips & namkeen"],
  "Beverages|Tea": ["beverages", "Tea"],
  "Beverages|Coffee": ["beverages", "Coffee"],
  "Beverages|Energy & Soft Drinks": ["beverages", "Soft drinks"],
  "Beverages|Fruit Juices & Drinks": ["beverages", "Juices"],
  "Beverages|Health Drink, Supplement": ["beverages", "Health drinks"],
  "Beverages|Water": ["beverages", "Water"],
  "Snacks & Branded Foods|Noodle, Pasta, Vermicelli": ["instant_food", "Noodles & vermicelli"],
  "Snacks & Branded Foods|Ready To Cook & Eat": ["instant_food", "Ready to cook"],
  "Snacks & Branded Foods|Breakfast Cereals": ["instant_food", "Breakfast cereals"],
  "Snacks & Branded Foods|Spreads, Sauces, Ketchup": ["instant_food", "Sauces & spreads"],
  "Snacks & Branded Foods|Pickles & Chutney": ["instant_food", "Pickles"],
  "Baby Care|Baby Food & Formula": ["instant_food", "Baby food"],
  "Beauty & Hygiene|Bath & Hand Wash": ["personal_care", "Soap & handwash"],
  "Beauty & Hygiene|Hair Care": ["personal_care", "Hair care"],
  "Beauty & Hygiene|Oral Care": ["personal_care", "Toothpaste & brush"],
  "Beauty & Hygiene|Feminine Hygiene": ["personal_care", "Sanitary pads"],
  "Beauty & Hygiene|Men's Grooming": ["personal_care", "Shaving"],
  "Beauty & Hygiene|Skin Care": ["personal_care", "Creams & skin care"],
  "Beauty & Hygiene|Health & Medicine": ["personal_care", "OTC & health"],
  "Beauty & Hygiene|Fragrances & Deos": ["personal_care", "Deos & talc"],
  "Baby Care|Diapers & Wipes": ["personal_care", "Diapers"],
  "Baby Care|Baby Bath & Hygiene": ["personal_care", "Baby care"],
  "Cleaning & Household|Detergents & Dishwash": ["home_care", "Detergent & dishwash"],
  "Cleaning & Household|All Purpose Cleaners": ["home_care", "Cleaners"],
  "Cleaning & Household|Fresheners & Repellents": ["home_care", "Repellents & fresheners"],
  "Cleaning & Household|Disposables, Garbage Bag": ["home_care", "Disposables"],
  "Cleaning & Household|Mops, Brushes & Scrubs": ["home_care", "Brushes & scrubs"],
  "Cleaning & Household|Pooja Needs": ["pooja", "Pooja items"],
  "Cleaning & Household|Party & Festive Needs": ["pooja", "Festive"],
};
// Per-subgroup cap so big premium aisles (skin care, deos) don't drown out what kiranas stock.
const CAP = 260;

// Indicative defaults for imported items (the forecaster learns real velocity from the shop's own data).
const DEFAULTS = {
  staples: { shelf: 180, vel: 0.3, case: 10 },
  oil_ghee: { shelf: 270, vel: 0.3, case: 12 },
  dairy: { shelf: 7, vel: 1, case: 12 },
  bakery: { shelf: 5, vel: 0.5, case: 10 },
  snacks: { shelf: 150, vel: 0.5, case: 24 },
  beverages: { shelf: 270, vel: 0.3, case: 24 },
  instant_food: { shelf: 270, vel: 0.3, case: 24 },
  spices: { shelf: 365, vel: 0.2, case: 20 },
  sweets_dryfruits: { shelf: 180, vel: 0.1, case: 10 },
  pooja: { shelf: 720, vel: 0.2, case: 24 },
  personal_care: { shelf: 720, vel: 0.15, case: 24 },
  home_care: { shelf: 720, vel: 0.2, case: 24 },
};
const SUB_SHELF = { "Rusk & khari": 120, "Bakery snacks": 60, Eggs: 14, Mithai: 30, "Baby food": 365 };

// BigBasket's own house labels: not something a kirana orders from a distributor.
const HOUSE = /^(bb|fresho|bb royal|bb popular|bb home|bb combo|bbstar|hoovu fresh|gourmet garden)\b/i;
const EXCLUDE_NAME = /\b(organic|combo|gift|hamper|assorted pack of|trial)\b|\+/i;

// ---------- load ----------
const bb = parseCsv(fs.readFileSync(path.join(SRC, "bigBasketProducts.csv"), "utf8"));
const off = [];
for (const f of fs.readdirSync(path.join(SRC, "off"))) {
  if (f.endsWith(".json")) off.push(...JSON.parse(fs.readFileSync(path.join(SRC, "off", f), "utf8")).hits);
}

// Core hand-written catalog (data/catalog.ts): parsed so we skip master rows that duplicate it.
const coreSrc = fs.readFileSync(path.join(ROOT, "data/catalog.ts"), "utf8");
const core = [...coreSrc.matchAll(/s\("([^"]+)", "([^"]+)", "([^"]+)", "(\w+)", "([^"]+)", ([\d.]+)/g)].map((m) => ({
  id: m[1], name: m[2], brand: m[3], mrp: Number(m[6]), toks: tokens(m[2]), bk: brandKey(m[3]),
}));

// ---------- BigBasket rows → candidates ----------
const brandRows = new Map();
for (const r of bb) brandRows.set(brandKey(r.brand), (brandRows.get(brandKey(r.brand)) ?? 0) + 1);

const offByBrand = new Map();
const offName = (x) => clean(x.product_name_en || x.product_name || "");
for (const x of off) {
  const name = offName(x);
  if (!name || !x.brands?.length || !x.quantity || !/^\d{8,14}$/.test(x.code)) continue;
  const bk = brandKey(x.brands[0]);
  if (!bk) continue;
  const item = { code: x.code, name, brand: clean(String(x.brands[0]).replace(/^xx:/, "")), qty: clean(x.quantity), scans: x.unique_scans_n ?? 0, toks: tokens(name), used: false };
  if (!offByBrand.has(bk)) offByBrand.set(bk, []);
  offByBrand.get(bk).push(item);
}

const families = new Map(); // brand+product → rows (different sizes of one product)
for (const r of bb) {
  const m = MAP[`${r.category}|${r.sub_category}`];
  if (!m) continue;
  const brand = clean(r.brand), product = clean(r.product);
  const mrp = Number(r.market_price), sale = Number(r.sale_price);
  if (!brand || !product || !(mrp > 0) || mrp > 1500) continue;
  if (HOUSE.test(brand) || EXCLUDE_NAME.test(product)) continue;
  const key = `${brandKey(brand)}|${norm(product)}`;
  if (!families.has(key)) families.set(key, { brand, product, cat: m[0], sub: m[1], type: clean(r.type), rating: Number(r.rating) || 0, rows: [] });
  const fam = families.get(key);
  if (!fam.rows.some((x) => x.mrp === mrp)) fam.rows.push({ mrp, sale: sale > 0 ? sale : mrp });
}

const items = [];
for (const fam of families.values()) {
  fam.rows.sort((a, b) => a.mrp - b.mrp);
  const bk = brandKey(fam.brand);
  // Open Food Facts matches for this product (same brand, similar name).
  const ftoks = tokens(fam.product);
  const cands = (offByBrand.get(bk) ?? []).map((o) => ({ o, s: jaccard(ftoks, o.toks) })).filter((c) => c.s >= 0.6);
  // Attach a barcode only where it is unambiguous: the BigBasket name states a size and exactly one
  // Indian-barcode OFF product of that brand has the same name and size. Guessing a size from price is
  // not safe (a wrong barcode is worse than none), so other rows keep the "₹N pack" label.
  fam.rows.forEach((row) => {
    const nameSize = prettySize(fam.product);
    const sv = nameSize ? sizeValue(nameSize) : null;
    const same = sv === null ? [] : cands.filter((c) => c.o.code.startsWith("890") && sizeValue(c.o.qty) === sv);
    const o = same.length === 1 && fam.rows.length === 1 ? same[0].o : null;
    if (o) o.used = true;
    for (const c of same) c.o.used = true; // same product and size: don't list it again as an OFF-only row
    const pack = nameSize || `₹${Math.round(row.mrp)} pack`;
    const display = norm(fam.product).startsWith(norm(fam.brand)) ? fam.product : `${fam.brand} ${fam.product}`;
    const name = display;
    items.push({
      brand: fam.brand, name, cat: fam.cat, sub: fam.sub, pack, mrp: row.mrp, barcode: o?.code ?? null,
      tags: [fam.type, fam.sub].filter(Boolean),
      score: Math.log1p(brandRows.get(bk) ?? 0) + (o ? 2 : cands.length ? 1 : 0) + (row.mrp <= 300 ? 1 : 0) + fam.rating / 5,
    });
  });
}

// Brand → dominant category, for Open Food Facts products BigBasket doesn't list.
const brandCat = new Map();
for (const it of items) {
  const bk = brandKey(it.brand);
  if (!brandCat.has(bk)) brandCat.set(bk, new Map());
  const m = brandCat.get(bk);
  const k = `${it.cat}|${it.sub}`;
  m.set(k, (m.get(k) ?? 0) + 1);
}
const offSeen = new Set();
for (const [bk, list] of offByBrand) {
  const m = brandCat.get(bk);
  if (!m) continue;
  const total = [...m.values()].reduce((a, b) => a + b, 0);
  const [top, n] = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
  if (total < 5 || n / total < 0.8) continue; // small or multi-aisle brand: can't guess the category
  const [cat, sub] = top.split("|");
  for (const o of list) {
    if (o.used || !o.code.startsWith("890")) continue;
    const size = prettySize(o.qty);
    if (!size) continue;
    const display = norm(o.name).includes(norm(o.brand)) ? o.name : `${o.brand} ${o.name}`;
    const key = `${norm(display)}|${size}`;
    if (offSeen.has(key) || display.length < 4) continue;
    offSeen.add(key);
    items.push({
      brand: o.brand, name: /\d/.test(o.name) ? display : `${display} ${size}`, cat, sub, pack: size, mrp: 0, barcode: o.code,
      tags: [sub], score: Math.log1p(brandRows.get(bk) ?? 0) + 0.5 + Math.min(o.scans, 20) / 10,
    });
  }
}

// Drop rows that duplicate the hand-written core catalog.
const isCoreDup = (it) => core.some((c) => c.bk === brandKey(it.brand) && jaccard(c.toks, tokens(it.name)) >= 0.6 && (!it.mrp || Math.abs(it.mrp - c.mrp) / c.mrp <= 0.15));

// Rank, cap per sub-group, assign stable ids.
const groups = new Map();
for (const it of items) {
  if (isCoreDup(it)) continue;
  const k = `${it.cat}|${it.sub}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(it);
}
const out = [];
const ids = new Set(core.map((c) => c.id));
for (const list of groups.values()) {
  list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  for (const it of list.slice(0, CAP)) {
    const base = norm(it.name).startsWith(norm(it.brand)) ? it.name : `${it.brand} ${it.name}`;
    const packSlug = slug(it.pack.replace("₹", "rs"));
    const nameSlug = slug(base).slice(0, 60).replace(/-$/, "");
    let id = `m-${nameSlug.endsWith(packSlug) ? nameSlug : `${nameSlug}-${packSlug}`}`.slice(0, 76).replace(/-+/g, "-").replace(/-$/, "");
    for (let n = 2; ids.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
    ids.add(id);
    const d = DEFAULTS[it.cat];
    out.push({
      id,
      name: it.name.slice(0, 110),
      brand: it.brand.slice(0, 60),
      category: it.cat,
      sub: it.sub,
      pack: it.pack,
      mrp: Math.round(it.mrp * 100) / 100,
      // Typical kirana margin on MRP; replaced by the shop's own bill price after the first purchase.
      cost: Math.round(it.mrp * 0.88 * 100) / 100,
      case_qty: d.case,
      shelf_life_days: SUB_SHELF[it.sub] ?? d.shelf,
      base_velocity: d.vel,
      barcode: it.barcode,
      tags: [...new Set(it.tags.map((t) => t.toLowerCase()))],
      rank: Math.round(it.score * 100) / 100,
    });
  }
}
out.sort((a, b) => a.category.localeCompare(b.category) || a.sub.localeCompare(b.sub) || b.rank - a.rank);

// ---------- write ----------
const json = JSON.stringify(out);
if (json.includes("`") || json.includes("${")) throw new Error("unsafe characters in catalog JSON");
const header = `// GENERATED by scripts/build-catalog.mjs. Do not edit by hand; re-run the script instead.
// Sources: BigBasket product list (categories, MRP) and Open Food Facts India (barcodes, pack sizes;
// © Open Food Facts contributors, ODbL 1.0, https://world.openfoodfacts.org). ${out.length} items.
// Server-only: import through lib/catalog.ts, never from a client component.
import type { MasterRow } from "@/lib/catalog-types";

export const MASTER_CATALOG: MasterRow[] = JSON.parse(String.raw\`${json}\`);
`;
fs.writeFileSync(OUT, header);

const byCat = {};
for (const r of out) byCat[r.category] = (byCat[r.category] ?? 0) + 1;
console.log(`wrote ${out.length} items (${(header.length / 1024 / 1024).toFixed(2)} MB) to ${path.relative(ROOT, OUT)}`);
console.log(byCat);
console.log("with barcode:", out.filter((r) => r.barcode).length, "· real pack size:", out.filter((r) => !r.pack.startsWith("₹")).length, "· no price (OFF only):", out.filter((r) => !r.mrp).length);
