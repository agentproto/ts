/**
 * `agentproto serve` drops the command guard env inherited from a Claude Desktop
 * shell before anything else runs: here the Node version guard, the first step
 * of the boot, already sees a clean env.
 */
import { afterEach, expect, it, vi } from "vitest"

const seen = vi.hoisted(() => ({ env: undefined as Record<string, string | undefined> | undefined }))
vi.mock("../node-version-guard.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../node-version-guard.js")>()),
  guardDaemonNode: () => {
    seen.env = { ...process.env }
    return 9
  },
}))

import { runServe } from "../commands/serve.js"

afterEach(() => vi.unstubAllEnvs())

it("serve starts without the desktop signature", async () => {
  vi.stubEnv("AGENTPROTO_COMMAND_GUARD_CALLER", "desktop")
  vi.stubEnv("AGENTPROTO_COMMAND_GUARD_TOP_WAIT", "90")
  vi.stubEnv("AGENTPROTO_GH_PROVENANCE", "0")
  vi.stubEnv("AGENTPROTO_COMMAND_GUARD", "observe")
  expect(await runServe([])).toBe(9)
  expect(Object.keys(seen.env ?? {}).filter(k => /^AGENTPROTO_(COMMAND_GUARD|GH_PROVENANCE)/.test(k))).toEqual([])
})
