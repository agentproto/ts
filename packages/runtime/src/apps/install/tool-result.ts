import type { StagedApp } from "../remote-install.js"
import type { AppServiceInstallReport } from "../tools.js"
import type { UnmetRequirement } from "../../tools/exposed-tools-policy.js"
import type { LinkRouteNote } from "./owner-opens.js"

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
