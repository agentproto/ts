/**
 * The operator's setting `apps.isolated`: the apps served on an origin of their own. Hand-edited, applied on restart.
 * Read strictly: a setting that is present and wrong never reads as "no app isolated". The daemon starts anyway, and the pages and tool routes
 * of every app answer 503 naming the setting until it is fixed (`http/edge.ts`).
 * The setting covers the HTTP routes under `/apps/` (`http/edge.ts`), the MCP tools that take an app id and the A2A task route (`reach.ts`).
 */

import { createHash } from "node:crypto"

export type IsolationSetting = { state: "ok"; ids: readonly string[] } | { state: "invalid"; reason: string }

const ID_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

/** Reads `apps.isolated` from the `apps` section of the configuration (anything: it is checked here). Absent means no app isolated. */
export function readIsolationSetting(apps: unknown): IsolationSetting {
  const raw = apps !== null && typeof apps === "object" ? (apps as Record<string, unknown>).isolated : undefined
  if (raw === undefined) return { state: "ok", ids: [] }
  if (!Array.isArray(raw)) return { state: "invalid", reason: "`apps.isolated` must be a list of app ids" }
  const ids: string[] = []
  for (const id of raw) {
    if (typeof id !== "string" || !ID_RE.test(id)) return { state: "invalid", reason: `\`apps.isolated\` holds an id that is not an app id: ${JSON.stringify(id).slice(0, 80)}` }
    if (!ids.includes(id)) ids.push(id)
  }
  const table = labelTable(ids)
  return table.state === "invalid" ? table : { state: "ok", ids }
}

/** The host label of an app: its name cleaned, then 8 hex of the sha256 of the whole id; 63 signs at most (a host label's limit). */
export function labelOfApp(id: string): string {
  const name = id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 54).replace(/-+$/g, "")
  return `${name === "" ? "app" : name}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`
}

/** The table the daemon keeps: host label → app id. Two ids with one label are refused (never one silently shadowing the other). */
export function labelTable(ids: readonly string[]): { state: "ok"; byLabel: ReadonlyMap<string, string> } | { state: "invalid"; reason: string } {
  const byLabel = new Map<string, string>()
  for (const id of ids) {
    const label = labelOfApp(id)
    const other = byLabel.get(label)
    if (other !== undefined && other !== id) return { state: "invalid", reason: `\`apps.isolated\`: "${other}" and "${id}" would share the host label "${label}"` }
    byLabel.set(label, id)
  }
  return { state: "ok", byLabel }
}

/** Said in the journal when the setting is wrong. */
export function announceIsolation(setting: IsolationSetting, warn: (line: string) => void = console.warn): void {
  if (setting.state === "invalid") warn(`[apps] ${setting.reason}; the pages and tool routes of every app answer 503 until it is fixed`)
}
