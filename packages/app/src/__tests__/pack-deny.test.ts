import { afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AgentAppPackError, packApp, readDenyRules } from "../pack.js"

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

async function fixture(extra: Record<string, string> = {}): Promise<{ root: string; appDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "app-pack-deny-"))
  roots.push(root)
  const appDir = join(root, "demo-app")
  await mkdir(join(appDir, ".agentproto"), { recursive: true })
  await writeFile(join(appDir, ".agentproto", "APP.md"), "---\nid: demo-app\nversion: 1.0.0\n---\n# Demo\n")
  await writeFile(join(appDir, "readme-notes.txt"), "plain public text\n")
  for (const [rel, body] of Object.entries(extra)) {
    await mkdir(join(appDir, rel, ".."), { recursive: true })
    await writeFile(join(appDir, rel), body)
  }
  return { root, appDir }
}

async function packError(input: Parameters<typeof packApp>[0]): Promise<AgentAppPackError> {
  try {
    await packApp(input)
  } catch (err) {
    expect(err).toBeInstanceOf(AgentAppPackError)
    return err as AgentAppPackError
  }
  throw new Error("expected packApp to throw")
}

describe("packApp refusals", () => {
  it("passes a clean app with deny rules configured", async () => {
    const { root, appDir } = await fixture()
    const { manifest } = await packApp({
      appDir,
      out: join(root, "ok.agentapp"),
      release: true,
      deny: { paths: ["secret/**"], content: ["acme-private"] },
    })
    expect(manifest.files).toContain("readme-notes.txt")
  })

  it("refuses an internal working-notes file in release mode and names it", async () => {
    const { root, appDir } = await fixture({
      "TASK-BRIEF.md": "internal working notes\n",
    })
    const err = await packError({
      appDir,
      out: join(root, "x.agentapp"),
      release: true,
    })
    expect(err.code).toBe("forbidden-content")
    expect(err.message).toContain("TASK-BRIEF.md")
  })

  it("does not apply the built-in names outside release mode", async () => {
    const { root, appDir } = await fixture({ "TASK-BRIEF.md": "x\n" })
    const { manifest } = await packApp({
      appDir,
      out: join(root, "dev.agentapp"),
    })
    expect(manifest.files).toContain("TASK-BRIEF.md")
  })

  it("refuses a file re-added by package.include", async () => {
    const { root, appDir } = await fixture({ "HANDOFF-1.md": "x\n" })
    await writeFile(
      join(appDir, ".agentproto", "APP.md"),
      "---\nid: demo-app\nversion: 1.0.0\npackage:\n  include:\n    - HANDOFF-1.md\n---\n# Demo\n",
    )
    const err = await packError({
      appDir,
      out: join(root, "x.agentapp"),
      release: true,
    })
    expect(err.code).toBe("forbidden-content")
  })

  it("refuses a content pattern found in a shipped text file, without echoing the text", async () => {
    const { root, appDir } = await fixture({
      "src/a.mjs": "// ships to users\nconst note = 'Acme-Private roadmap'\n",
    })
    const err = await packError({
      appDir,
      out: join(root, "x.agentapp"),
      release: true,
      deny: { content: ["acme-private"] },
    })
    expect(err.code).toBe("forbidden-content")
    expect(err.message).toContain("src/a.mjs")
    expect(err.message).toContain("acme-private") // the rule, not the matched text
    expect(err.message).not.toContain("roadmap")
  })

  it("refuses a content pattern in a file name, and a path glob", async () => {
    const { root, appDir } = await fixture({
      "src/acme-private.mjs": "export {}\n",
      "reports/r.md": "x\n",
    })
    const byName = await packError({
      appDir,
      out: join(root, "a.agentapp"),
      deny: { content: ["acme-private"] },
    })
    expect(byName.message).toContain("src/acme-private.mjs")
    const byGlob = await packError({
      appDir,
      out: join(root, "b.agentapp"),
      deny: { paths: ["reports/**"] },
    })
    expect(byGlob.message).toContain("reports/r.md")
  })

  it("lists every offending file in one error", async () => {
    const { root, appDir } = await fixture({
      "a.md": "acme-private\n",
      "b.md": "ACME-PRIVATE\n",
    })
    const err = await packError({
      appDir,
      out: join(root, "x.agentapp"),
      deny: { content: ["acme-private"] },
    })
    expect(err.message).toContain("a.md")
    expect(err.message).toContain("b.md")
  })

  it("ignores files release mode already excludes (tests, ui sources)", async () => {
    const { root, appDir } = await fixture({
      "tests/t.mjs": "acme-private\n",
      "ui/src/x.ts": "acme-private\n",
    })
    const { manifest } = await packApp({
      appDir,
      out: join(root, "ok.agentapp"),
      release: true,
      deny: { content: ["acme-private"] },
    })
    expect(manifest.files.some((f) => f.startsWith("tests/"))).toBe(false)
  })

  it("skips binary files when scanning content", async () => {
    const { root, appDir } = await fixture()
    await writeFile(join(appDir, "blob.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("acme-private")]))
    const { manifest } = await packApp({
      appDir,
      out: join(root, "ok.agentapp"),
      deny: { content: ["acme-private"] },
    })
    expect(manifest.files).toContain("blob.bin")
  })
})

describe("packApp refusals: review follow-ups", () => {
  it("matches the built-in working-notes names regardless of case", async () => {
    const { root, appDir } = await fixture({ "task-brief.md": "x\n", "handoff.md": "x\n" })
    const err = await packError({ appDir, out: join(root, "x.agentapp"), release: true })
    expect(err.message).toContain("task-brief.md")
    expect(err.message).toContain("handoff.md")
  })

  it("keeps the operator's own path globs case-sensitive", async () => {
    const { root, appDir } = await fixture({ "reports/r.md": "x\n" })
    const { manifest } = await packApp({ appDir, out: join(root, "ok.agentapp"), deny: { paths: ["Reports/**"] } })
    expect(manifest.files).toContain("reports/r.md")
  })

  it("fails closed on a text file too large to scan when content rules are set", async () => {
    const { root, appDir } = await fixture()
    await writeFile(join(appDir, "big.txt"), "a".repeat(8 * 1024 * 1024 + 1))
    const err = await packError({ appDir, out: join(root, "x.agentapp"), deny: { content: ["acme-private"] } })
    expect(err.code).toBe("forbidden-content")
    expect(err.message).toContain("big.txt")
    expect(err.message).toContain("unscannable")
    // No content rules, no scan, no refusal.
    const { manifest } = await packApp({ appDir, out: join(root, "ok.agentapp") })
    expect(manifest.files).toContain("big.txt")
  })

  it("treats a file whose content equals an internal marker word as ordinary text", async () => {
    const { root, appDir } = await fixture({ "a.txt": "binary", "b.txt": "too-large" })
    const err = await packError({ appDir, out: join(root, "x.agentapp"), deny: { content: ["binary", "too-large"] } })
    expect(err.message).toContain("a.txt")
    expect(err.message).toContain("b.txt")
  })

  it("still skips a large binary file", async () => {
    const { root, appDir } = await fixture()
    await writeFile(join(appDir, "big.bin"), Buffer.alloc(8 * 1024 * 1024 + 1))
    const { manifest } = await packApp({ appDir, out: join(root, "ok.agentapp"), deny: { content: ["acme-private"] } })
    expect(manifest.files).toContain("big.bin")
  })

  it("scans APP.md before ui.build is stripped (a refused name only in ui.build is refused)", async () => {
    const { root, appDir } = await fixture()
    await writeFile(
      join(appDir, ".agentproto", "APP.md"),
      "---\nid: demo-app\nversion: 1.0.0\nui:\n  path: .agentproto/ui/index.html\n  build:\n    command: build-acme-private\n---\n# Demo\n",
    )
    await mkdir(join(appDir, ".agentproto", "ui"), { recursive: true })
    await writeFile(join(appDir, ".agentproto", "ui", "index.html"), "<html></html>\n")
    const err = await packError({
      appDir,
      out: join(root, "x.agentapp"),
      release: true,
      deny: { content: ["acme-private"] },
    })
    expect(err.message).toContain(".agentproto/APP.md")
  })
})

describe("readDenyRules", () => {
  it("accepts a well-formed object and nothing", () => {
    expect(readDenyRules(undefined)).toEqual({})
    expect(readDenyRules({ paths: ["a/**"], content: ["x+"] })).toEqual({
      paths: ["a/**"],
      content: ["x+"],
    })
  })
  it("rejects a bad shape or an invalid regular expression", () => {
    expect(() => readDenyRules([])).toThrow(/object/)
    expect(() => readDenyRules({ paths: [""] })).toThrow(/non-empty/)
    expect(() => readDenyRules({ content: ["("] })).toThrow(/invalid regular expression/)
  })
})
