import type { Sku } from "./types";

/** One row of the generated master catalog (data/catalog-master.ts). */
export interface MasterRow extends Omit<Sku, "shop_id" | "aliases"> {
  /** Finer aisle within the category, e.g. "Dals & pulses". Used for filter chips in the picker. */
  sub: string;
  /** EAN/GTIN where Open Food Facts had it. */
  barcode: string | null;
  /** Extra search words (BigBasket product type, aisle). */
  tags: string[];
  /** Popularity score: higher shows first. */
  rank: number;
}
