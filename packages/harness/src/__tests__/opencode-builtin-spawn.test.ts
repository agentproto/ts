import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { PassThrough } from "node:stream"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ChildProcess } from "node:child_process"

/** The spawn path itself: the ask lines reach the inline config of a real `start`, with the built-in agents of the pinned version. */

const spawnCalls: Array<{ bin: string; args: string[]; env: Record<string, string> }> = []

function fakeChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill: vi.fn(),
  }) as unknown as ChildProcess
  queueMicrotask(() => child.emit("spawn"))
  return child
}

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: vi.fn((bin: string, args: string[], opts: { env: Record<string, string> }) => {
      spawnCalls.push({ bin, args, env: opts.env })
      return fakeChild()
    }),
  }
})

vi.mock("@agentproto/acp/client", () => ({
  createAcpClient: vi.fn(async () => ({
    agentCapabilities: {},
    async newSession() {
      return { sessionId: "sess-1" }
    },
  })),
}))

const { defineHarness, createAgentCliRuntime } = await import("../define-agent-cli.js")
import type { AgentCliDefinition, ResolvedAuthSpec } from "../types.js"
import { agentCliFrontmatterSchema } from "../schema.js"

const opencodeLike = (): AgentCliDefinition => ({
  name: "opencode",
  id: "opencode",
  description: "test double",
  version: "0.1.0",
  bin: "npx",
  bin_args: ["-y", "@opencode/cli@2.6.7", "--print-logs", "--log-level", "error", "acp"],
  install: [{ method: "npm", package: "opencode-ai" }],
  version_check: { cmd: "opencode --version", parse: "(\\d+)", range: ">=0.0.0" },
  auth: { ref: "./SECRETS.md", state: { env: ["OPENCODE_API_KEY"] } },
  credentialDataHome: { env: "XDG_DATA_HOME" },
  sandbox: "./SANDBOX.md",
  protocol: "acp",
  acp: "./opencode-acp.ACP.md",
})

describe("ask lines through the real spawn", () => {
  beforeEach(() => { spawnCalls.length = 0 })
  const start = async (definition: AgentCliDefinition) => {
    const runtime = createAgentCliRuntime(defineHarness(definition))
    await runtime.start({ cwd: "/scratch", nativeSettings: { permissions: { ask: ["edit"] } } })
    return spawnCalls[0]!.env.OPENCODE_CONFIG_CONTENT
  }

  it("the pinned version: an agent that refuses `edit` gets its refusal back in the inline config", async () => {
    const env = JSON.parse((await start(opencodeLike())) ?? "{}")
    expect(env.permission.edit).toBe("ask")
    expect(env.agent.explore.permission).toEqual({ edit: "deny" })
    expect(Object.keys(env.agent).sort()).toEqual(["explore", "plan", "summary", "title"])
  })

  it("a version that was not measured: no line is written, whatever the agents refuse", async () => {
    const env = await start({ ...opencodeLike(), bin_args: ["-y", "@opencode/cli@9.9.9", "acp"] })
    expect(env === undefined || JSON.parse(env).permission === undefined).toBe(true)
    expect(env === undefined || JSON.parse(env).agent === undefined).toBe(true)
  })
})
