import { describe, vi } from "vitest"
import { runProviderConformance } from "@agentproto/sandbox/conformance"
import { createInstaboxSandboxProvider } from "../provider.js"
import { FakeApi, SENTINEL_API_KEY, makeSpec, makeBootOpts } from "./_helpers.js"

describe("instabox provider conformance", () => {
  runProviderConformance({
    name: "instabox",
    makeContext: () => {
      const api = new FakeApi()
      vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
      return {
        // probe() gets no spec, so the key also goes to the factory.
        provider: createInstaboxSandboxProvider({ apiKey: SENTINEL_API_KEY }),
        spec: makeSpec(),
        bootOpts: makeBootOpts(),
        armQuotaError: () => {
          // assertQuotaAvailable() throws when machines.length >= maxMachines.
          api.usage = { limits: { maxMachines: 1 } }
          api.seedMachine({ id: "m_existing", name: "existing" })
        },
        countLiveSandboxes: () => api.creates.length - api.deleted.length,
        arrangeExecSuccess: () => {
          const command = "echo conformance-ok"
          api.overrideExec = (exec) => {
            if (exec.cmd === command) {
              return { ...exec, stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false, truncated: false }
            }
            return api.defaultExecHandler(exec)
          }
          return { command, stdout: "ok\n", stderr: "", exitCode: 0 }
        },
        arrangeExecTimeout: () => {
          const command = "sleep 999"
          api.overrideExec = (exec) => {
            if (exec.cmd === command) {
              return { ...exec, stdout: "", stderr: "timed out", exitCode: 124, timedOut: true, truncated: false }
            }
            return api.defaultExecHandler(exec)
          }
          return { command, timeoutMs: 1000 }
        },
        cleanup: async () => {
          vi.unstubAllGlobals()
        },
      }
    },
    // pause: not supported by design (instabox manual suspend is unsafe; stop() deletes).
    skip: {
      pause: "instabox does not expose pause() by design (manual suspend unsafe; stop deletes)",
    },
  })
})
