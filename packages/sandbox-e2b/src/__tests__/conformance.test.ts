import { rmSync } from "node:fs"
import { afterAll, describe, vi } from "vitest"
import { runProviderConformance } from "@agentproto/sandbox/conformance"
import type { SandboxSpec } from "@agentproto/sandbox"

/** An in-memory stand-in for the slice of the e2b SDK the provider uses. */
const fake = vi.hoisted(() => {
  class CommandExitError extends Error {}
  class SandboxNotFoundError extends Error {}
  class TemplateNotFoundError extends Error {}
  type Run = (command: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>

  const ok = async () => ({ exitCode: 0, stdout: "", stderr: "" })
  const boxes = new Map<string, "running" | "paused">()
  const state = { run: ok as Run, created: 0 }

  const handle = (sandboxId: string) => {
    const files = new Map<string, Uint8Array>()
    return {
      sandboxId,
      getHost: (port: number) => `${sandboxId}-${port}.e2b.test`,
      commands: { run: (command: string) => state.run(command) },
      files: {
        read: async (path: string, opts?: { format?: string }) =>
          opts?.format === "bytes" ? files.get(path) : "a".repeat(64),
        write: async (path: string, data: ArrayBuffer | string) => {
          if (typeof data !== "string") files.set(path, new Uint8Array(data))
        },
      },
      kill: async () => boxes.delete(sandboxId),
      pause: async () => {
        boxes.set(sandboxId, "paused")
      },
      setTimeout: async () => {},
    }
  }

  const requireBox = (sandboxId: string) => {
    const box = boxes.get(sandboxId)
    if (!box) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`)
    return box
  }

  const Sandbox = {
    create: async () => {
      const sandboxId = `sbx_${++state.created}`
      boxes.set(sandboxId, "running")
      return handle(sandboxId)
    },
    connect: async (sandboxId: string) => {
      requireBox(sandboxId)
      boxes.set(sandboxId, "running")
      return handle(sandboxId)
    },
    getInfo: async (sandboxId: string) => ({ sandboxId, state: requireBox(sandboxId) }),
    setTimeout: async () => {},
    setPausedRetention: async () => {},
  }

  const reset = () => {
    boxes.clear()
    state.run = ok
  }

  return { CommandExitError, SandboxNotFoundError, TemplateNotFoundError, Sandbox, boxes, state, reset, ok }
})

// The provider records egress state under this directory, resolved when it is
// imported: keep it away from the developer's real one.
const { home, previousHome } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const dir = mkdtempSync(`${tmpdir()}/e2b-conformance-`)
  const previousHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = dir
  return { home: dir, previousHome }
})

vi.mock("e2b", () => ({
  Sandbox: fake.Sandbox,
  CommandExitError: fake.CommandExitError,
  SandboxNotFoundError: fake.SandboxNotFoundError,
  TemplateNotFoundError: fake.TemplateNotFoundError,
}))

import { e2bSandboxProvider } from "../provider.js"

const SPEC: SandboxSpec = { provider: "e2b", config: { healthProbeTimeoutMs: 0 } }

describe("e2b provider conformance", () => {
  afterAll(() => {
    if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })

  runProviderConformance({
    name: "e2b",
    makeContext: () => {
      fake.reset()
      // A healthy daemon that refuses unauthenticated calls.
      vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string> | undefined
        const refused = String(url).includes("/sessions") && !headers?.Authorization
        return new Response("{}", { status: refused ? 401 : 200 })
      })
      return {
        provider: e2bSandboxProvider,
        spec: SPEC,
        bootOpts: { env: {} },
        armQuotaError: () => {
          throw new Error("not mapped by this provider")
        },
        countLiveSandboxes: () => fake.boxes.size,
        arrangeExecSuccess: () => {
          const command = "echo conformance-ok"
          fake.state.run = async cmd =>
            cmd === command ? { exitCode: 0, stdout: "ok\n", stderr: "" } : fake.ok()
          return { command, stdout: "ok\n", stderr: "", exitCode: 0 }
        },
        arrangeExecTimeout: () => {
          const command = "sleep 999"
          fake.state.run = async cmd => {
            if (cmd !== command) return fake.ok()
            throw Object.assign(new Error("command timed out"), { name: "TimeoutError" })
          }
          return { command, timeoutMs: 1000 }
        },
        cleanup: () => {
          vi.unstubAllGlobals()
        },
      }
    },
    skip: {
      "quota-error": "e2b does not map quota/limit failures to SandboxQuotaError",
    },
  })
})
