import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { saveConfig } from "../save-config.js"

describe.skipIf(process.platform === "win32")("saveConfig file mode", () => {
  let dir: string
  let path: string
  const mode = async () => (await stat(path)).mode & 0o777

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "save-config-mode-"))
    path = join(dir, "config.json")
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("creates a new file with mode 0600", async () => {
    await saveConfig({}, path)
    expect(await mode()).toBe(0o600)
  })

  it("tightens an existing 0644 file to 0600", async () => {
    await writeFile(path, "{}\n")
    await chmod(path, 0o644)
    await saveConfig({}, path)
    expect(await mode()).toBe(0o600)
  })

  it("keeps an existing stricter 0400 file at 0400", async () => {
    await writeFile(path, "{}\n")
    await chmod(path, 0o400)
    await saveConfig({}, path)
    expect(await mode()).toBe(0o400)
  })

  it("writes the same content whatever the mode", async () => {
    await saveConfig({}, path)
    const fresh = await readFile(path, "utf8")
    await chmod(path, 0o400)
    await saveConfig({}, path)
    expect(await readFile(path, "utf8")).toBe(fresh)
    expect(JSON.parse(fresh)).toEqual({ version: 1 })
  })
})
