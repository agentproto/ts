/** The boot-time ledger stamp carries the session's `keepAlive`, including an
 *  explicit `false` that turns it off on a reused box. */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

vi.mock("@agentproto/sandbox", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/sandbox")>()
  return {
    ...actual,
    createSandboxAgentSessionHost: vi.fn(async () => ({
      mcpUrl: "http://127.0.0.1:0/mcp",
      sandboxId: "sbx_kept",
      start: vi.fn(async () => ({ id: "remote_sess_1" })),
      prompt: vi.fn(async () => {}),
      interrupt: vi.fn(async () => ({ wasBusy: false })),
      output: vi.fn(async () => ""),
      kill: vi.fn(async () => {}),
      waitForAny: vi.fn(async () => ({ event: "any" as const, timedOut: false })),
      currentEventsCursor: vi.fn(async () => 0),
      stop: vi.fn(async () => {}),
    })),
  }
})

import { spawnAgentSession } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { readSandboxLedger, recordSandboxBoot } from "../sandbox/ledger.js"
import type { SandboxProviderHandle } from "../sandbox/providers/types.js"

const handle: SandboxProviderHandle = {
  provider: {
    async boot() {
      return { mcpUrl: "http://127.0.0.1:0/mcp", sandboxId: "sbx_kept", async stop() {} }
    },
  },
  slug: "fake",
  name: "Fake",
  version: "test",
  description: "test double",
  requiresSetup: false,
  capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
  async check() {
    return true
  },
}

describe("sandbox boot — keepAlive on the ledger row", () => {
  let registry: SessionsRegistry
  let workspace: string

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "agentproto-keepalive-boot-test-"))
    process.env.AGENTPROTO_SANDBOX_LEDGER = join(workspace, "sandboxes.json")
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(workspace, "transcripts") })
  })

  afterEach(async () => {
    registry.shutdown()
    delete process.env.AGENTPROTO_SANDBOX_LEDGER
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  it("keeps it when omitted and clears it on an explicit false", async () => {
    recordSandboxBoot({ sandboxId: "sbx_kept", provider: "fake", state: "booted", keepAlive: true })
    for (const [keepAlive, stamped] of [[undefined, true], [false, undefined]] as const) {
      const result = await spawnAgentSession(
        {
          registry,
          resolveAgentAdapter: async () => null,
          resolveSandboxProvider: async () => handle,
          loadDefaultsConfig: async () => undefined,
          loadRoleRegistry: async () => ({}),
        },
        {
          adapter: "anything",
          cwd: workspace,
          sandbox: { provider: "fake", config: {}, reuse: "sbx_kept" },
          ...(keepAlive === undefined ? {} : { keepAlive }),
        },
      )
      expect(result.ok).toBe(true)
      expect(readSandboxLedger().find(e => e.sandboxId === "sbx_kept")?.keepAlive).toBe(stamped)
    }
  })
})
