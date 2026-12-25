/**
 * `app pack --release --entry` writes the entry's `dependencies` from APP.md
 * `requires`, in both accepted shapes: the object `{ apps: [...] }` and the
 * direct list `["@acme/shared"]`. Runs the real command on a real fixture.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { runAppPack } from "../commands/app.js"

const tmpRoots: string[] = []
afterEach(async () => {
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
  vi.restoreAllMocks()
})

async function packEntryRaw(requiresYaml: string): Promise<{ code: number; stderr: string; out: string }> {
  const root = await mkdtemp(join(tmpdir(), "pack-entry-deps-"))
  tmpRoots.push(root)
  const appDir = join(root, "acme-app")
  await mkdir(join(appDir, ".agentproto", "ui"), { recursive: true })
  await writeFile(
    join(appDir, ".agentproto", "APP.md"),
    `---\nschema: app/v1\nid: acme-app\nname: Acme App\nversion: 1.0.0\ndescription: fixture\nagents: []\nworkflows: []\n` +
      requiresYaml +
      `ui:\n  path: .agentproto/ui/index.html\n---\n# Acme\n`,
    "utf8",
  )
  await writeFile(join(appDir, ".agentproto", "ui", "index.html"), "<html>acme</html>\n", "utf8")
  const out = join(root, "dist")
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  let stderr = ""
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
    stderr += String(chunk)
    return true
  })
  const code = await runAppPack([appDir, "--release", "--entry", "--out", out])
  return { code, stderr, out }
}

async function packEntry(requiresYaml: string): Promise<Record<string, unknown>> {
  const { code, out } = await packEntryRaw(requiresYaml)
  expect(code).toBe(0)
  return JSON.parse(await readFile(join(out, "acme-app-1.0.0.entry.json"), "utf8")) as Record<string, unknown>
}

describe("app pack --entry dependencies", () => {
  it("reads the object form requires.apps", async () => {
    const entry = await packEntry(
      `requires:\n  apps:\n    - "@acme/shared"\n    - id: "@acme/provider"\n      version: "^1.2"\n      workflows: [sync]\n    - id: "@acme/extra"\n      optional: true\n`,
    )
    expect(entry.dependencies).toEqual([{ id: "@acme/shared" }, { id: "@acme/provider", version: "^1.2" }, { id: "@acme/extra", optional: true }])
  })

  it("reads the direct list form requires: [...]", async () => {
    const entry = await packEntry(`requires:\n  - "@acme/shared"\n  - "@acme/base"\n`)
    expect(entry.dependencies).toEqual([{ id: "@acme/shared" }, { id: "@acme/base" }])
  })

  it("writes no field when the app requires no app", async () => {
    expect("dependencies" in (await packEntry(""))).toBe(false)
    expect("dependencies" in (await packEntry(`requires:\n  browser: true\n`))).toBe(false)
  })

  it("fails on a malformed dependency instead of dropping it", async () => {
    const bad = await packEntryRaw(`requires:\n  apps:\n    - id: ""\n    - "@acme/shared"\n`)
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain("invalid 'requires' in APP.md")
    expect(bad.stderr).toContain("requires.apps[0].id")
    const badList = await packEntryRaw(`requires:\n  - "@acme/shared"\n  - ""\n`)
    expect(badList.code).toBe(1)
    expect(badList.stderr).toContain("requires[1]")
    const badRange = await packEntryRaw(`requires:\n  apps:\n    - id: "@acme/shared"\n      version: 1\n`)
    expect(badRange.code).toBe(1)
    expect(badRange.stderr).toContain("requires.apps[0].version")
  })
})
