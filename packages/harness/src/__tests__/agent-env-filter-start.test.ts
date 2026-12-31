import { EventEmitter } from "node:events"
import { spawn } from "node:child_process"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AgentCliClient, AgentCliDefinition } from "../types.js"

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill: vi.fn(),
  })
  queueMicrotask(() => child.emit("spawn"))
  return child
}

vi.mock("node:child_process", () => ({ spawn: vi.fn(() => fakeChild()) }))
vi.mock("../protocol/acp-client.js", () => ({
  createPlanModePermissionHandler: vi.fn(() => undefined),
  createAcpProtocolArm: vi.fn(() => {
    const arm: AgentCliClient = {
      sessionId: "acp-1",
      async connect() {},
      async send() {},
      async *events() {},
      async cancel() {},
      async close() {},
    }
    return arm
  }),
}))

import { createAgentCliRuntime } from "../define-agent-cli.js"

const multi = {
  name: "multi",
  id: "multi",
  description: "fake",
  version: "0.1.0",
  bin: "multi",
  bin_args: ["acp"],
  install: [{ method: "brew", package: "multi" }],
  version_check: { cmd: "multi --version", parse: "(\\d+\\.\\d+\\.\\d+)", range: ">=0.1.0", timeout_ms: 5000 },
  sandbox: "./SANDBOX.md",
  protocol: "acp",
  acp: "./multi.ACP.md",
  options: [{ id: "model", type: "string", description: "Model." }],
  models: {
    default: "openai/gpt-x",
    env: { openai: "OPENAI_API_KEY", openrouter: "OPENROUTER_API_KEY" },
  },
} as unknown as AgentCliDefinition

async function launchedEnv(mode: string, opts: { env?: Record<string, string>; model?: string } = {}) {
  vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", mode)
  vi.stubEnv("OPENAI_API_KEY", "ambient-openai")
  vi.stubEnv("OPENROUTER_API_KEY", "ambient-openrouter")
  vi.stubEnv("NPM_TOKEN", "ambient-npm")
  vi.stubEnv("E2B_API_KEY", "ambient-e2b")
  vi.spyOn(console, "warn").mockImplementation(() => {})
  await createAgentCliRuntime(multi).start({ cwd: "/tmp", ...(opts.model ? { config: { options: { model: opts.model } } } : {}), ...(opts.env ? { env: opts.env } : {}) })
  return (vi.mocked(spawn).mock.calls.at(-1)?.[2] as { env: Record<string, string> }).env
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("agent launch env filter", () => {
  it("on: keeps the key of the route, removes foreign keys, and logs names only", async () => {
    const env = await launchedEnv("on")
    expect(env.OPENAI_API_KEY).toBe("ambient-openai")
    expect(env.OPENROUTER_API_KEY).toBeUndefined()
    expect(env.NPM_TOKEN).toBeUndefined()
    expect(env.E2B_API_KEY).toBeUndefined()
    const logged = vi.mocked(console.warn).mock.calls.map(c => String(c[0])).join("\n")
    expect(logged).toContain("NPM_TOKEN")
    expect(logged).not.toContain("ambient-")
  })

  it("on: a declared secret is passed on top of the filter", async () => {
    const env = await launchedEnv("on", { env: { NPM_TOKEN: "declared", HTTPS_PROXY: "http://127.0.0.1:1" } })
    expect(env.NPM_TOKEN).toBe("declared")
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:1")
    expect(env.E2B_API_KEY).toBeUndefined()
  })

  it("on: another model's route keeps that route's key only", async () => {
    const env = await launchedEnv("on", { model: "openrouter/some-model" })
    expect(env.OPENROUTER_API_KEY).toBe("ambient-openrouter")
    expect(env.OPENAI_API_KEY).toBeUndefined()
  })

  it("observe: removes nothing", async () => {
    const env = await launchedEnv("observe")
    expect(env.NPM_TOKEN).toBe("ambient-npm")
    expect(env.OPENROUTER_API_KEY).toBe("ambient-openrouter")
  })

  it("off: removes nothing and logs nothing", async () => {
    const env = await launchedEnv("off")
    expect(env.NPM_TOKEN).toBe("ambient-npm")
    expect(console.warn).not.toHaveBeenCalled()
  })
})
