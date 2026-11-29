import { spawn } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { initStore, openStore } from "@agentproto/collect/node"
import { type FakeServer, FAKE, PACKAGE_ROOT, cleanStores, startServer, workdir, writeRecipe } from "./helpers"

// The binary the package ships: the `bin` entry of package.json, in the built `dist/`.
const PKG = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { bin: Record<string, string>; files: string[] }
const BIN = join(PACKAGE_ROOT, PKG.bin.collect!)

function run(args: string[], cwd: string, env: Record<string, string> = {}, opts: { slowReader?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env } })
    let stdout = ""
    let stderr = ""
    if (opts.slowReader) {
      // A reader that is slow to start and then slow to read: the pipe fills up and the writer must wait.
      child.stdout.pause()
      setTimeout(() => child.stdout.resume(), 800)
    }
    child.stdout.on("data", (c) => (stdout += c))
    child.stderr.on("data", (c) => (stderr += c))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

describe("collect binary", () => {
  let server: FakeServer
  beforeAll(async () => {
    server = await startServer()
  })
  afterAll(async () => {
    await server?.close()
    cleanStores()
  })

  it("ships the declared bin: built, executable, with a shebang, and inside `files`", () => {
    expect(existsSync(BIN), `${BIN} is missing: run the build first`).toBe(true)
    expect(readFileSync(BIN, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true)
    expect(statSync(BIN).mode & 0o111).not.toBe(0)
    expect(PKG.files).toContain("dist")
    expect(PKG.bin.collect!.startsWith("./dist/")).toBe(true)
  })

  it("prints its version and help", async () => {
    const dir = workdir("bin-help")
    expect((await run(["--version"], dir)).stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
    const help = await run(["--help"], dir)
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("reparse")
  })

  it("init, run, export and exit codes through the real process", async () => {
    const dir = workdir("bin-run")
    expect((await run(["init", "store"], dir)).code).toBe(0)
    const recipe = writeRecipe(dir, server.base, ["alpha", "missing"])
    const partial = await run(["run", recipe, "--store", "store", "--rate-ms", "0"], dir)
    expect(partial.code).toBe(1)
    expect(partial.stderr).toContain("[run.start]")
    const exp = await run(["export", "--store", "store"], dir)
    expect(exp.code).toBe(0)
    expect(exp.stdout.trim().split("\n")).toHaveLength(2)
    expect((await run(["connectors", "--connector", FAKE, "--json"], dir)).code).toBe(0)
    expect((await run(["bogus"], dir)).code).toBe(2)
    expect((await run(["runs", "--store", "absent"], dir)).code).toBe(3)
  }, 30_000)

  it("does not truncate a large export through a pipe", async () => {
    const dir = workdir("bin-pipe")
    const store = await initStore(join(dir, "store"))
    const text = "x".repeat(200_000)
    const count = 40
    for (let i = 0; i < count; i++) {
      await store.upsertItem({ id: `fake:big-${i}`, source: "fake", kind: "post", subjects: [], text, firstSeenAt: "2026-01-01T00:00:00.000Z" })
    }
    const r = await run(["export", "--store", "store"], dir)
    expect(r.code).toBe(0)
    const lines = r.stdout.trim().split("\n")
    expect(lines).toHaveLength(count)
    for (const l of lines) expect(JSON.parse(l).text).toHaveLength(200_000)
  })
  it("a large export survives a slow reader", async () => {
    const dir = workdir("bin-slow")
    const store = await initStore(join(dir, "store"))
    const text = "y".repeat(200_000)
    for (let i = 0; i < 30; i++) {
      await store.upsertItem({ id: `fake:slow-${i}`, source: "fake", kind: "post", subjects: [], text, firstSeenAt: "2026-01-01T00:00:00.000Z" })
    }
    const r = await run(["export", "--store", "store"], dir, {}, { slowReader: true })
    expect(r.code).toBe(0)
    expect(r.stdout.trim().split("\n")).toHaveLength(30)
  })

  it.each(["SIGINT", "SIGTERM"] as const)("reparse stops cleanly on %s, exit 1, nothing left locked", async (signal) => {
    const dir = workdir(`bin-${signal}`)
    const queries = Array.from({ length: 40 }, (_, i) => `q${i}`)
    const recipe = writeRecipe(dir, server.base, queries)
    expect((await run(["init", "store"], dir)).code).toBe(0)
    expect((await run(["run", recipe, "--store", "store", "--rate-ms", "0", "--quiet"], dir)).code).toBe(0)
    const child = spawn(process.execPath, [BIN, "reparse", "--store", "store", "--into", "rebuilt", "--connector", FAKE], {
      cwd: dir,
      env: { ...process.env, FAKE_PARSE_DELAY_MS: "40" },
    })
    let stderr = ""
    const started = new Promise<void>((resolve) =>
      child.stderr.on("data", (c) => {
        stderr += c
        if (stderr.includes("[reparse]")) resolve()
      }),
    )
    const closed = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)))
    await started
    child.kill(signal)
    expect(await closed).toBe(1)
    expect(stderr).toContain("interrupted")
    // Both stores can be locked again: nothing was left behind.
    for (const path of [join(dir, "store"), join(dir, "rebuilt")]) {
      const lock = await (await openStore(path)).acquireLock()
      await lock.release()
    }
  }, 30_000)
})
