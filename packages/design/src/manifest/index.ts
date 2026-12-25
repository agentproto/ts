/**
 * AIP-4 DESIGN.md sidecar parser + manifest-to-handle constructor.
 *
 * Mirror of `@agentproto/tool/manifest` and `@agentproto/driver/manifest`:
 * the .md provides metadata; the TS module supplies any spec-specific
 * runtime bits (schemas, execute bodies, …) that can't live in
 * frontmatter. Both inputs end up in `defineDesign` so the cross-AIP
 * invariants run uniformly.
 *
 *
 * The frontmatter zod schema below was generated from
 * `resources/aip-4/draft/DESIGN.schema.json` via json-schema-to-zod.
 * Re-run scaffold-aip to refresh after spec changes (or hand-tune
 * any constraint the converter doesn't capture cleanly).
 */

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { fromFrontmatter } from "@agentproto/manifest/from-frontmatter"
import { designFrontmatterSchema, type DesignFrontmatter } from "../schema.js"
import { defineDesign } from "../define-design.js"
import type { DesignHandle } from "../types.js"

// Re-export so consumers can import the schema + inferred type either
// from "@@agentproto/design/manifest" or directly from "@@agentproto/design/schema".
export { designFrontmatterSchema, type DesignFrontmatter }

export interface DesignManifest {
  frontmatter: DesignFrontmatter
  body: string
}

export function parseDesignManifest(source: string): DesignManifest {
  const parsed = readFrontMatter(source)
  if (Object.keys(parsed.data).length === 0) {
    throw new Error("parseDesignManifest: missing or empty frontmatter")
  }
  const result = designFrontmatterSchema.safeParse(parsed.data)
  if (!result.success) {
    throw new Error(
      `parseDesignManifest: invalid frontmatter — ${result.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    )
  }
  return { frontmatter: result.data, body: parsed.content }
}

export function designFromManifest(manifest: DesignManifest): DesignHandle {
  return fromFrontmatter(designFrontmatterSchema, defineDesign)(manifest)
}
