import { describe, it, expect } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const packagesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

/** The only daemon-side places allowed to spawn `gh` directly. */
const ALLOWED = new Set([
  "pr-provenance-core/src/gh-runner.ts", // the single labelled factory
  "worktree/src/gh-exec.ts", // injectable executor, default for standalone CLI use
  // CLI-process commands, not the daemon: their calls are not the daemon's egress.
  "cli/src/commands/worktree.ts",
  "cli/src/commands/skill-install/fetch-pack.ts",
  "cli/src/commands/hook-pr-stamp.ts",
  "corpus-cli/src/ports/gh-pr-source.adapter.ts",
])

const DIRECT = /\b(?:execFile|execFileSync|spawn|spawnSync|execArgv)\(\s*["']gh["']/

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "__tests__") continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) yield* walk(p)
    else if (/\.(ts|tsx|mjs)$/.test(name) && !/\.test\./.test(name)) yield p
  }
}

describe("gh egress guard", () => {
  it("no package spawns `gh` directly outside the labelled factory", () => {
    const offenders: string[] = []
    for (const pkg of readdirSync(packagesDir)) {
      const src = join(packagesDir, pkg, "src")
      try {
        if (!statSync(src).isDirectory()) continue
      } catch {
        continue
      }
      for (const file of walk(src)) {
        const rel = relative(packagesDir, file)
        if (ALLOWED.has(rel)) continue
        if (DIRECT.test(readFileSync(file, "utf8"))) offenders.push(rel)
      }
    }
    expect(offenders).toEqual([])
  })
})
