/**
 * Stable per-state-directory daemon instance id, surfaced by `GET /health`.
 *
 * A client caches data per daemon origin; `startedAt` and `pid` only tell
 * restarts apart, not instances. The id is opaque and survives restarts until
 * the state directory is replaced or removed.
 */

import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { agentprotoHome } from "../agentproto-home.js"

const instanceIdPath = (): string => join(agentprotoHome(), "instance-id")

/** Read the persisted id, or generate and atomically persist a fresh one. */
export function loadInstanceId(path: string = instanceIdPath()): string {
  const read = (): string | undefined => {
    try {
      const value = readFileSync(path, "utf8").trim()
      return value.length > 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  const existing = read()
  if (existing) return existing

  const fresh = `inst_${randomBytes(16).toString("hex")}`
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
  writeFileSync(tmp, `${fresh}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  // Concurrent first boot: another process may have written first; re-read
  // the file so every handler settles on the persisted value.
  return read() ?? fresh
}

export { instanceIdPath }
