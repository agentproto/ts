/**
 * The operator's setting `apps.framed`: installed apps whose screen runs inside a sandboxed frame at its usual address (`shell.ts`).
 * Hand-edited, applied on restart. Absent: no app is framed. A value that is present and wrong never reads as "no app framed": the
 * screens of installed apps answer 503 naming the setting until it is fixed. An app's own host (`apps.isolated`) is not affected.
 */

import { readFile } from "node:fs/promises"
import { resolveInstalledAppId } from "@agentproto/apps"
import { CONFIG_FILE_PATH } from "../../config/config.js"
import type { AppRegistry } from "../registry.js"

export type FramedSetting = { state: "ok"; ids: readonly string[] } | { state: "invalid"; reason: string }

const ID_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

/** Reads `apps.framed` from the `apps` section of the configuration (anything: it is checked here). */
export function readFramedSetting(apps: unknown): FramedSetting {
  const raw = apps !== null && typeof apps === "object" ? (apps as Record<string, unknown>).framed : undefined
  if (raw === undefined) return { state: "ok", ids: [] }
  if (!Array.isArray(raw)) return { state: "invalid", reason: "`apps.framed` must be a list of app ids" }
  const ids: string[] = []
  for (const id of raw) {
    if (typeof id !== "string" || !ID_RE.test(id)) {
      return { state: "invalid", reason: `\`apps.framed\` holds an id that is not an app id: ${JSON.stringify(id).slice(0, 80)}` }
    }
    ids.push(id)
  }
  return { state: "ok", ids }
}

/**
 * The setting as the configuration file holds it at boot. The tolerant loader reads a broken file as empty, which would silently drop the
 * frames: here a file that cannot be read, or one that does not parse (or has no object for `apps`) while naming `framed`, is invalid.
 */
export async function loadFramedSetting(path: string = CONFIG_FILE_PATH()): Promise<FramedSetting> {
  const broken: FramedSetting = { state: "invalid", reason: "the configuration file cannot be read as written, so `apps.framed` is unknown" }
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "ok", ids: [] } : broken
  }
  const unreadable = (): FramedSetting => (raw.includes("framed") ? broken : { state: "ok", ids: [] })
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return unreadable()
  }
  if (!isObject(parsed) || (parsed.apps !== undefined && !isObject(parsed.apps))) return unreadable()
  return readFramedSetting(parsed.apps)
}

/** Said in the journal at boot: a wrong setting, and each listed id that names no installed app (that id frames nothing). */
export function announceFramed(
  setting: FramedSetting,
  registry: Pick<AppRegistry, "getApp">,
  warn: (line: string) => void = console.warn,
): void {
  if (setting.state === "invalid") {
    warn(`[apps] ${setting.reason}; the screens of installed apps answer 503 until it is fixed (not on the own host of an app in \`apps.isolated\`)`)
    return
  }
  for (const id of setting.ids) {
    if (!registry.getApp(resolveInstalledAppId(registry, id) ?? id)) warn(`[apps] \`apps.framed\` lists "${id}", which is not an installed app`)
  }
}
