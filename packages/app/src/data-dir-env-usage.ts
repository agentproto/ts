/**
 * Does an app's own code honour the daemon-provided data directory?
 *
 * The daemon hands every service, session, workflow step and bundled tool
 * driver the app's resolved data dir in `AGENTPROTO_APP_DATA_DIR`. An app
 * whose scripts compute their own data folder and never read that variable
 * keeps writing to the old place after the data dir is relocated. This scan is
 * a cheap static check used by `app validate` and `app_install` to warn about
 * it; it never blocks anything.
 */

import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"

export const APP_DATA_DIR_ENV = "AGENTPROTO_APP_DATA_DIR"

const CODE_EXTENSIONS = /\.(?:mjs|cjs|js|ts|mts|cts|sh|py)$/
const SKIPPED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".next",
  "coverage",
  "__tests__",
  "tests",
  "test",
])
const TEST_FILE = /\.(?:test|spec)\./
// A script that builds its own data folder: a *_DATA_DIR / dataDir / --data-dir
// name, or a bare "data" path segment.
const OWN_DATA_PATH = /DATA_DIR|dataDir|data-dir|["'`]data["'`]/
const MAX_FILES = 2000
const MAX_FILE_BYTES = 1_000_000

export interface DataDirEnvUsage {
  /** Code files looked at (tests and vendored folders excluded). */
  readonly scanned: number
  /** Code files that look like they compute a data folder themselves. */
  readonly ownDataPaths: number
  /** True when at least one of them mentions the variable. */
  readonly reads: boolean
}

/** Walk `appDir` and report whether any of its code reads `AGENTPROTO_APP_DATA_DIR`. */
export async function scanDataDirEnvUsage(appDir: string): Promise<DataDirEnvUsage> {
  let scanned = 0
  let ownDataPaths = 0
  let reads = false
  const stack = [appDir]
  while (stack.length > 0 && !reads && scanned < MAX_FILES) {
    const dir = stack.pop() as string
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) stack.push(join(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !CODE_EXTENSIONS.test(entry.name) || TEST_FILE.test(entry.name)) continue
      const file = join(dir, entry.name)
      try {
        if ((await stat(file)).size > MAX_FILE_BYTES) continue
        scanned++
        const text = await readFile(file, "utf8")
        if (text.includes(APP_DATA_DIR_ENV)) {
          reads = true
          break
        }
        if (OWN_DATA_PATH.test(text)) ownDataPaths++
      } catch {
        continue
      }
      if (scanned >= MAX_FILES) break
    }
  }
  return { scanned, ownDataPaths, reads }
}

/** The warning text when an app declares a data plane but its code ignores the variable; `undefined` when fine. */
export function dataDirEnvWarning(usage: DataDirEnvUsage): string | undefined {
  if (usage.ownDataPaths === 0 || usage.reads) return undefined
  return (
    `the app declares a 'data' block but ${usage.ownDataPaths} of its ${usage.scanned} script file(s) build their own data folder and none reads ${APP_DATA_DIR_ENV}. ` +
    "If they compute their own data folder, they will keep writing there after the data dir is relocated; " +
    `read ${APP_DATA_DIR_ENV} first (then any app-specific override, then the default).`
  )
}
