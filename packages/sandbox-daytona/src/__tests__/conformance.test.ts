import { afterEach, beforeEach, describe, vi } from "vitest"
import { runProviderConformance } from "@agentproto/sandbox/conformance"
import { SandboxQuotaError, type SandboxSpec } from "@agentproto/sandbox"

vi.mock("@daytona/sdk", () => ({
  Daytona: vi.fn(() => ({ v2: {}, close: async () => {} })),
}))

import { createDaytonaSandboxProvider, type DaytonaClientLike, type DaytonaSandboxLike } from "../provider.js"

const SPEC: SandboxSpec = {
  provider: "daytona",
  config: { pollIntervalMs: 1, daemonReadyTimeoutMs: 50, healthProbeTimeoutMs: 1 },
}

type ExecResult = { exitCode?: number; reason?: string; stdout: string; stderr: string }

function okExec(stdout = ""): ExecResult {
  return { exitCode: 0, stdout, stderr: "" }
}

function fakeSandbox(overrides: Record<string, unknown> = {}) {
  const files = new Map<string, Uint8Array>()
  const sandbox = {
    id: "sbx_conf_1",
    state: "started",
    exec: vi.fn(async (command: string, _options?: Record<string, unknown>): Promise<ExecResult> => {
      if (command.includes("$HOME")) return okExec("/work/home")
      // `connect` to a healthy daemon reads its token back from the env file.
      if (command.startsWith("awk ")) return okExec("a".repeat(64))
      return okExec("")
    }),
    process: { start: vi.fn(async () => ({})) },
    fs: {
      readBytes: vi.fn(async (path: string) => {
        const data = files.get(path)
        if (!data) throw new Error(`not found: ${path}`)
        return data
      }),
      writeBytes: vi.fn(async (path: string, data: Uint8Array) => {
        files.set(path, data)
      }),
    },
    ports: {
      expose: vi.fn(async (port: number) => ({ url: `https://${port}-sbx_conf_1.daytona.example/` })),
      previewLink: vi.fn(async (port: number) => ({ url: `https://${port}-sbx_conf_1.daytona.example`, token: "tok" })),
    },
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    refreshData: vi.fn(async () => {}),
    wait: vi.fn(async () => {}),
    updateLifecyclePolicy: vi.fn(async () => ({})),
  }
  return Object.assign(sandbox, overrides) as typeof sandbox
}

function fakeClient(sandbox: ReturnType<typeof fakeSandbox>) {
  return {
    create: vi.fn(async (): Promise<DaytonaSandboxLike> => sandbox),
    get: vi.fn(async (_id: string): Promise<DaytonaSandboxLike> => sandbox),
    close: vi.fn(async () => {}),
  } satisfies DaytonaClientLike
}

describe("daytona provider conformance", () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  runProviderConformance({
    name: "daytona",
    makeContext: () => {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      // A deleted sandbox answers `get` with a 404.
      sandbox.delete.mockImplementation(async () => {
        client.get.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }))
      })
      let started = false
      sandbox.process.start.mockImplementation(async () => {
        started = true
        return {}
      })
      fetchMock.mockImplementation(async () => {
        if (!started) throw new Error("down")
        return { ok: true }
      })

      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      return {
        provider,
        spec: SPEC,
        bootOpts: { env: {} },
        armQuotaError: () => {
          // Simulate a vendor quota/rate-limit failure. Daytona does not map it
          // to SandboxQuotaError today (contract gap, skipped below).
          client.create.mockRejectedValueOnce(Object.assign(new Error("quota exceeded"), { status: 429 }))
        },
        countLiveSandboxes: () => client.create.mock.calls.length - sandbox.delete.mock.calls.length,
        arrangeExecSuccess: () => {
          const command = "echo conformance-ok"
          sandbox.exec.mockImplementation(async (cmd: string): Promise<ExecResult> => {
            if (cmd.includes("$HOME")) return okExec("/work/home")
            if (cmd === command) return { exitCode: 0, stdout: "ok\n", stderr: "" }
            return okExec("")
          })
          return { command, stdout: "ok\n", stderr: "", exitCode: 0 }
        },
        arrangeExecTimeout: () => {
          const command = "sleep 999"
          sandbox.exec.mockImplementation(async (cmd: string): Promise<ExecResult> => {
            if (cmd.includes("$HOME")) return okExec("/work/home")
            if (cmd === command) return { reason: "timed_out", stdout: "", stderr: "" }
            return okExec("")
          })
          return { command, timeoutMs: 1000 }
        },
        cleanup: async () => {
          vi.unstubAllGlobals()
        },
      }
    },
    skip: {
      // Real contract gap: Daytona provider does not map vendor quota/limit
      // failures to SandboxQuotaError (unlike instabox).
      "quota-error": "daytona provider does not map quota/limit failures to SandboxQuotaError (contract gap)",
    },
  })
})
