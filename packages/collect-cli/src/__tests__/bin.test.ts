import { spawn, spawnSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { initStore } from "@agentproto/collect/node"
import { type FakeServer, FAKE, PACKAGE_ROOT, STORES, cleanStores, startServer, workdir, writeRecipe } from "./helpers"

// Built into its own directory: the gate builds `dist/` (clean) while tests run.
const BIN_DIR = join(STORES, `bin-${process.pid}`)
const BIN = join(BIN_DIR, "cli.js")

function run(args: string[], cwd: string, env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env } })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (c) => (stdout += c))
    child.stderr.on("data", (c) => (stderr += c))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

describe("collect binary", () => {
  let server: FakeServer
  beforeAll(async () => {
    const built = spawnSync(
      "pnpm",
      ["exec", "tsup", "src/cli.ts", "--no-config", "--format", "esm", "--out-dir", BIN_DIR, "--target", "es2022", "--external", "@agentproto/collect", "--external", "@agentproto/collect/node", "--external", "yaml", "--external", "zod"],
      { cwd: PACKAGE_ROOT, encoding: "utf8" },
    )
    if (built.status !== 0 || !existsSync(BIN)) throw new Error(`building the binary failed: ${built.stdout}${built.stderr}`)
    server = await startServer()
  })
  afterAll(async () => {
    await server?.close()
    rmSync(BIN_DIR, { recursive: true, force: true })
    cleanStores()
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
  })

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
})
