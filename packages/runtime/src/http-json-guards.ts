/** JSON-body narrowing guards shared by the HTTP route handlers. */

/** Plain-object narrow for parsed JSON bodies — a guard, not a cast. */
export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** string→string map narrow for `meta`. */
export function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isJsonRecord(value) && Object.values(value).every(v => typeof v === "string")
  )
}
