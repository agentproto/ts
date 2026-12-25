/**
 * AIP-45 AGENT-CLI.md sidecar parser + manifest-to-handle constructor.
 *
 * Mirror of `@agentproto/skill/manifest` and `@agentproto/acp/manifest`:
 * the .md provides metadata; the TS runtime supplies any spec-specific
 * runtime bits. Both inputs end up in `defineHarness` so the cross-AIP
 * invariants run uniformly.
 */

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { fromFrontmatter } from "@agentproto/manifest/from-frontmatter"
import {
  agentCliFrontmatterSchema,
  type AgentCliFrontmatter,
} from "../schema.js"
import { defineHarness } from "../define-agent-cli.js"
import type { AgentCliHandle } from "../types.js"

export { agentCliFrontmatterSchema, type AgentCliFrontmatter }

export interface AgentCliManifest {
  frontmatter: AgentCliFrontmatter
  body: string
}

export function parseAgentCliManifest(source: string): AgentCliManifest {
  const parsed = readFrontMatter(source)
  if (Object.keys(parsed.data).length === 0) {
    throw new Error("parseAgentCliManifest: missing or empty frontmatter")
  }
  const result = agentCliFrontmatterSchema.safeParse(parsed.data)
  if (!result.success) {
    throw new Error(
      `parseAgentCliManifest: invalid frontmatter — ${result.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    )
  }
  return { frontmatter: result.data, body: parsed.content }
}

export function agentCliFromManifest(
  manifest: AgentCliManifest,
): AgentCliHandle {
  return fromFrontmatter(agentCliFrontmatterSchema, defineHarness)(manifest)
}
