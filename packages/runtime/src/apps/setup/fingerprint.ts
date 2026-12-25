import { createHash } from "node:crypto"

/** Stable JSON: object keys sorted, so key order never changes a fingerprint. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o)
      .filter(k => o[k] !== undefined)
      .sort()
      .map(k => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** Stable hash of a step's whole definition (AIP-53 `fingerprint`). */
export function stepFingerprint(step: unknown): string {
  return createHash("sha256").update(canonical(step)).digest("hex").slice(0, 16)
}
