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
import matter from "gray-matter"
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

/** Strip surrounding single or double quotes from a YAML scalar, unescaped. */
function unquote(s: string): string {
  s = s.trim()
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) return s.slice(1, -1)
  return s
}

/** E4: raw scalar source text of `anchor.creditsPerUnit` and `fx.<currency>`. */
interface RawScalars {
  creditsPerUnit?: string
  fx: Record<string, string>
}

/** Extract the source text of the rate scalars from a frontmatter block. Handles flow and block mappings. */
function rawScalars(frontmatter: string): RawScalars {
  const out: RawScalars = { fx: {} }
  const lines = frontmatter.split("\n")
  let block: "anchor" | "fx" | null = null
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    // A top-level key ends any open block.
    const topKey = /^([A-Za-z_][A-Za-z0-9_]*)\s*[:]/.exec(trimmed)
    if (topKey && /^(\s*\S)/.test(trimmed) && raw.search(/\S/) === 0) {
      block = topKey![1] === "anchor" ? "anchor" : topKey![1] === "fx" ? "fx" : null
    }
    if (block === null) continue
    const indent = raw.search(/\S/)
    // Flow style: everything on one line.
    const flow = trimmed.match(/^anchor:\s*\{([^}]*)\}/)
    if (flow && block === "anchor") {
      const m = /creditsPerUnit\s*:\s*([^,\}]+)/.exec(flow[1]!)
      const cap = m?.[1]
      if (cap !== undefined) out.creditsPerUnit = unquote(cap)
      block = null
      continue
    }
    const fxFlow = trimmed.match(/^fx:\s*\{([^}]*)\}/)
    if (fxFlow && block === "fx") {
      for (const pair of fxFlow[1]!.split(",")) {
        const kv = pair.split(":")
        if (kv.length >= 2) out.fx[kv[0]!.trim()] = unquote(kv.slice(1).join(":").trim())
      }
      block = null
      continue
    }
    // Block style: `key: value` indented under the open block.
    const kv = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^\s#].*)$/.exec(trimmed)
    if (kv && indent > 0) {
      const key = kv[2]!
      const value = unquote(kv[3]!.replace(/\s+#.*$/, "").trim())
      if (block === "anchor" && key === "creditsPerUnit") out.creditsPerUnit = value
      else if (block === "fx") out.fx[key] = value
    }
  }
  return out
}

export function parseBillingManifest(source: string): BillingManifest {
  const parsed = matter(source)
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
