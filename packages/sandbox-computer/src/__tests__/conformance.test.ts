import { describe, vi } from "vitest"
import { runProviderConformance } from "@agentproto/sandbox/conformance"
import type { SandboxSpec } from "@agentproto/sandbox"
import { computerSandboxProvider } from "../provider.js"
import { FakeController } from "./fake-controller.js"

const SERVICE_TOKEN = "svc-secret-conformance-aaaaaaaa"

describe("computer provider conformance", () => {
  runProviderConformance({
    name: "computer",
    makeContext: async () => {
      // Keep a developer's own controller configuration out of the fake.
      for (const name of Object.keys(process.env)) {
        if (name.startsWith("COMPUTER_")) vi.stubEnv(name, "")
      }
      const controller = new FakeController({ token: SERVICE_TOKEN })
      await controller.start()
      // Once `stop()` drops the per-box config, `probe()` falls back to env.
      vi.stubEnv("COMPUTER_CONTROLLER_URL", controller.url)
      vi.stubEnv("COMPUTER_CONTROLLER_TOKEN", SERVICE_TOKEN)
      vi.stubEnv("COMPUTER_TENANT_ID", "tenant-a")
      const spec: SandboxSpec = {
        provider: "computer",
        config: {
          controllerUrl: controller.url,
          token: SERVICE_TOKEN,
          tenantId: "tenant-a",
          // `connect` opens a second session on the box `boot` already holds.
          maxSessions: 2,
        },
      }
      return {
        provider: computerSandboxProvider,
        spec,
        bootOpts: { env: {} },
        armQuotaError: () => {
          throw new Error("not mapped by this provider")
        },
        countLiveSandboxes: () => controller.states.size,
        arrangeExecSuccess: () => {
          const command = "echo conformance-ok"
          controller.options.execOutcome = argv =>
            argv[2] === command ? { exitCode: 0, stdout: "ok\n", stderr: "" } : undefined
          return { command, stdout: "ok\n", stderr: "", exitCode: 0 }
        },
        arrangeExecTimeout: () => {
          const command = "sleep 999"
          controller.options.execOutcome = argv =>
            argv[2] === command ? { exitCode: 124, stdout: "", stderr: "timed out" } : undefined
          return { command, timeoutMs: 1000 }
        },
        cleanup: async () => {
          vi.unstubAllEnvs()
          await controller.stop()
        },
      }
    },
    skip: {
      "quota-error": "computer reports capacity refusals as ComputerSandboxError, not SandboxQuotaError",
    },
  })
})
