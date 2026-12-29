import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Throwaway directories a non-persistent gateway (`persist: false`) points
 * its stores at. Each directory is remembered at creation and `dispose()`
 * removes exactly those paths: no glob over the temp dir, no path built from
 * outside input.
 */
export interface GatewayTmpDirs {
  /** Create a fresh directory under the OS temp dir and remember it. */
  make(prefix: string): string
  /** Remove every directory this instance created. Idempotent, never throws. */
  dispose(): void
}

export function createGatewayTmpDirs(base: string = tmpdir()): GatewayTmpDirs {
  const created: string[] = []
  return {
    make(prefix) {
      const dir = mkdtempSync(join(base, prefix))
      created.push(dir)
      return dir
    },
    dispose() {
      for (const dir of created.splice(0)) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          // best effort: a leftover temp dir must not fail a shutdown
        }
      }
    },
  }
}
