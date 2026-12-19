import type { CreditEntry } from "./types";

// Khata (customer credit) helpers. Pure functions: the ledger itself is append-only
// CreditEntry rows (+ given, − repaid), and everything here is derived from it.

/** "  Ramesh   JI " and "ramesh ji" are the same customer. */
export function customerKey(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Tidy what the owner typed for storage: trimmed, single spaces, at most 60 characters. */
export function cleanCustomerName(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ").slice(0, 60);
}

export interface KhataCustomer {
  key: string;
  /** The spelling used the first time this customer was written down. */
  customer: string;
  /** What they owe now: given − repaid. Negative means the shop owes them (advance). */
  balance: number;
  given: number;
  repaid: number;
  entries: number;
  last_ts: string;
}

/** Each customer's balance, case-insensitive on the name. Biggest balance first. */
export function khataBalances(entries: CreditEntry[]): KhataCustomer[] {
  const sorted = [...entries].sort((a, b) => a.ts.localeCompare(b.ts));
  const by = new Map<string, KhataCustomer>();
  for (const e of sorted) {
    const key = customerKey(e.customer);
    if (!key) continue;
    let c = by.get(key);
    if (!c) {
      c = { key, customer: cleanCustomerName(e.customer), balance: 0, given: 0, repaid: 0, entries: 0, last_ts: e.ts };
      by.set(key, c);
    }
    c.balance += e.amount;
    if (e.amount >= 0) c.given += e.amount;
    else c.repaid -= e.amount;
    c.entries += 1;
    if (e.ts > c.last_ts) c.last_ts = e.ts;
  }
  return [...by.values()]
    .map((c) => ({ ...c, balance: Math.round(c.balance), given: Math.round(c.given), repaid: Math.round(c.repaid) }))
    .sort((a, b) => b.balance - a.balance || b.last_ts.localeCompare(a.last_ts));
}

/**
 * The name to store for a new entry: an existing customer's spelling when the names match
 * ignoring case and spacing, otherwise the cleaned-up name as typed.
 */
export function canonicalCustomer(name: string, known: Map<string, string>): string {
  const clean = cleanCustomerName(name);
  return known.get(customerKey(clean)) ?? clean;
}

/** key → display name, from the existing ledger (first spelling wins). */
export function knownCustomers(entries: CreditEntry[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of [...entries].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const k = customerKey(e.customer);
    if (k && !m.has(k)) m.set(k, cleanCustomerName(e.customer));
  }
  return m;
}

/**
 * Find customers by a name the owner said: exact match (any case) first, else names that
 * contain it or start with it. Used by the chat tool, so "ramesh" finds "Ramesh Kumar".
 */
export function findCustomers(balances: KhataCustomer[], query: string): KhataCustomer[] {
  const q = customerKey(query);
  if (!q) return [];
  const exact = balances.filter((c) => c.key === q);
  if (exact.length) return exact;
  const words = q.split(" ");
  return balances.filter((c) => c.key.includes(q) || words.every((w) => c.key.split(" ").some((cw) => cw.startsWith(w))));
}

export type CustomerResolution =
  | { status: "known"; customer: string }
  | { status: "matched"; customer: string; said: string }
  | { status: "ambiguous"; said: string; candidates: KhataCustomer[] }
  | { status: "new"; customer: string };

/**
 * Which khata customer a name the owner said refers to, before writing an entry. Owners say
 * "Ramesh ne 200 diye" for "Ramesh (Flat 302)", so a partial name that fits exactly one
 * customer is that customer; one that fits several must be asked about, not guessed.
 */
export function resolveCustomer(balances: KhataCustomer[], said: string): CustomerResolution {
  const clean = cleanCustomerName(said);
  const found = findCustomers(balances, clean);
  const exact = found.find((c) => c.key === customerKey(clean));
  if (exact) return { status: "known", customer: exact.customer };
  if (found.length === 1) return { status: "matched", customer: found[0].customer, said: clean };
  if (found.length > 1) return { status: "ambiguous", said: clean, candidates: found };
  return { status: "new", customer: clean };
}
