import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineAgent } from "@agentproto/agent"
import { defineApp } from "../define-app.js"
import { loadAppHandle, peekAppUi } from "../load-app.js"

const MARK = "__appFrontMatterMark"
const g = globalThis as Record<string, unknown>
const script = `({ id: (globalThis.${MARK} = true, "@t/x") })`

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "front-matter-yaml-"))
})
afterEach(async () => {
  delete g[MARK]
  await rm(root, { recursive: true, force: true })
})

async function appWithHeader(language: string): Promise<string> {
  const dir = join(root, `app-${language}`)
  await mkdir(join(dir, ".agentproto"), { recursive: true })
  await writeFile(join(dir, ".agentproto", "APP.md"), `---${language}\n${script}\n---\nbody\n`, "utf8")
  return dir
}

describe("APP.md front matter is read as YAML only", () => {
  it.each(["js", "javascript"])("loadAppHandle refuses a `---%s` header and runs nothing", async language => {
    const dir = await appWithHeader(language)
    await expect(loadAppHandle(dir)).rejects.toThrow(/YAML/)
    expect(g[MARK]).toBeUndefined()
  })

  it.each(["js", "javascript"])("peekAppUi refuses a `---%s` header and runs nothing", async language => {
    const dir = await appWithHeader(language)
    await expect(peekAppUi(dir)).rejects.toThrow(/YAML/)
    expect(g[MARK]).toBeUndefined()
  })

  it("emit keeps a description that starts with a script header as text, and runs nothing", async () => {
    const description = `---js\n${script}\n---\ntext`
    const dir = join(root, "emitted")
    await defineApp({
      id: "@t/emitted",
      name: "Emitted",
      description,
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5" }), body: "Work." }],
    }).emit(dir)
    expect(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).toContain(`---js\n${script}`)
    expect(g[MARK]).toBeUndefined()
  })
})
