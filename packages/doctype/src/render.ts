/**
 * Shared manifest rendering helpers.
 *
 * Every AIP doctype renders to the same on-disk shape: YAML frontmatter
 * followed by a trimmed markdown body. Per-AIP renderers (`renderAgentMd`,
 * `renderRoleMd`, `renderRoutineMd`, …) keep their own projection policy
 * (which fields to drop, renames, legacy refusals) but share these two
 * primitives so the final bytes cannot drift between doctypes.
 */

import { writeFrontMatter } from "./front-matter.js"

/** Frontmatter object + optional markdown body. */
export interface ManifestRenderInput {
  readonly data: Record<string, unknown>
  readonly body?: string | undefined
}

/**
 * Serialise a manifest: frontmatter first, then the body wrapped in single
 * blank lines and trimmed. Trimming is what makes a render of a file read
 * back from disk byte-identical (an update does not grow blank lines).
 */
export function stringifyManifest({ data, body }: ManifestRenderInput): string {
  return writeFrontMatter(`\n${(body ?? "").trim()}\n`, data)
}

export interface CanonicalFrontmatterOptions {
  /**
   * Top-level `schema:` literal to write first (e.g. `agent/v1`). Omit for a
   * doctype that is a profile of another format and carries no top-level
   * schema (AIP-3 SKILL).
   */
  readonly schema?: string
  /** Extra handle keys to drop before serialising (diagnostics, legacy views, …). */
  readonly drop?: readonly string[]
}

/**
 * Project a validated handle into plain frontmatter: drop the handle's own
 * `schema` (and any `drop` keys), then put the canonical `schema` literal
 * first. A JSON round-trip drops `undefined` and any non-JSON value (zod
 * schemas, functions), so the result is always YAML-serialisable.
 */
export function canonicalFrontmatter<T extends object>(
  handle: T,
  { schema, drop = [] }: CanonicalFrontmatterOptions = {},
): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(handle)) {
    if (key === "schema" || drop.includes(key)) continue
    fields[key] = value
  }
  const plain = JSON.parse(JSON.stringify(fields)) as Record<string, unknown>
  return schema === undefined ? plain : { schema, ...plain }
}
