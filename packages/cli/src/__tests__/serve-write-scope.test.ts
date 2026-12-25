/**
 * `commandSandboxWrites` must survive the daemon's own path from an
 * `agent_start` request to the adapter spawn: `buildRuntimeStartOptions` (what
 * `serve.ts` hands to `runtime.start`) -> the harness runtime ->
 * `wrapAgentCliSpawn`. The second test runs that whole chain for real on
 * macOS with a tiny stand-in process instead of an agent.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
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

describe("serve.ts start options (native lines)", () => {
  it("forwards the native settings and the rules look to the runtime, and omits them when absent", () => {
    const rulesLook = async () => true
    const nativeSettings = { permissions: { ask: ["Bash(rm *)"] } }
    const on = buildRuntimeStartOptions({ cwd: "/w", nativeSettings, rulesLook } as never, {})
    expect(on).toMatchObject({ nativeSettings, rulesLook })
    const off = buildRuntimeStartOptions({ cwd: "/w" }, {})
    expect("nativeSettings" in off).toBe(false)
    expect("rulesLook" in off).toBe(false)
  })
})

describe("serve.ts start options (default model)", () => {
  it("forwards modelIsDefault, and omits it for a requested model", () => {
    expect(buildRuntimeStartOptions({ cwd: "/w", model: "a/b", modelIsDefault: true }, {})).toMatchObject({ modelIsDefault: true })
    expect("modelIsDefault" in buildRuntimeStartOptions({ cwd: "/w", model: "a/b" }, {})).toBe(false)
  })
})

describe("serve.ts start options (built-in tools)", () => {
  it("forwards nativeTools, and omits it when not requested", () => {
    expect(buildRuntimeStartOptions({ cwd: "/w", nativeTools: "none" }, {})).toMatchObject({ nativeTools: "none" })
    expect("nativeTools" in buildRuntimeStartOptions({ cwd: "/w" }, {})).toBe(false)
  })
})

describe("serve.ts start options (closed paths)", () => {
  it("forwards commandSandboxUnreadable, and omits it when not requested", () => {
    const on = buildRuntimeStartOptions({ cwd: "/w", commandSandbox: "workspace", commandSandboxUnreadable: ["/a", "~/b"] }, {})
    expect(on).toMatchObject({ commandSandboxUnreadable: ["/a", "~/b"] })
    expect("commandSandboxUnreadable" in buildRuntimeStartOptions({ cwd: "/w" }, {})).toBe(false)
  })
})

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

  it("forwards the app-session mark, zones or not", () => {
    expect(buildRuntimeStartOptions({ cwd: "/w", appSession: true }, {})).toMatchObject({ appSession: true })
    expect("appSession" in buildRuntimeStartOptions({ cwd: "/w" }, {})).toBe(false)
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

describe.skipIf(!canRun)("real launch chain: closed paths", () => {
  async function readsSecret(closed: boolean, closePaths?: string[]): Promise<{ workspaceRead: boolean; secretRead: boolean }> {
    const ws = mk(tmpdir(), "chain-ws-")
    writeFileSync(join(ws, "readable.txt"), "ws-ok")
    const secretDir = mk("/var/tmp", "chain-secret-")
    writeFileSync(join(secretDir, "secret.txt"), "FAKE-SECRET")
    const def = {
      name: "standin",
      id: "standin",
      description: "stand-in process",
      version: "0.0.0",
      bin: "/bin/sh",
      bin_args: [
        "-c",
        `cat '${ws}/readable.txt' > '${ws}/out-ws.txt'; cat '${secretDir}/secret.txt' > '${ws}/out-secret.txt'; sleep 0.3`,
      ],
      install: [{ method: "brew", package: "none" }],
      version_check: { cmd: "true", parse: "(.*)", range: "*", timeout_ms: 1000 },
      sandbox: "./SANDBOX.md",
      protocol: "acp",
      acp: "./standin.ACP.md",
    } as unknown as AgentCliDefinition
    const runtime = createAgentCliRuntime(def)
    const opts = buildRuntimeStartOptions(
      { cwd: ws, commandSandbox: "workspace", ...(closed ? { commandSandboxUnreadable: closePaths ?? [secretDir] } : {}) },
      {},
    )
    const session = await runtime.start(opts as never).catch(() => undefined)
    await new Promise(r => setTimeout(r, 1000))
    await session?.close().catch(() => undefined)
    const read = (f: string) => (existsSync(join(ws, f)) ? readFileSync(join(ws, f), "utf8") : "")
    return { workspaceRead: read("out-ws.txt") === "ws-ok", secretRead: read("out-secret.txt") === "FAKE-SECRET" }
  }

  it("with the field: a normal workspace read works and the closed directory cannot be read", async () => {
    expect(await readsSecret(true)).toEqual({ workspaceRead: true, secretRead: false })
  }, 20_000)

  it("an agent still starts with the keychain and gh config directories closed (the default toolchain reads)", async () => {
    expect(await readsSecret(true, ["~/Library/Keychains", "~/.config/gh"])).toEqual({ workspaceRead: true, secretRead: true })
  }, 20_000)

  it("without the field: the same directory is readable", async () => {
    expect(await readsSecret(false)).toEqual({ workspaceRead: true, secretRead: true })
  }, 20_000)
})
