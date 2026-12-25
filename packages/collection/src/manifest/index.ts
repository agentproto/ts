/**
 * AIP-18 COLLECTION.md sidecar parser + manifest-to-handle constructor.
 *
 * Mirror of `@agentproto/tool/manifest` and `@agentproto/driver/manifest`:
 * the .md provides metadata; the TS module supplies any spec-specific
 * runtime bits (schemas, execute bodies, …) that can't live in
 * frontmatter. Both inputs end up in `defineCollection` so the cross-AIP
 * invariants run uniformly.
 *
 *
 * The frontmatter zod schema below was generated from
 * `resources/aip-18/draft/COLLECTION.schema.json` via json-schema-to-zod.
 * Re-run scaffold-aip to refresh after spec changes (or hand-tune
 * any constraint the converter doesn't capture cleanly).
 */

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { fromFrontmatter } from "@agentproto/manifest/from-frontmatter"
import { collectionFrontmatterSchema, type CollectionFrontmatter } from "../schema.js"
import { defineCollection } from "../define-collection.js"
import type { CollectionHandle } from "../types.js"

// Re-export so consumers can import the schema + inferred type either
// from "@@agentproto/collection/manifest" or directly from "@@agentproto/collection/schema".
export { collectionFrontmatterSchema, type CollectionFrontmatter }

export interface CollectionManifest {
  frontmatter: CollectionFrontmatter
  body: string
}

export function parseCollectionManifest(source: string): CollectionManifest {
  const parsed = readFrontMatter(source)
  if (Object.keys(parsed.data).length === 0) {
    throw new Error("parseCollectionManifest: missing or empty frontmatter")
  }
  const result = collectionFrontmatterSchema.safeParse(parsed.data)
  if (!result.success) {
    throw new Error(
      `parseCollectionManifest: invalid frontmatter — ${result.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    )
  }
  return { frontmatter: result.data, body: parsed.content }
}

export function collectionFromManifest(manifest: CollectionManifest): CollectionHandle {
  return fromFrontmatter(collectionFrontmatterSchema, defineCollection)(manifest)
}
