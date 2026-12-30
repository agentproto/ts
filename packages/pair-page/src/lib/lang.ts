/**
 * Which language the pair page speaks. The page is a tiny static bundle with
 * no i18n framework: French when Telegram's user language or the browser's
 * preferred language asks for it, English for everything else (the default).
 */

export type Lang = "en" | "fr"

export interface LanguageSources {
  /** `navigator.language` */
  language?: string | null
  /** `navigator.languages`, in the visitor's order of preference */
  languages?: readonly string[] | null
}

function baseTag(tag: unknown): string {
  if (typeof tag !== "string") return ""
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? ""
}

/**
 * Resolve the page language from the visitor's environment. `telegramLanguage`
 * (the Telegram account's `language_code`) comes first when known, then the
 * browser's preferred languages; the first supported one wins and anything
 * else falls back to English. Missing navigator/language info → English.
 */
export function detectLang(
  nav?: LanguageSources | null,
  telegramLanguage?: string | null,
): Lang {
  const candidates: readonly unknown[] = [telegramLanguage, ...(nav?.languages ?? []), nav?.language]
  for (const candidate of candidates) {
    const base = baseTag(candidate)
    if (base === "fr") return "fr"
    if (base === "en") return "en"
  }
  return "en"
}

/** `detectLang` against the page's real `navigator` (absent outside a browser). */
export function currentLang(telegramLanguage?: string | null): Lang {
  const nav = typeof navigator === "undefined" ? null : navigator
  return detectLang(nav, telegramLanguage)
}
