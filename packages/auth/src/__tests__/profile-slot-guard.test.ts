/**
 * A profile's recorded slot must be read through `profileSlot()`, which is what
 * lets a non-default home keep resolving a slot recorded before homes had slots
 * of their own. A direct `store.read({ path: … })` skips that, so every one in
 * the source tree is listed here with the reason it is not a profile read; a new
 * one fails this test.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const packagesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

const NOT_PROFILE_READS: Record<string, string> = {
  "auth/src/profile-provision.ts": "read-back that a removed copy is really gone: must stay strict",
  "cli/src/commands/workspace-remote-local.ts": "a workspace git token, not a profile key",
  "runtime/src/spawn/session-spawn/workspace-git-token.ts": "a workspace git token, not a profile key",
  "runtime/src/remote-providers/cloudflare-managed-config.ts": "a Cloudflare token reference, not a profile key",
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "__tests__" || name.startsWith(".")) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) sources(full, out)
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !full.includes(`${join("vscode")}`)) out.push(full)
  }
  return out
}

describe("profile credential reads", () => {
  it("never read a credentialRef straight from the store", () => {
    const direct = /\.(read|has)\(\s*\{\s*path:/
    const found = new Set<string>()
    for (const pkg of readdirSync(packagesDir)) {
      const src = join(packagesDir, pkg, "src")
      try { statSync(src) } catch { continue }
      for (const file of sources(src)) {
        if (direct.test(readFileSync(file, "utf8"))) found.add(relative(packagesDir, file))
      }
    }
    expect([...found].sort()).toEqual(Object.keys(NOT_PROFILE_READS).sort())
  })
})
