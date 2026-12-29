/** Strict read of `reach.tells.principal` (kept apart from `tells-config.ts`, which the config schema imports: no import cycle). */

import { CONFIG_FILE_PATH } from "../config/config.js"
import { readConfigStrict } from "../approvals/call-gate/rules-read.js"

/** The configured principal: undefined when none is set, an error when the file or the value cannot be trusted (fail closed). */
export async function readTellsPrincipal(path: string = CONFIG_FILE_PATH()): Promise<string | undefined | { error: string }> {
  const cfg = await readConfigStrict(path)
  if (cfg === "unreadable") return { error: "the config file cannot be read, so the declared principal is unknown" }
  const value = (cfg as { reach?: { tells?: { principal?: unknown } } }).reach?.tells?.principal
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim() === "") return { error: "reach.tells.principal must be a non-empty string" }
  return value.trim()
}
