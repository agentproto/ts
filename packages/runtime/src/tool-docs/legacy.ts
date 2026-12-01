/**
 * Daemon tools that have no family doc yet. This list may only shrink: never
 * add a name (CI refuses it, see scripts/check-tool-docs-legacy.mjs). To
 * document a tool, add it to a family doc and delete its line here.
 *
 * Format read by the CI guard: one quoted name per line, sorted.
 */
import type { DaemonToolName } from "../daemon-tool-names.generated.js"

export const LEGACY_UNDOCUMENTED_TOOLS: readonly DaemonToolName[] = [
]
