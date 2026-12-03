import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dataDirEnvWarning, scanDataDirEnvUsage } from "../data-dir-env-usage.js"

describe("scanDataDirEnvUsage", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "data-env-"))
    await mkdir(join(dir, "scripts"), { recursive: true })
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("finds a script that reads the variable", async () => {
    await writeFile(join(dir, "scripts", "a.mjs"), "const d = process.env.AGENTPROTO_APP_DATA_DIR\n")
    const usage = await scanDataDirEnvUsage(dir)
    expect(usage.reads).toBe(true)
    expect(dataDirEnvWarning(usage)).toBeUndefined()
  })

  it("warns when scripts compute their own folder and never read it", async () => {
    await writeFile(join(dir, "scripts", "a.mjs"), "const d = join(APP_ROOT, 'data')\n")
    const usage = await scanDataDirEnvUsage(dir)
    expect(usage).toEqual({ scanned: 1, ownDataPaths: 1, reads: false })
    expect(dataDirEnvWarning(usage)).toContain("AGENTPROTO_APP_DATA_DIR")
  })

  it("is app-wide: one file builds a data path, another reads the variable", async () => {
    await writeFile(join(dir, "scripts", "a.mjs"), "const d = join(APP_ROOT, 'data')\n")
    await writeFile(join(dir, "scripts", "b.mjs"), "const e = process.env.AGENTPROTO_APP_DATA_DIR\n")
    const usage = await scanDataDirEnvUsage(dir)
    expect(usage.reads).toBe(true)
    expect(dataDirEnvWarning(usage)).toBeUndefined()
  })

  it("ignores tests and vendored folders", async () => {
    await writeFile(join(dir, "scripts", "a.mjs"), "const d = 1\n")
    await writeFile(join(dir, "scripts", "a.test.mjs"), "AGENTPROTO_APP_DATA_DIR\n")
    await mkdir(join(dir, "node_modules", "x"), { recursive: true })
    await writeFile(join(dir, "node_modules", "x", "i.js"), "AGENTPROTO_APP_DATA_DIR\n")
    expect((await scanDataDirEnvUsage(dir)).reads).toBe(false)
  })

  it("stays quiet when scripts never touch a data folder", async () => {
    await writeFile(join(dir, "scripts", "verify.mjs"), "console.log('ok')\n")
    const usage = await scanDataDirEnvUsage(dir)
    expect(usage).toEqual({ scanned: 1, ownDataPaths: 0, reads: false })
    expect(dataDirEnvWarning(usage)).toBeUndefined()
  })

  it("stays quiet for an app without any script", async () => {
    await writeFile(join(dir, "README.md"), "no code\n")
    const usage = await scanDataDirEnvUsage(dir)
    expect(usage.scanned).toBe(0)
    expect(dataDirEnvWarning(usage)).toBeUndefined()
  })
})
