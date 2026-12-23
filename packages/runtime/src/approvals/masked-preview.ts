/**
 * The one masked copy of a call's arguments, for anything a person reads:
 * values under a sensitive-looking key are masked, long strings are cut,
 * depth and width are bounded.
 */

export const PREVIEW_MAX_STRING = 500
export const PREVIEW_MAX_DEPTH = 6
export const PREVIEW_MAX_ITEMS = 50
export const REDACTED = "[redacted]"
const SENSITIVE_KEY = /secret|token|passw|authorization|api[-_]?key|credential|cookie|private[-_]?key|signature|bearer/i

export const isSensitiveKey = (key: string): boolean => SENSITIVE_KEY.test(key)

/** A JSON-safe copy of `value`: masked, cut and bounded. */
export function maskedPreview(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value
  if (typeof value === "string") {
    return value.length > PREVIEW_MAX_STRING ? `${value.slice(0, PREVIEW_MAX_STRING)}... (${value.length} chars)` : value
  }
  if (value === undefined) return null
  if (typeof value !== "object") return String(value)
  if (depth >= PREVIEW_MAX_DEPTH) return "[nested]"
  if (Array.isArray(value)) return value.slice(0, PREVIEW_MAX_ITEMS).map(v => maskedPreview(v, depth + 1))
  // `fromEntries` defines own properties, so an argument named `__proto__` is kept as data.
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, PREVIEW_MAX_ITEMS)
      .map(([k, v]) => [k, isSensitiveKey(k) ? REDACTED : maskedPreview(v, depth + 1)]),
  )
}
