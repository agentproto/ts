/**
 * Stable per-state-directory daemon instance id, surfaced by `GET /health`
 * and the `daemon_health` MCP tool.
 *
 * A client caches data per daemon origin; `startedAt` and `pid` only tell
 * restarts apart, not instances. The id is opaque and survives restarts until
 * the state directory is replaced or removed.
 *
 * Deliberately separate from the ingress identity in `ingress-guard.ts`: that
 * file is only created inside `createGateway` when ingress persistence is on
 * and pairs the id with a secret `probeKey`, while `/health` is public and
 * `startHttpServer` can be used without ingress persistence. Do not assume
 * the two ids are equal or interchange them.
 */

import { randomBytes } from "node:crypto"
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = read()
    if (existing) return existing

    const fresh = `inst_${randomBytes(16).toString("hex")}`
    const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(tmp, `${fresh}\n`, { mode: 0o600 })
      chmodSync(tmp, 0o600)
      try {
        // Atomic, exclusive publish: unlike rename(2), linkSync refuses to
        // replace an existing path, so concurrent first boots converge on the
        // winner's id (EEXIST -> re-read below).
        linkSync(tmp, path)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          const winner = read()
          if (winner) return winner
          // The winner vanished between EEXIST and the read; try again.
          continue
        }
        throw err
      }
      return read() ?? fresh
    } catch {
      // Persistence is best-effort: an unwritable state dir must not stop the
      // daemon from serving liveness probes. Fall back to an ephemeral id.
      return fresh
    } finally {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
  // The path kept vanishing between publish and read; don't fail liveness.
  return `inst_${randomBytes(16).toString("hex")}`
}

export { instanceIdPath }
