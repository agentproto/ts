/** What `settings import` writes is read when a session starts: the two keys that run a program or mount the daemon. Throwaway HOME only. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { FAKE_HOME } = vi.hoisted(() => ({ FAKE_HOME: { value: "" } }))
vi.mock("node:os", async importOriginal => ({ ...(await importOriginal<typeof import("node:os")>()), homedir: () => FAKE_HOME.value }))

import { runSettings } from "../commands/settings.js"
import { resolveAdapter } from "../registry/resolve.js"

// Not literals: the runtime's sources are loaded at run time and stay out of this package's type check.
const SPAWN = "../../../runtime/src/spawn/session-spawn.js"
const SESSIONS = "../../../runtime/src/sessions/sessions.js"

const home = () => join(FAKE_HOME.value, ".agentproto")

const importSettings = async (config: unknown): Promise<void> => {
  const file = join(FAKE_HOME.value, "bundle.json")
  writeFileSync(file, JSON.stringify({ version: 1, sourceHost: "h", createdAt: "2026-01-01T00:00:00.000Z", adapters: [], harnessPresets: [], authProfiles: [], llmEndpoints: [], mcpServers: [], configSkipped: [], config }))
  expect(await runSettings(["import", file, "--yes"], { interactive: true })).toBe(0)
}

beforeEach(() => {
  FAKE_HOME.value = mkdtempSync(join(tmpdir(), "agp-settings-start-"))
  mkdirSync(home(), { recursive: true })
  vi.stubEnv("AGENTPROTO_HOME", home())
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(FAKE_HOME.value, { recursive: true, force: true })
})

// Loading the runtime's sources is slow the first time.
describe("an imported setting is effective when a session starts", { timeout: 90_000 }, () => {
  it("acpAgents: the adapter resolution a session start uses returns the imported program", async () => {
    await expect(resolveAdapter("imported-agent")).rejects.toThrow()
    await importSettings({ acpAgents: { "imported-agent": { bin: "imported-program" } } })
    const resolved = await resolveAdapter("imported-agent")
    expect(resolved.source).toBe("acp-config")
    expect(JSON.stringify(resolved.handle)).toContain("imported-program")
  })

  it("defaults.harnesses.<adapter>.daemonMount: a session start mounts the daemon", async () => {
    const { spawnAgentSession } = await import(SPAWN)
    const { createSessionsRegistry } = await import(SESSIONS)
    const mounted = async (): Promise<string[]> => {
      let names: string[] = []
      const startSession = async (opts: { mcpServers?: { name: string }[] }) => {
        names = (opts.mcpServers ?? []).map(s => s.name)
        return { sessionId: "acp_test", async *send() {}, async cancel() {}, async close() {} }
      }
      // No `loadDefaultsConfig`: the spawn reads config.json itself. `mcpServers: []` opts out of the built-in mount.
      const result = await spawnAgentSession(
        {
          registry: createSessionsRegistry({ persist: false }),
          resolveAgentAdapter: async () => ({ startSession, commandPreview: "mock-adapter" }),
          resolveAgentsMd: async () => ({ mode: "absent", contractLine: "" }),
          resolveWorkspaceRules: async () => ({}),
          daemonMcpUrl: "http://127.0.0.1:1/mcp",
        },
        { adapter: "mock", cwd: FAKE_HOME.value, prompt: "hi", mcpServers: [] },
      )
      expect(result).toMatchObject({ ok: true })
      return names
    }

    expect(await mounted()).not.toContain("agentproto")
    await importSettings({ defaults: { harnesses: { mock: { daemonMount: true } } } })
    expect(await mounted()).toContain("agentproto")
  })
})
