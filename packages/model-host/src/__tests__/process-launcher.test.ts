import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { LaunchedServer, LocalServeSpec } from "../local-driver"
import { DEFAULT_COMMANDS, ProcessLauncher } from "../process-launcher"

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "helpers", "fake-engine.mjs")

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

let dir: string
let live: LaunchedServer[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mh-launch-"))
  live = []
})
afterEach(async () => {
  await Promise.all(live.map((s) => s.stop()))
  await rm(dir, { recursive: true, force: true })
})

const fakeCommands = {
  "llama-server": (s: LocalServeSpec) => ({ command: process.execPath, args: [FAKE, "--port", String(s.port)] }),
}
async function until(cond: () => Promise<boolean> | boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await cond()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("timeout")
}
const quick = { maxRestarts: 2, baseDelayMs: 10, maxDelayMs: 20, windowMs: 60_000 }

describe("DEFAULT_COMMANDS", () => {
  const spec = { engine: "llama-server", modelPath: "/m/a.gguf", port: 8081, args: ["-c", "4096"] } as const
  it("builds llama-server on loopback", () => {
    expect(DEFAULT_COMMANDS["llama-server"](spec)).toEqual({
      command: "llama-server",
      args: ["-m", "/m/a.gguf", "--host", "127.0.0.1", "--port", "8081", "-c", "4096"],
    })
  })
  it("builds the mlx server on loopback", () => {
    const c = DEFAULT_COMMANDS.mlx({ ...spec, engine: "mlx", modelPath: "/m/dir" })
    expect(c.command).toBe("mlx_lm.server")
    expect(c.args).toContain("127.0.0.1")
  })
})

describe("ProcessLauncher", () => {
  it("starts the engine, reports ready, journals, and stops it", async () => {
    const port = await freePort()
    const launcher = new ProcessLauncher({ logDir: dir, commands: fakeCommands, restart: quick })
    const s = await launcher.start({ engine: "llama-server", modelPath: "/m/a.gguf", port })
    live.push(s)
    await until(() => s.isReady())
    expect(s.baseUrl).toBe(`http://127.0.0.1:${port}`)
    await s.stop()
    expect(s.isAlive()).toBe(false)
    expect(await s.isReady()).toBe(false)
    const log = await readFile(join(dir, `llama-server-${port}.log`), "utf8")
    expect(log).toContain("[launcher] start")
    expect(log).toContain("fake engine up")
    expect(log).toContain("stop requested")
  })

  it("restarts after the process is killed", async () => {
    const port = await freePort()
    const launcher = new ProcessLauncher({ logDir: dir, commands: fakeCommands, restart: quick })
    const s = await launcher.start({ engine: "llama-server", modelPath: "/m/a.gguf", port })
    live.push(s)
    await until(() => s.isReady())
    const pid = (s as unknown as { child: { pid: number } }).child.pid
    process.kill(-pid, "SIGKILL")
    await until(async () => (await readFile(join(dir, `llama-server-${port}.log`), "utf8")).includes("restart 1/2"))
    await until(() => s.isReady())
    expect(s.isAlive()).toBe(true)
  })

  it("gives up after bounded restarts on a crash loop", async () => {
    const port = await freePort()
    const launcher = new ProcessLauncher({
      logDir: dir,
      commands: fakeCommands,
      restart: quick,
      env: { ...process.env, FAKE_MODE: "crash" },
    })
    const s = await launcher.start({ engine: "llama-server", modelPath: "/m/a.gguf", port })
    live.push(s)
    await until(() => !s.isAlive())
    expect(await s.isReady()).toBe(false)
    const log = await readFile(join(dir, `llama-server-${port}.log`), "utf8")
    expect(log).toContain("giving up")
    expect(log).toContain("fake engine crashing")
    expect(log.match(/\[launcher\] start/g)).toHaveLength(3)
  })

  it("treats a missing binary as a failure, not a crash of the caller", async () => {
    const port = await freePort()
    const launcher = new ProcessLauncher({
      logDir: dir,
      commands: { "llama-server": () => ({ command: join(dir, "no-such-binary"), args: [] }) },
      restart: quick,
    })
    const s = await launcher.start({ engine: "llama-server", modelPath: "/m/a.gguf", port })
    live.push(s)
    await until(() => !s.isAlive())
    expect(existsSync(join(dir, `llama-server-${port}.log`))).toBe(true)
  })
})
