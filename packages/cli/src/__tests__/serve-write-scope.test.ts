/**
 * `commandSandboxWrites` must survive the daemon's own path from an
 * `agent_start` request to the adapter spawn: `buildRuntimeStartOptions` (what
 * `serve.ts` hands to `runtime.start`) -> the harness runtime ->
 * `wrapAgentCliSpawn`. The second test runs that whole chain for real on
 * macOS with a tiny stand-in process instead of an agent.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createAgentCliRuntime, type AgentCliDefinition } from "@agentproto/harness"
import { buildRuntimeStartOptions } from "../commands/serve/runtime-start-options.js"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const mk = (parent: string, prefix: string) => {
  const d = realpathSync(mkdtempSync(join(parent, prefix)))
  dirs.push(d)
  return d
}

describe("serve.ts start options", () => {
  it("forwards commandSandboxWrites next to commandSandbox, and omits it when not requested", () => {
    const on = buildRuntimeStartOptions(
      { cwd: "/w", commandSandbox: "workspace", commandSandboxWrites: "workspace" },
      {},
    )
    expect(on).toMatchObject({ commandSandbox: "workspace", commandSandboxWrites: "workspace" })
    const off = buildRuntimeStartOptions({ cwd: "/w", commandSandbox: "workspace" }, {})
    expect("commandSandboxWrites" in off).toBe(false)
  })
})

const canRun = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && existsSync("/var/tmp")

describe.skipIf(!canRun)("real launch chain with a stand-in process", () => {
  async function probe(writes: boolean): Promise<boolean> {
    const ws = mk(tmpdir(), "chain-ws-")
    // /var/tmp is not one of the OS scratch dirs the sandbox leaves writable.
    const outside = mk("/var/tmp", "chain-outside-")
    const target = join(outside, "probe.txt")
    mkdirSync(join(ws, "x"), { recursive: true })
    const def = {
      name: "standin",
      id: "standin",
      description: "stand-in process",
      version: "0.0.0",
      bin: "/bin/sh",
      bin_args: ["-c", `echo hi > '${target}'; echo hi > '${ws}/inside.txt'; sleep 0.3`],
      install: [{ method: "brew", package: "none" }],
      version_check: { cmd: "true", parse: "(.*)", range: "*", timeout_ms: 1000 },
      sandbox: "./SANDBOX.md",
      protocol: "acp",
      acp: "./standin.ACP.md",
    } as unknown as AgentCliDefinition
    const runtime = createAgentCliRuntime(def)
    const opts = buildRuntimeStartOptions(
      {
        cwd: ws,
        commandSandbox: "workspace",
        ...(writes ? { commandSandboxWrites: "workspace" as const } : {}),
      },
      {},
    )
    const session = await runtime.start(opts as never).catch(() => undefined)
    await new Promise(r => setTimeout(r, 1000))
    await session?.close().catch(() => undefined)
    // The workspace write always works; report whether the outside one did.
    expect(existsSync(join(ws, "inside.txt"))).toBe(true)
    return existsSync(target)
  }

  it("refuses a write outside the workspace with the field", async () => {
    expect(await probe(true)).toBe(false)
  }, 20_000)

  it("allows the same write without the field", async () => {
    expect(await probe(false)).toBe(true)
  }, 20_000)
})
