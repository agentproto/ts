import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll } from "vitest"

/**
 * Loads a module graph once per file, under its own limit: on a busy runner it
 * takes seconds, which must not count against one test's timeout.
 *
 * The package setup only points `$HOME` at a temp dir per test, so this does it
 * for the load itself: whatever a module reads at import time never comes from
 * the real home.
 */
export function preloadModules(load: () => Promise<unknown>): void {
  beforeAll(async () => {
    const home = await mkdtemp(join(tmpdir(), "agp-runtime-preload-home-"))
    const prev = { HOME: process.env.HOME, AGENTPROTO_HOME: process.env.AGENTPROTO_HOME }
    process.env.HOME = home
    delete process.env.AGENTPROTO_HOME
    try {
      await load()
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(home, { recursive: true, force: true })
    }
  }, 60_000)
}
