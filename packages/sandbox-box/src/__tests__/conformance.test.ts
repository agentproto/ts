import { describe, vi, beforeEach, afterEach } from "vitest"
import { runProviderConformance } from "@agentproto/sandbox/conformance"
import type { SandboxSpec } from "@agentproto/sandbox"

const { boxApiMock, boxApiCtorMock, configCtorMock } = vi.hoisted(() => {
  const boxApiMock = {
    create: vi.fn(),
    get: vi.fn(),
    resume: vi.fn(),
    command: vi.fn(),
    writeFile: vi.fn(async () => ({})),
    remove: vi.fn(async () => ({})),
    stop: vi.fn(async () => ({})),
  }
  return {
    boxApiMock,
    boxApiCtorMock: vi.fn(() => boxApiMock),
    configCtorMock: vi.fn((opts: unknown) => opts),
  }
})

vi.mock("@asciidev/box-sdk", () => ({
  BoxApi: boxApiCtorMock,
  Configuration: configCtorMock,
}))

function fakeBox(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "bx_conf",
    name: "conformance-box",
    state: "ready",
    subdomain: "conf-subdomain-abc",
    desktopAvailable: false,
    snapshotAvailable: false,
    ...overrides,
  }
}

function resetBoxApiMock() {
  boxApiMock.create.mockReset()
  boxApiMock.get.mockReset()
  boxApiMock.resume.mockReset()
  // `connect` to a healthy daemon reads its token back from the env file.
  boxApiMock.command.mockReset().mockImplementation(
    async (req?: { commandRequest?: { command?: string } }) =>
      req?.commandRequest?.command?.includes("awk") ? { exitCode: 0, stdout: "a".repeat(64) } : { exitCode: 0 },
  )
  boxApiMock.writeFile.mockReset().mockResolvedValue({})
  boxApiMock.remove.mockReset().mockResolvedValue({})
  boxApiMock.stop.mockReset().mockResolvedValue({})
  boxApiMock.create.mockResolvedValue({
    ok: true,
    type: "box.created",
    status: "provisioning",
    ttlSeconds: null,
    box: fakeBox(),
  })
  boxApiMock.get.mockResolvedValue({ ok: true, type: "box", box: fakeBox() })
}

describe("box provider conformance", () => {
  beforeEach(() => {
    resetBoxApiMock()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  runProviderConformance({
    name: "box",
    makeContext: async () => {
      resetBoxApiMock()
      const fetchMock = vi.fn()
      // initial health probe: not up, then healthy after start
      fetchMock.mockRejectedValueOnce(new Error("connect refused"))
      fetchMock.mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchMock)
      // A removed box answers `get` with a 404.
      boxApiMock.remove.mockImplementation(async () => {
        boxApiMock.get.mockRejectedValue(Object.assign(new Error("not found"), { response: { status: 404 } }))
        return {}
      })

      const { boxSandboxProvider } = await import("../provider.js")
      const spec: SandboxSpec = { provider: "box", config: { healthProbeTimeoutMs: 0 } }
      return {
        provider: boxSandboxProvider,
        spec,
        bootOpts: { env: { OPENROUTER_API_KEY: "k" } },
        armQuotaError: () => {
          // Box provider does not map quota/limit failures to SandboxQuotaError.
          // This makes boot fail, but not with the typed contract error.
          boxApiMock.create.mockRejectedValueOnce(Object.assign(new Error("limit reached"), { status: 429 }))
        },
        countLiveSandboxes: () => boxApiMock.create.mock.calls.length - boxApiMock.remove.mock.calls.length,
        cleanup: async () => {
          vi.unstubAllGlobals()
        },
      }
    },
    skip: {
      // Real contract gaps (box booted sandbox does not expose these today).
      exec: "box BootedSandbox does not implement exec() (contract gap)",
      "exec-timeout": "box BootedSandbox does not implement exec() (contract gap)",
      "writeFile-readFile-text": "box BootedSandbox does not implement writeFile/readFile() (contract gap)",
      "writeFile-readFile-binary": "box BootedSandbox does not implement writeFile/readFile() (contract gap)",
      "quota-error": "box provider does not map quota/limit failures to SandboxQuotaError (contract gap)",
      // Capability not declared.
      expose: "box BootedSandbox does not implement expose() (capability not provided)",
    },
  })
})
