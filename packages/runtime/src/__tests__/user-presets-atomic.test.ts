import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { chmod, lstat, mkdir, readlink, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  deleteUserPreset,
  listUserPresets,
  loadUserPresets,
  saveUserPreset,
  touchUserPreset,
  userPresetsPath,
  UserPresetsFileError,
} from "../user-presets.js"

let previousHome: string | undefined
let home: string

beforeEach(async () => {
  previousHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-user-presets-atomic-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

async function plant(content: string): Promise<void> {
  await mkdir(dirname(userPresetsPath()), { recursive: true })
  await writeFile(userPresetsPath(), content)
}

describe("user presets: atomic writes", () => {
  it("never shows a reader an empty list while writes are in flight", async () => {
    await saveUserPreset({ id: "base", label: "Base" })
    let writing = true
    let reads = 0
    let empty = 0
    const reader = (async () => {
      while (writing) {
        const file = await loadUserPresets()
        reads++
        if (file.presets.length === 0) empty++
        await new Promise(r => setImmediate(r))
      }
    })()
    for (let i = 0; i < 150; i++) {
      await saveUserPreset({ id: "base", label: `Base ${i}`, tags: ["x".repeat(2000)] })
    }
    writing = false
    await reader
    expect(reads).toBeGreaterThan(10)
    expect(empty).toBe(0)
  })

  it("keeps every preset when saves run at the same time", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `p${i}`)
    await Promise.all(ids.map(id => saveUserPreset({ id, label: id })))
    const saved = (await listUserPresets()).map(p => p.id).sort()
    expect(saved).toEqual([...ids].sort())
  })

  it("keeps concurrent save, touch and delete consistent", async () => {
    await saveUserPreset({ id: "a", label: "A" })
    await saveUserPreset({ id: "b", label: "B" })
    await Promise.all([
      saveUserPreset({ id: "c", label: "C" }),
      touchUserPreset("a"),
      deleteUserPreset("b"),
      saveUserPreset({ id: "d", label: "D" }),
      touchUserPreset("a"),
    ])
    const presets = await listUserPresets()
    expect(presets.map(p => p.id).sort()).toEqual(["a", "c", "d"])
    expect(presets.find(p => p.id === "a")?.lastUsedAt).toBeDefined()
  })

  it("leaves no temporary file behind and keeps mode 0600", async () => {
    await saveUserPreset({ id: "a", label: "A" })
    await touchUserPreset("a")
    const names = await readdir(dirname(userPresetsPath()))
    expect(names.filter(n => n.endsWith(".tmp"))).toEqual([])
    expect((await stat(userPresetsPath())).mode & 0o777).toBe(0o600)
  })

  it("writes through a symlinked presets file and keeps the link", async () => {
    const real = join(home, "elsewhere.json")
    await writeFile(real, JSON.stringify({ version: 1, presets: [] }))
    await mkdir(dirname(userPresetsPath()), { recursive: true })
    await symlink(real, userPresetsPath())
    await saveUserPreset({ id: "a", label: "A" })
    expect((await stat(real)).isFile()).toBe(true)
    expect(JSON.parse(await readFile(real, "utf8")).presets).toHaveLength(1)
    expect((await lstat(userPresetsPath())).isSymbolicLink()).toBe(true)
  })
})

describe("user presets: symlink whose target is missing", () => {
  it("refuses to save, keeps the link and creates nothing", async () => {
    const missing = join(home, "not-there.json")
    await mkdir(dirname(userPresetsPath()), { recursive: true })
    await symlink(missing, userPresetsPath())
    await expect(saveUserPreset({ id: "a", label: "A" })).rejects.toThrow(/symbolic link whose target does not exist/)
    await expect(saveUserPreset({ id: "a", label: "A" })).rejects.toThrow(userPresetsPath())
    expect((await lstat(userPresetsPath())).isSymbolicLink()).toBe(true)
    expect(await readlink(userPresetsPath())).toBe(missing)
    await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(listUserPresets()).resolves.toEqual([])
    await expect(touchUserPreset("a")).resolves.toBeUndefined()
    await expect(deleteUserPreset("a")).resolves.toBe(false)
  })
})

describe("user presets: a rejected mutation does not block the queue", () => {
  it("lets the saves after a refused one run", async () => {
    await plant('{"version":1,"presets":[{"id":"keep"')
    const refused = saveUserPreset({ id: "first", label: "First" })
    const refusedDelete = deleteUserPreset("keep")
    const refusedAssertion = Promise.all([
      expect(refused).rejects.toBeInstanceOf(UserPresetsFileError),
      expect(refusedDelete).rejects.toBeInstanceOf(UserPresetsFileError),
    ])
    // Queued behind the refused ones; the file is repaired in between.
    const later = (async () => {
      await refusedAssertion
      await writeFile(userPresetsPath(), JSON.stringify({ version: 1, presets: [] }))
      await Promise.all([saveUserPreset({ id: "second", label: "Second" }), saveUserPreset({ id: "third", label: "Third" })])
    })()
    await later
    expect((await listUserPresets()).map(p => p.id).sort()).toEqual(["second", "third"])
  })
})

describe("user presets: a file that exists but cannot be read", () => {
  const damaged: Array<[string, string]> = [
    ["truncated JSON", '{"version":1,"presets":[{"id":"keep","label":"Keep"'],
    ["wrong shape", JSON.stringify({ version: 2, presets: "nope" })],
    ["empty file", ""],
  ]

  for (const [name, content] of damaged) {
    it(`refuses save and delete and leaves the bytes untouched (${name})`, async () => {
      await plant(content)
      const before = await readFile(userPresetsPath())
      await expect(saveUserPreset({ id: "new", label: "New" })).rejects.toBeInstanceOf(UserPresetsFileError)
      await expect(deleteUserPreset("keep")).rejects.toThrow(userPresetsPath())
      await expect(deleteUserPreset("keep")).rejects.toThrow(/Nothing was written/)
      await touchUserPreset("keep")
      expect((await readFile(userPresetsPath())).equals(before)).toBe(true)
    })

    it(`still reads as an empty list (${name})`, async () => {
      await plant(content)
      await expect(listUserPresets()).resolves.toEqual([])
    })
  }

  it("refuses to write when the file cannot be read for another reason", async () => {
    await plant(JSON.stringify({ version: 1, presets: [{ id: "keep", label: "Keep" }] }))
    await chmod(userPresetsPath(), 0o000)
    try {
      if (process.getuid?.() === 0) return // root reads it anyway
      await expect(saveUserPreset({ id: "new", label: "New" })).rejects.toBeInstanceOf(UserPresetsFileError)
    } finally {
      await chmod(userPresetsPath(), 0o600)
    }
    expect((await listUserPresets()).map(p => p.id)).toEqual(["keep"])
  })

  it("treats an absent file as empty: the first save works, touch and delete are no-ops", async () => {
    await expect(touchUserPreset("nope")).resolves.toBeUndefined()
    await expect(deleteUserPreset("nope")).resolves.toBe(false)
    await expect(saveUserPreset({ id: "first", label: "First" })).resolves.toBeUndefined()
    expect((await listUserPresets()).map(p => p.id)).toEqual(["first"])
  })
})
