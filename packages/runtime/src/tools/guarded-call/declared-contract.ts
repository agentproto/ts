/**
 * The contract a workflow `tool` step runs under for a daemon tool: what the tool declares, not a blanket "no effect, no approval".
 * Two declarations exist: a native tool's line in `NATIVE_TOOL_DECLARATIONS`, and an installed app's `exposes.tools` line (found by
 * its MCP name). A tool with neither keeps the blanket contract the step always had.
 */

import { exposedToolName, type AppExposedToolAccess } from "@agentproto/app"
import type { ToolHandle } from "@agentproto/tool"
import { NATIVE_TOOL_DECLARATIONS } from "../native-exposure/declarations.js"

export interface DeclaredContract {
  readonly access: AppExposedToolAccess
  readonly fields: Pick<ToolHandle, "mutates" | "approval" | "riskLevel">
  /** The installed app whose `exposes.tools` line declared it; absent for a native tool. */
  readonly appId?: string
}

const FIELDS = (name: string): Record<AppExposedToolAccess, DeclaredContract["fields"]> => ({
  read: { mutates: [], approval: "auto", riskLevel: 0 },
  write: { mutates: [`tool:${name}`], approval: "on-mutate", riskLevel: 1 },
  approve: { mutates: [`tool:${name}`], approval: "always", riskLevel: 2 },
})

type AppWithExposes = { appId: string; exposes?: { prefix?: string; tools?: readonly Parameters<typeof exposedToolName>[1][] } }

/** The declaration of the daemon tool `name`, or undefined when none exists. An app's line wins: it is the more specific one. */
export function declaredContractOf(name: string, apps: readonly AppWithExposes[]): DeclaredContract | undefined {
  for (const app of apps) {
    const prefix = app.exposes?.prefix
    if (prefix === undefined) continue
    for (const entry of app.exposes?.tools ?? []) {
      let exposed: string | undefined
      try { exposed = exposedToolName(prefix, entry) } catch { continue }
      if (exposed === name) return { access: entry.access, fields: FIELDS(name)[entry.access], appId: app.appId }
    }
  }
  const native = NATIVE_TOOL_DECLARATIONS.find(d => d.name === name)
  return native ? { access: native.access, fields: FIELDS(name)[native.access] } : undefined
}
