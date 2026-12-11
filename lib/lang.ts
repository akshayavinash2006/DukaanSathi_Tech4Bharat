import type { Lang } from "./types";

// The five languages owners can use, for the UI, typed replies and voice. Safe to import from
// client components. Keep in step with `Lang` in lib/types.ts and migration 0011's check.

export const LANGS = ["en", "hi", "kn", "ta", "te"] as const satisfies readonly Lang[];

/** Each language in its own script, for pickers. */
export const LANG_LABEL: Record<Lang, string> = {
  en: "English",
  hi: "हिन्दी / Hinglish",
  kn: "ಕನ್ನಡ",
  ta: "தமிழ்",
  te: "తెలుగు",
};

/** English names, for prompts to the model. */
export const LANG_NAME: Record<Lang, string> = { en: "English", hi: "Hindi", kn: "Kannada", ta: "Tamil", te: "Telugu" };

export function isLang(v: unknown): v is Lang {
  return typeof v === "string" && (LANGS as readonly string[]).includes(v);
}

/** BCP-47 locale for dates and numbers. */
export function locale(l: Lang): string {
  return `${l}-IN`;
}

/** Picks the text for a language, falling back to English when a translation is missing. */
export function pick(l: Lang, texts: { en: string } & Partial<Record<Lang, string>>): string {
  return texts[l] ?? texts.en;
}
