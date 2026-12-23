import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { writeFileAtomic } from "./atomic-write.js"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "atomic-write-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("writeFileAtomic", () => {
  it("writes an owner-only file, replaces an older one and leaves no temp file", async () => {
    const file = join(dir, "a.json")
    await writeFile(file, "old", { mode: 0o644 })
    await writeFileAtomic(file, '{"v":2}')
    expect(await readFile(file, "utf8")).toBe('{"v":2}')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readdir(dir)).toEqual(["a.json"])
  })

  it("removes its temp file and rethrows when the rename fails", async () => {
    // A non-empty directory at the target path makes the rename fail deterministically.
    const file = join(dir, "blocked.json")
    await mkdir(join(file, "child"), { recursive: true })
    await expect(writeFileAtomic(file, "x")).rejects.toThrow()
    expect(await readdir(dir)).toEqual(["blocked.json"])
  })
})
