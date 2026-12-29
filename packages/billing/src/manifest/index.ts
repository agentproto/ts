/**
 * BILLING.md parser and manifest-to-handle constructor (AIP-74).
 *
 * `parseBillingManifest` reads the file and checks its SHAPE with the zod
 * schema derived from `BILLING.schema.json`. `billingFromManifest` then runs
 * `defineBillingManifest`, which checks the cross-reference rules and derives
 * the rates and edges, so the file and the TypeScript path end in the same
 * validators (BILL-PARSE).
 *
 * E4: `anchor.creditsPerUnit` and every `fx.<currency>` literal are read as
 * YAML scalar source text, never as JavaScript numbers, so a rate with more
 * than ~17 significant digits stays exact. gray-matter parses them to floats,
 * so the raw scalar text is re-extracted from the frontmatter and the parsed
 * values are replaced with it before the schema runs.
 */
import { isScalar, parseDocument } from "yaml"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { fromFrontmatter } from "@agentproto/manifest/from-frontmatter"
import { billingFrontmatterSchema, type BillingFrontmatter } from "../schema.js"
import {
  defineBillingManifest,
  type BillingHandle,
  type DefineBillingManifestOptions,
} from "../define-billing-manifest.js"

export { billingFrontmatterSchema, type BillingFrontmatter }

export interface BillingManifest {
  frontmatter: BillingFrontmatter
  body: string
}

/** Strip surrounding single or double quotes from a YAML scalar. */
function unquote(s: string): string {
  // Drop a trailing comment first (a quoted scalar may be followed by one),
  // then strip surrounding quotes if present.
  s = s.trim().replace(/\s+#.*$/, "").trim()
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    const inner = s.slice(1, -1)
    return s[0] === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner.replace(/''/g, "'")
  }
  return s
}

/** Key text: quoted ("EUR" / 'EUR') or bare. */
function keyText(s: string): string { return unquote(s.trim()) }

/** Split a flow mapping body on top-level commas (quote-aware). */
function flowPairs(body: string): [string, string][] {
  const pairs: [string, string][] = []
  let cur = "", q: string | null = null
  const push = () => { const i = cur.indexOf(":"); if (i >= 0) pairs.push([keyText(cur.slice(0, i)), unquote(cur.slice(i + 1))]); cur = "" }
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!
    if (q) { cur += c; if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === ",") { push(); continue }
    cur += c
  }
  if (cur.trim()) push()
  return pairs
}

interface RawScalars { creditsPerUnit?: string; fx: Record<string, string> }

/**
 * Extract rate scalar source text. Handles flow (single- and multi-line) and
 * block mappings, quoted keys/values, and ` # comments`. Exponent literals
 * are returned verbatim so the schema rejects them (decimal text only).
 */
function rawScalars(frontmatter: string): RawScalars {
  const out: RawScalars = { fx: {} }
  // Flow mappings, possibly spanning lines: `fx: { ... }` / `anchor: { ... }`.
  for (const m of frontmatter.matchAll(/^(anchor|fx)\s*:\s*\{([\s\S]*?)\}/gm)) {
    // Strip comments inside the flow body (per line, outside quotes is approximated by line strip when no quote precedes #).
    const body = m[2]!.split("\n").map(l => { const idx = l.indexOf(" #"); return idx >= 0 && !/["']/.test(l.slice(0, idx)) ? l.slice(0, idx) : l }).join("\n")
    for (const [k, v] of flowPairs(body)) {
      if (m[1] === "anchor" && k === "creditsPerUnit") out.creditsPerUnit = v.replace(/\s+#.*$/, "").trim()
      else if (m[1] === "fx") out.fx[k] = v.replace(/\s+#.*$/, "").trim()
    }
  }
  if (out.creditsPerUnit !== undefined && Object.keys(out.fx).length) return out
  // Block style: indented `key: value` under a top-level anchor:/fx: key.
  let block: "anchor" | "fx" | null = null
  for (const raw of frontmatter.split("\n")) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (!/^\s/.test(raw)) {
      const top = /^["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*:/.exec(trimmed)
      block = top?.[1] === "anchor" ? "anchor" : top?.[1] === "fx" ? "fx" : null
      continue
    }
    if (!block) continue
    const kv = /^(["']?[^:\s#"'][^:]*?["']?)\s*:\s*(.+)$/.exec(trimmed)
    if (!kv) continue
    const key = keyText(kv[1]!), value = unquote(kv[2]!)
    if (block === "anchor" && key === "creditsPerUnit" && out.creditsPerUnit === undefined) out.creditsPerUnit = value
    else if (block === "fx" && !(key in out.fx)) out.fx[key] = value
  }
  return out
}

export function parseBillingManifest(source: string): BillingManifest {
  const parsed = readFrontMatter(source)
  if (Object.keys(parsed.data).length === 0) {
    throw new Error("parseBillingManifest (AIP-74): missing or empty frontmatter")
  }
  // E4: replace the floats gray-matter produced with the raw scalar source text.
  const frontmatterText = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ""
  const raw = rawScalars(frontmatterText)
  const data = { ...(parsed.data as Record<string, unknown>) }
  if (raw.creditsPerUnit !== undefined && data.anchor && typeof data.anchor === "object" && data.anchor !== null) {
    ;(data.anchor as Record<string, unknown>).creditsPerUnit = raw.creditsPerUnit
  }
  if (data.fx && typeof data.fx === "object" && data.fx !== null) {
    const fx = data.fx as Record<string, unknown>
    for (const [currency, text] of Object.entries(raw.fx)) {
      if (fx[currency] !== undefined) fx[currency] = text
    }
  }
  if (Array.isArray(data.conversions)) {
    const document = parseDocument(parsed.matter)
    for (const [index, conversion] of data.conversions.entries()) {
      if (conversion?.rate?.kind !== "fixed" || typeof conversion.rate.ratio !== "number") continue
      const scalar = document.getIn(["conversions", index, "rate", "ratio"], true)
      if (isScalar(scalar) && scalar.type === "PLAIN" && scalar.source !== undefined) {
        conversion.rate.ratio = scalar.source
      }
    }
  }
  const result = billingFrontmatterSchema.safeParse(data)
  if (!result.success) {
    throw new Error(
      `parseBillingManifest (AIP-74): invalid frontmatter: ${result.error.issues
        .map(i => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    )
  }
  return { frontmatter: result.data, body: parsed.content }
}

export function billingFromManifest(
  manifest: BillingManifest,
  opts?: DefineBillingManifestOptions,
): BillingHandle {
  return fromFrontmatter(billingFrontmatterSchema, defineBillingManifest)(manifest, opts)
}

/** Read a BILLING.md and return its validated handle. */
export function loadBillingManifest(source: string, opts?: DefineBillingManifestOptions): BillingHandle {
  return billingFromManifest(parseBillingManifest(source), opts)
}
