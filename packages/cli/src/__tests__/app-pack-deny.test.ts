/**
 * `app pack --deny-file`: operator-supplied refusal rules (kept outside the
 * app) and the built-in working-notes names, through the CLI verb.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { runAppPack } from "../commands/app.js"

const tmpRoots: string[] = []

afterEach(async () => {
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
  vi.restoreAllMocks()
  delete process.env.AGENTPROTO_PACK_DENY_FILE
})

async function fixture(description = "A shop", extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "pack-deny-cli-"))
  tmpRoots.push(root)
  const appDir = join(root, "shop-app")
  await mkdir(join(appDir, ".agentproto", "ui"), { recursive: true })
  await writeFile(
    join(appDir, ".agentproto", "APP.md"),
    `---\nid: "@acme/shop-app"\nname: Shop App\nversion: 2.0.1\ndescription: ${description}\nui:\n  path: .agentproto/ui/index.html\n---\n# Shop\n`,
  )
  await writeFile(join(appDir, ".agentproto", "ui", "index.html"), "<!doctype html><html><body>shop</body></html>\n")
  for (const [rel, body] of Object.entries(extra)) await writeFile(join(appDir, rel), body)
  const rules = join(root, "deny.json")
  await writeFile(rules, JSON.stringify({ content: ["acme-private"], paths: ["reports/**"] }))
  return { root, appDir, rules }
}

async function run(args: string[]): Promise<{ code: number; stderr: string }> {
  const err: string[] = []
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  vi.spyOn(process.stderr, "write").mockImplementation((c) => {
    err.push(String(c))
    return true
  })
  const code = await runAppPack(args)
  return { code, stderr: err.join("") }
}

describe("app pack refusals", () => {
  it("packs a clean app with --deny-file", async () => {
    const { root, appDir, rules } = await fixture()
    const res = await run([appDir, "--release", "--out", join(root, "ok.agentapp"), "--deny-file", rules])
    expect(res.code).toBe(0)
    expect(existsSync(join(root, "ok.agentapp"))).toBe(true)
  })

  it("fails and lists the file when a shipped file matches a content pattern", async () => {
    const { root, appDir, rules } = await fixture("A shop", {
      "notes-file.txt": "see Acme-Private\n",
    })
    const res = await run([appDir, "--release", "--out", join(root, "x.agentapp"), "--deny-file", rules])
    expect(res.code).toBe(1)
    expect(res.stderr).toContain("notes-file.txt")
    expect(existsSync(join(root, "x.agentapp"))).toBe(false)
  })

  it("reads the rules from AGENTPROTO_PACK_DENY_FILE", async () => {
    const { root, appDir, rules } = await fixture("A shop", {
      "a.txt": "acme-private\n",
    })
    process.env.AGENTPROTO_PACK_DENY_FILE = rules
    const res = await run([appDir, "--out", join(root, "x.agentapp")])
    expect(res.code).toBe(1)
    expect(res.stderr).toContain("a.txt")
  })

  it("fails and removes the bundle when the store listing text matches", async () => {
    const { root, appDir, rules } = await fixture()
    // store/ is not packed, but its text is published in the catalog entry.
    await mkdir(join(appDir, "store"), { recursive: true })
    await writeFile(join(appDir, "store", "LISTING.md"), "Built with acme-private\n")
    const appMd = join(appDir, ".agentproto", "APP.md")
    const { readFile } = await import("node:fs/promises")
    await writeFile(
      appMd,
      (await readFile(appMd, "utf8")).replace("ui:\n", "store:\n  tagline: A shop\n  listing: store/LISTING.md\nui:\n"),
    )
    const outDir = join(root, "dist")
    const res = await run([appDir, "--release", "--entry", "--out", outDir, "--deny-file", rules])
    expect(res.code).toBe(1)
    expect(res.stderr).toContain("catalog entry")
    expect(existsSync(join(outDir, "shop-app-2.0.1.agentapp"))).toBe(false)
  })

  it("exits 2 on an unreadable or invalid rules file", async () => {
    const { root, appDir } = await fixture()
    const bad = join(root, "bad.json")
    await writeFile(bad, JSON.stringify({ content: ["("] }))
    expect((await run([appDir, "--deny-file", bad])).code).toBe(2)
    expect((await run([appDir, "--deny-file", join(root, "missing.json")])).code).toBe(2)
  })

  it("refuses a working-notes file in release mode without any rules file", async () => {
    const { root, appDir } = await fixture("A shop", { "TASK-BRIEF.md": "x\n" })
    const res = await run([appDir, "--release", "--out", join(root, "x.agentapp")])
    expect(res.code).toBe(1)
    expect(res.stderr).toContain("TASK-BRIEF.md")
  })
})
