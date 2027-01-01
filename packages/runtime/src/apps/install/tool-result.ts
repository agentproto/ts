import type { StagedApp } from "../remote-install.js"
import type { AppServiceInstallReport } from "../tools.js"
import type { UnmetRequirement } from "../../tools/exposed-tools-policy.js"
import type { LinkRouteNote } from "./owner-opens.js"
import type { InstalledApp } from "../registry.js"

/** MCP tool results shared by the app tools. */

export function textResult(body: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(body) }] }
}

export function errorResult(text: string, errorCode?: string, details?: Readonly<Record<string, unknown>>): {
  content: { type: "text"; text: string }[]
  isError: true
} {
  return { content: [{ type: "text", text: JSON.stringify({ error: text, ...(errorCode !== undefined ? { errorCode } : {}), ...details }) }], isError: true }
}

/** The installed record and any notices from this install. */
export function installPayload(result: {
  record: object
  services?: AppServiceInstallReport
  unmetRequires?: UnmetRequirement[]
  warnings?: string[]
  importBinding?: { bound: string[]; warnings: string[] }
} & LinkRouteNote): object {
  return {
    ...result.record,
    ...(result.linkRouteAdded !== undefined ? { linkRouteAdded: result.linkRouteAdded } : {}),
    ...(result.importBinding && (result.importBinding.bound.length > 0 || result.importBinding.warnings.length > 0)
      ? { importBinding: result.importBinding }
      : {}),
    ...(result.services !== undefined ? { services: result.services } : {}),
    ...(result.unmetRequires !== undefined ? { unmetRequires: result.unmetRequires } : {}),
    ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }
}

/** What an install or an update says when the license does not cover the listed
 *  version and the latest one it covers was installed. */
export function insteadOfPayload({ insteadOf }: Pick<StagedApp, "insteadOf">): Record<string, unknown> {
  if (insteadOf === undefined) return {}
  const { version, renewal } = insteadOf
  return {
    insteadOf: { version, reason: "The license does not cover the listed version; the latest version it covers was installed." },
    ...(renewal !== undefined ? { renewal } : {}),
  }
}

/** What changed in an update that matters to trust: new UI tools or new access to other apps. */
export function whatsNewInUpdate(oldApp: InstalledApp, next: InstalledApp): string[] {
  const out: string[] = []
  const oldTools = new Set(oldApp.ui?.tools ?? [])
  const addedTools = (next.ui?.tools ?? []).filter(t => !oldTools.has(t))
  if (addedTools.length > 0) out.push(`New UI tools: ${addedTools.join(", ")}`)
  const oldApps = new Set((oldApp.requiresApps ?? []).map(r => r.id))
  const addedApps = (next.requiresApps ?? []).map(r => r.id).filter(id => !oldApps.has(id))
  if (addedApps.length > 0) out.push(`New access to other apps: ${addedApps.join(", ")}`)
  const oldCross = new Set((oldApp.ui?.crossApp ?? []).flatMap(c => c.tools.map(t => `${c.app}:${t}`)))
  const addedCross = (next.ui?.crossApp ?? []).flatMap(c => c.tools.map(t => `${c.app}:${t}`)).filter(x => !oldCross.has(x))
  if (addedCross.length > 0) out.push(`New cross-app access: ${addedCross.join(", ")}`)
  return out
}
