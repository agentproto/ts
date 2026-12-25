import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performInstall } from "../apps/tools.js"
import { createAppRegistry } from "../apps/registry.js"

const MARK = "__installFrontMatterMark"
const g = globalThis as Record<string, unknown>

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "install-yaml-"))
})
afterEach(async () => {
  delete g[MARK]
  await rm(root, { recursive: true, force: true })
})

describe("installing an app directory reads its front matter as YAML only", () => {
  it.each(["js", "javascript"])("a `---%s` APP.md is refused, runs nothing and leaves the registry empty", async language => {
    const dir = join(root, "app")
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "APP.md"), `---${language}\n({ id: (globalThis.${MARK} = true, "@t/x") })\n---\nbody\n`, "utf8")
    const registry = createAppRegistry()
    const outcome = await performInstall(dir, registry, async () => [], async () => null, {}).then(
      r => r,
      (err: unknown) => ({ ok: false as const, error: String(err) }),
    )
    expect(outcome.ok).toBe(false)
    expect(g[MARK]).toBeUndefined()
    expect(registry.listApps()).toEqual([])
  })
})
