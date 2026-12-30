import { existsSync } from "node:fs"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import type { AppRegistry } from "../registry.js"
import type { performInstall as PerformInstall } from "../tools.js"

/**
 * Re-resolve every `incomplete` registry record from its app dir (see
 * `repairIncompleteApps` in `tools.ts`, which passes the real install). A
 * record whose dir is gone, or that no longer installs, stays flagged in
 * `listIssues()`. Returns the app ids that were repaired.
 */
export async function repairIncomplete(
  performInstall: typeof PerformInstall,
  appRegistry: AppRegistry,
  listRegisteredToolIds: () => Promise<string[]>,
  resolveAgentAdapter?: AgentAdapterResolver,
): Promise<string[]> {
  const repaired: string[] = []
  for (const issue of appRegistry.listIssues()) {
    if (issue.kind !== "incomplete" || issue.appId === null || issue.dir === null) continue
    if (!existsSync(issue.dir)) continue
    const result = await performInstall(issue.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
      skipDaemonChecks: true,
    }).catch(() => ({ ok: false as const }))
    if (result.ok && result.record.appId === issue.appId) {
      repaired.push(issue.appId)
      if (result.linkRouteAdded) console.warn(`[app-registry] "${issue.appId}" now declares ui.linkRoute: ${result.linkRouteAdded}.`)
    }
  }
  return repaired
}
