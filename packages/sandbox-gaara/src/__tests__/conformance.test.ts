import { describe, vi } from "vitest"
import { runProviderConformance } from "@agentproto/sandbox/conformance"
import { createGaaraSandboxProvider } from "../provider.js"
import { FakeGaara, SENTINEL_API_KEY, makeBootOpts, makeSpec } from "./_fake.js"

describe("gaara provider conformance", () => {
  runProviderConformance({
    name: "gaara",
    makeContext: () => {
      const api = new FakeGaara()
      vi.stubGlobal("fetch", api.fetch)
      const scripted = (command: string, result: Parameters<typeof Object.assign>[1]) => {
        api.override = script => (script === command ? (result as never) : undefined)
      }
      return {
        provider: createGaaraSandboxProvider({ apiKey: SENTINEL_API_KEY }),
        spec: makeSpec(),
        bootOpts: makeBootOpts(),
        armQuotaError: () => {
          api.createError = { status: 409, code: "running_limit" }
        },
        countLiveSandboxes: () => api.boxes.size,
        arrangeExecSuccess: () => {
          scripted("echo conformance-ok", { stdout: "ok\n", stderr: "", exit_code: 0 })
          return { command: "echo conformance-ok", stdout: "ok\n", stderr: "", exitCode: 0 }
        },
        arrangeExecTimeout: () => {
          scripted("sleep 999", { stdout: "", stderr: "", exit_code: -1, timed_out: true })
          return { command: "sleep 999", timeoutMs: 1000 }
        },
        cleanup: async () => {
          vi.unstubAllGlobals()
        },
      }
    },
  })
})
