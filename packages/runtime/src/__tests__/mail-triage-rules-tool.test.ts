/**
 * Runs the real `mailtriage.rules.get` bundled tool of the mail-triage app
 * through `runBundledAppTool`, the path the gateway uses for an installed
 * app's own tools. The data directory is a temporary one, seeded from the
 * app's starting rules; it must reach the driver through
 * `sandbox.env.pass` (docs/design/app-bundled-tool-data-dir.md).
 */

import { describe, it, expect, afterEach } from "vitest"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { runBundledAppTool } from "../apps/bundled-tool.js"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "apps", "mail-triage")
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function seededDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mail-triage-data-"))
  dirs.push(dir)
  cpSync(join(APP_DIR, ".agentproto", "seed"), dir, { recursive: true })
  return dir
}

describe("mailtriage.rules.get through runBundledAppTool", () => {
  it("reads the registered data dir and returns the guarded queries", async () => {
    const dataDir = seededDataDir()
    const res = await runBundledAppTool(APP_DIR, "mailtriage.rules.get", {}, dataDir, undefined, undefined, { appId: "@agentproto/mail-triage" })
    expect(res.found).toBe(true)
    const out = (res as { output: { guard: string; families: Array<{ id: string; query: string; cap: number }> } }).output
    expect(out.families.map(f => f.id)).toEqual(["promotions", "social", "updates"])
    expect(out.families.every(f => f.query.endsWith(out.guard) && f.cap === 100)).toBe(true)
  })

  it("follows an edit of rules.json in that data dir", async () => {
    const dataDir = seededDataDir()
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ caps: { default: 100, overrides: { social: 40 } } }))
    const res = await runBundledAppTool(APP_DIR, "mailtriage.rules.get", {}, dataDir, undefined, undefined, { appId: "@agentproto/mail-triage" })
    const out = (res as { output: { families: Array<{ id: string; cap: number }> } }).output
    expect(out.families.find(f => f.id === "social")!.cap).toBe(40)
  })

  it("does not find a tool the app does not bundle", async () => {
    const res = await runBundledAppTool(APP_DIR, "mailtriage.nope", {}, seededDataDir())
    expect(res.found).toBe(false)
  })
})
