/**
 * AIP-15 WORKFLOW.md sidecar parser + manifest-to-handle constructor.
 *
 * Mirror of `@agentproto/tool/manifest` and `@agentproto/driver/manifest`:
 * the .md provides metadata; the TS module supplies any spec-specific
 * runtime bits (schemas, execute bodies, …) that can't live in
 * frontmatter. Both inputs end up in `defineWorkflow` so the cross-AIP
 * invariants run uniformly.
 *
 *
 * The frontmatter zod schema below was generated from
 * `resources/aip-15/draft/WORKFLOW.schema.json` via json-schema-to-zod.
 * Re-run scaffold-aip to refresh after spec changes (or hand-tune
 * any constraint the converter doesn't capture cleanly).
 */

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { fromFrontmatter } from "@agentproto/manifest/from-frontmatter"
import { workflowFrontmatterSchema, type WorkflowFrontmatter } from "../schema.js"
import {
  deprecatedManifestFieldWarnings,
  removedManifestFieldErrors,
} from "../manifest-fields.js"
import { defineWorkflow } from "../define-workflow.js"
import type { WorkflowHandle } from "../types.js"

// Re-export so consumers can import the schema + inferred type either
// from "@@agentproto/workflow/manifest" or directly from "@@agentproto/workflow/schema".
export { workflowFrontmatterSchema, type WorkflowFrontmatter }

export interface WorkflowManifest {
  frontmatter: WorkflowFrontmatter
  body: string
  /** One message per deprecated manifest field present (`entry`, `runtime`, `requires`). */
  warnings: readonly string[]
}

export function parseWorkflowManifest(source: string): WorkflowManifest {
  const parsed = readFrontMatter(source)
  if (Object.keys(parsed.data).length === 0) {
    throw new Error("parseWorkflowManifest: missing or empty frontmatter")
  }
  const removed = removedManifestFieldErrors(parsed.data)
  if (removed.length > 0) {
    throw new Error(`parseWorkflowManifest: invalid frontmatter — ${removed.join("; ")}`)
  }
  const result = workflowFrontmatterSchema.safeParse(parsed.data)
  if (!result.success) {
    throw new Error(
      `parseWorkflowManifest: invalid frontmatter — ${result.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    )
  }
  return {
    frontmatter: result.data,
    body: parsed.content,
    warnings: deprecatedManifestFieldWarnings(parsed.data),
  }
}

export function workflowFromManifest(manifest: WorkflowManifest): WorkflowHandle {
  return fromFrontmatter(workflowFrontmatterSchema, defineWorkflow)(manifest)
}
