/**
 * Digests for the decision record (AIP-65 section 5: `spec.digest`,
 * `inputDigest`). Pure: the hash function is injected so this file, and
 * everything in `./core`, carries no `node:` import. A server passes a SHA-256,
 * a page passes `crypto.subtle` wrapped or the default below.
 */

/** Deterministic JSON: object keys sorted at every level, `undefined` dropped. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`
}

/** A synchronous string hasher (hex out). */
export type Hasher = (text: string) => string

/** Non-cryptographic 64-bit FNV-1a, hex. Only a default so the core works with
 *  no setup: inject a real hash wherever a digest has to resist collisions. */
export const fnv1aHasher: Hasher = text => {
  let h1 = 0x811c9dc5
  let h2 = 0xc9dc5118
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0
  }
  return `fnv1a:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`
}

/** Digest of a value: the injected hasher over its stable serialisation. */
export function digestOf(value: unknown, hasher: Hasher = fnv1aHasher): string {
  return hasher(stableStringify(value))
}
