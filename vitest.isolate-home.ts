/**
 * Keeps a test run out of the developer's own `~/.agentproto`. Loaded before
 * anything else in a package's test setup, so no module can resolve a home
 * before it is replaced.
 *
 * Two things, because either alone leaks:
 * - every test file gets a temporary `$HOME`, which also reaches built packages
 *   and child processes. A `vi.mock("node:os")` does not: a module imported by a
 *   setup file is evaluated before the mock exists and keeps the real one.
 * - `node:fs` refuses the developer's own home, and the test fails even when the
 *   code under test swallows the error.
 *
 * A suite that sets `$HOME` or `$AGENTPROTO_HOME` itself keeps its values.
 * `$HOME` is read by `os.homedir()` in `forks` pools only, not in threads.
 */

import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir, userInfo } from "node:os"
import { delimiter, dirname, join, resolve, sep } from "node:path"
// Node's `URL`: a simulated page environment replaces the global one.
import { fileURLToPath, URL } from "node:url"
import { afterAll, afterEach } from "vitest"

const repo = dirname(fileURLToPath(import.meta.url)) + sep
const theirs = [
  join(userInfo().homedir, ".agentproto"),
  process.env.HOME ? join(process.env.HOME, ".agentproto") : undefined,
  process.env.AGENTPROTO_HOME?.trim() || undefined,
].flatMap(dir => (dir ? [resolve(dir)] : []))

const violations: string[] = []

function refuse(target: unknown): void {
  if (typeof target !== "string" && !Buffer.isBuffer(target) && !(target instanceof URL)) return
  const path = resolve(target instanceof URL ? fileURLToPath(target) : String(target))
  // A checkout may itself live under that directory (a managed worktree).
  if (path.startsWith(repo)) return
  if (!theirs.some(dir => path === dir || path.startsWith(dir + sep))) return
  violations.push(path)
  throw new Error(`A test reached the developer's own home: ${path}`)
}

function guard(module: object, name: string, paths: number): void {
  const target = module as Record<string, unknown>
  const original = target[name]
  if (typeof original !== "function") return
  target[name] = new Proxy(original, {
    apply(fn, self, args: unknown[]) {
      try {
        for (let i = 0; i < paths; i++) refuse(args[i])
      } catch (err) {
        if (module === fs.promises) return Promise.reject(err)
        throw err
      }
      return Reflect.apply(fn, self, args)
    },
  })
}

const ONE_PATH = ["appendFile", "chmod", "mkdir", "open", "readFile", "readdir", "rm", "rmdir", "truncate", "unlink", "writeFile"]
const TWO_PATHS = ["copyFile", "cp", "link", "rename", "symlink"]

// Once per worker: a reused one already has the wrappers and the first home.
const installed = globalThis as { takeHomeViolations?: () => string[] }
if (!installed.takeHomeViolations) {
  for (const [names, paths] of [[ONE_PATH, 1], [TWO_PATHS, 2]] as const) {
    for (const name of names) {
      guard(fs, name, paths)
      guard(fs, `${name}Sync`, paths)
      guard(fs.promises, name, paths)
    }
  }
  guard(fs, "createReadStream", 1)
  guard(fs, "createWriteStream", 1)
  syncBuiltinESMExports()
}
/** What was refused since the last call. */
const take = (): string[] => violations.splice(0)
installed.takeHomeViolations = take

/** Where this run makes its temporary homes (`vitest.tmp-root.ts`). */
export const runTmp = process.env.AGENTPROTO_TEST_TMP_ROOT || tmpdir()
const home = fs.mkdtempSync(join(runTmp, "agp-test-home-"))
process.env.HOME = home
process.env.USERPROFILE = home
delete process.env.AGENTPROTO_HOME
// A run launched from a daemon session inherits paths into that home (its
// session token, its adapter config). Lists such as PATH are left alone.
for (const [name, value] of Object.entries(process.env)) {
  if (value && !value.includes(delimiter) && theirs.some(dir => resolve(value).startsWith(dir + sep))) {
    delete process.env[name]
  }
}

function report(): void {
  const hits = take()
  if (hits.length > 0) throw new Error(`A test reached the developer's own home: ${hits.join(", ")}`)
}

afterEach(report)
afterAll(() => {
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // A write still in flight: the system's temporary directory is cleared later.
  }
  report()
})
