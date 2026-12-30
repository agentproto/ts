/**
 * The MCP discovery source contract. Each supported agent program or editor
 * is one source definition: an id, a display name, its family (editor configs
 * never count as launch approval), the config locations it reads on each OS,
 * and a reader that turns one location into normalized `DiscoveredMcp` rows.
 */

import type { DiscoveredMcp } from "./parse.js"

export type McpPlatform = "macos" | "linux" | "windows"

export type McpSourceFamily = "agent program" | "editor"

export interface McpSourceContext {
  home: string
  platform: McpPlatform
  env: Readonly<Record<string, string | undefined>>
}

export interface McpConfigLocation {
  /** Stable slot name within the source (e.g. "global", "portable", "profile"). */
  id: string
  /** Absolute config file path for this OS/context. */
  path: (ctx: McpSourceContext) => string
  /** Key path inside the config file that holds the server map (documentation and readers). */
  keyPath: readonly string[]
  /** Scope assigned to entries from this location; defaults to "global". */
  scope?: string
}

export interface McpSourceReadInput {
  source: McpSourceDefinition
  location: McpConfigLocation
  /** Resolved `location.path(ctx)`. */
  path: string
  ctx: McpSourceContext
  /** Record a read/parse failure without aborting other locations or sources. */
  warn: (message: string) => void
}

export interface McpSourceDefinition {
  id: string
  displayName: string
  family: McpSourceFamily
  /** Only these sources count as an owner-configured harness launch approval. */
  countsAsLaunchApproval?: boolean
  locations: Record<McpPlatform, readonly McpConfigLocation[]>
  read: (input: McpSourceReadInput) => Promise<DiscoveredMcp[]>
}
