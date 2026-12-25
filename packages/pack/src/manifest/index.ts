/**
 * PACK.md sidecar parser + manifest-to-handle constructor (unassigned
 * AIP — no spec written yet).
 *
 * Mirror of `@agentproto/playbook/manifest`: the .md provides metadata;
 * the TS module supplies any spec-specific runtime bits that can't live
 * in frontmatter. Both inputs end up in `definePack` so the cross-AIP
 * invariants run uniformly.
 */

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { fromFrontmatter } from "@agentproto/manifest/from-frontmatter"
import { packFrontmatterSchema, type PackFrontmatter } from "../schema.js"
import { definePack } from "../define-pack.js"
import type { PackHandle } from "../types.js"

// Re-export so consumers can import the schema + inferred type either
// from "@agentproto/pack/manifest" or directly from "@agentproto/pack/schema".
export { packFrontmatterSchema, type PackFrontmatter }

export interface PackManifest {
  frontmatter: PackFrontmatter
  body: string
}

export function parsePackManifest(source: string): PackManifest {
  const parsed = readFrontMatter(source)
  if (Object.keys(parsed.data).length === 0) {
    throw new Error("parsePackManifest: missing or empty frontmatter")
  }
  const result = packFrontmatterSchema.safeParse(parsed.data)
  if (!result.success) {
    throw new Error(
      `parsePackManifest: invalid frontmatter — ${result.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    )
  }
  return { frontmatter: result.data, body: parsed.content }
}

export function packFromManifest(manifest: PackManifest): PackHandle {
  return fromFrontmatter(packFrontmatterSchema, definePack)(manifest)
}