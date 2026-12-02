/**
 * `agentproto app data init-root <path>`: the ONLY writer of the AIP-53
 * root marker. Pure local file operation (no daemon, no registry): it
 * creates `.agentproto-data-root.json` (a fresh root id) at the path,
 * creating the directory when missing; a root that already carries a
 * marker keeps it, never overwritten. Everything happens under a temp
 * dir, so no real data root is touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runApp, runAppData, runAppDataInitRoot } from "../commands/app"

let dir: string
let stdoutText: string
let stderrText: string

beforeEach(() => {
  stdoutText = ""
  stderrText = ""
  vi.spyOn(process.stdout, "write").mockImplementation((text: string | Uint8Array) => {
    stdoutText += typeof text === "string" ? text : Buffer.from(text).toString()
    return true
  })
  vi.spyOn(process.stderr, "write").mockImplementation((text: string | Uint8Array) => {
    stderrText += typeof text === "string" ? text : Buffer.from(text).toString()
    return true
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

describe("agentproto app data init-root", () => {
  it("writes the root marker, creating the directory", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-data-init-root-"))
    const root = join(dir, "nested", "data-root")
    const code = await runAppDataInitRoot([root])
    expect(code).toBe(0)
    expect(stdoutText).toContain(`initialized data root ${root}`)
    const marker = JSON.parse(await readFile(join(root, ".agentproto-data-root.json"), "utf8"))
    expect(typeof marker.id).toBe("string")
    expect(marker.id.length).toBeGreaterThan(0)
    expect(typeof marker.createdAt).toBe("string")
    expect(stdoutText).toContain(`root id: ${marker.id}`)
  })

  it("is idempotent: an existing marker is kept, never overwritten", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-data-init-root-"))
    const root = join(dir, "data-root")
    expect(await runAppDataInitRoot([root])).toBe(0)
    const first = await readFile(join(root, ".agentproto-data-root.json"), "utf8")
    expect(await runAppDataInitRoot([root])).toBe(0)
    expect(stdoutText).toContain("already an initialized data root (marker kept, not overwritten)")
    expect(await readFile(join(root, ".agentproto-data-root.json"), "utf8")).toBe(first)
  })

  it("resolves a path relative to the cwd", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-data-init-root-"))
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(dir)
    expect(await runAppDataInitRoot(["./data-root"])).toBe(0)
    cwdSpy.mockRestore()
    const marker = JSON.parse(await readFile(join(dir, "data-root", ".agentproto-data-root.json"), "utf8"))
    expect(typeof marker.id).toBe("string")
  })

  it("refuses a path that exists as a file", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-data-init-root-"))
    const file = join(dir, "not-a-dir")
    await writeFile(file, "x")
    expect(await runAppDataInitRoot([file])).toBe(1)
    expect(stderrText).toContain("could not create")
    expect(stderrText).toContain("EEXIST")
  })

  it("requires a path", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-data-init-root-"))
    expect(await runAppDataInitRoot([])).toBe(2)
    expect(stderrText).toContain("<path> is required")
  })

  it("runApp dispatches the data subverb, and refuses unknown ones", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-data-init-root-"))
    const root = join(dir, "data-root")
    expect(await runApp(["data", "init-root", root])).toBe(0)
    expect(stdoutText).toContain(`initialized data root ${root}`)
    expect(await runApp(["data", "nonsense"])).toBe(2)
    expect(stderrText).toContain("unknown sub-command 'nonsense'")
    expect(await runAppData([])).toBe(2)
    expect(stderrText).toContain("unknown sub-command")
  })
})
