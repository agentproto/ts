/**
 * Per-tool call timeout from installed apps: an app's `exposes.tools[]` entry for an
 * `imported:<alias>/<tool>` id may carry `timeoutMs` (AIP-53 call timeout). The proxy
 * asks this before falling back to the import's `callTimeoutMs`. When several apps set
 * one for the same tool, the longest wins (the safe side for a long job).
 */

import type { AppRegistry } from "./app-registry.js"

export function appToolTimeoutResolver(
  appRegistry: Pick<AppRegistry, "listApps">,
): (alias: string, toolName: string) => number | undefined {
  return (alias, toolName) => {
    const id = `imported:${alias}/${toolName}`
    const all = appRegistry
      .listApps()
      .flatMap(a => a.exposes?.tools ?? [])
      .filter(t => t.id === id && t.timeoutMs !== undefined)
      .map(t => t.timeoutMs as number)
    return all.length > 0 ? Math.max(...all) : undefined
  }
}
