/** `reach.tells.principal`: its schema, its config key, and a strict read of it (see `principal-redirect.ts`). */

import { z } from "zod"

import { CONFIG_FILE_PATH } from "../config/config.js"
import type { ConfigKeyEntry } from "../config/config-schema.js"
import { readConfigStrict } from "../approvals/call-gate/rules-read.js"

export const reachTellsSchema = z.object({ principal: z.string().min(1).optional() }).passthrough()

export const REACH_TELLS_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "reach.tells.principal",
    schema: z.string().min(1),
    apply: "hot",
    writable: false,
    section: "daemon",
    label: "REACH tells principal agent",
    help: 'A session id, or "label:<operatorLabel>" of a live session. When set, a reach_send tell from any other session is delivered to that session as a message (status "redirected") instead of the owner route, and it decides what the owner reads. A tell from that session itself, or from the host, still takes the owner route. If it cannot be reached, the caller gets reach_redirect_failed: nothing is sent to the owner and nothing is lost silently. Read at each send. Unset (default): tells go to the owner route.',
  },
]

/** The configured principal: undefined when none is set, an error when the file or the value cannot be trusted (fail closed). */
export async function readTellsPrincipal(path: string = CONFIG_FILE_PATH()): Promise<string | undefined | { error: string }> {
  const cfg = await readConfigStrict(path)
  if (cfg === "unreadable") return { error: "the config file cannot be read, so the declared principal is unknown" }
  const value = (cfg as { reach?: { tells?: { principal?: unknown } } }).reach?.tells?.principal
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim() === "") return { error: "reach.tells.principal must be a non-empty string" }
  return value.trim()
}
