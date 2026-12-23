/**
 * Registry reads project the sandbox ledger's liveness verdict onto every
 * remote row (`sandboxAlive` / `sandboxCheckedAt`). The ledger is one JSON
 * file holding every box this host ever booted: 1 450 entries / 595 KB on a
 * busy host. Reading and parsing it once PER ROW made each `list()` cost
 * 1 to 2 s of synchronous work on the daemon's event loop (CPU profile of
 * the live daemon, 2026-12-23: 23 s of 78 s inside `readSandboxLedger`,
 * `/health` stalled up to 7 s). One registry read must read the file at
 * most once, and still see a write made between two reads.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ledgerReads = vi.hoisted(() => ({ path: "", count: 0 }))

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>()
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (ledgerReads.path && args[0] === ledgerReads.path) ledgerReads.count++
    return actual.readFileSync(...args)
  }) as typeof actual.readFileSync
  return { ...actual, readFileSync, default: { ...actual, readFileSync } }
})

import { createSessionsRegistry, type AgentSessionLike } from "../sessions.js"
import { recordSandboxBoot, recordSandboxLiveness } from "../../sandbox/ledger.js"

function idleSession(id: string): AgentSessionLike {
  return {
    sessionId: id,
    async *send() {
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

const BOXES = 12

describe("sessions registry: one sandbox ledger read per registry read", () => {
  let tmp: string
  let registry: ReturnType<typeof createSessionsRegistry>

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "sbx-ledger-once-"))
    ledgerReads.path = join(tmp, "sandboxes.json")
    process.env.AGENTPROTO_SANDBOX_LEDGER = ledgerReads.path
    registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    for (let i = 0; i < BOXES; i++) {
      recordSandboxBoot({ sandboxId: `sbx_${i}`, provider: "fake", state: "booted" })
      recordSandboxLiveness(`sbx_${i}`, true)
      registry.spawnAgent({
        workspaceSlug: "default",
        cwd: tmp,
        agentSession: idleSession(`acp-${i}`),
        adapterSlug: "fake-cli",
        remote: true,
        sandboxId: `sbx_${i}`,
      })
    }
    // A remote row whose box was never probed: no verdict, fields absent.
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: idleSession("acp-unprobed"),
      adapterSlug: "fake-cli",
      remote: true,
      sandboxId: "sbx_unprobed",
    })
    ledgerReads.count = 0
  })

  afterEach(() => {
    registry.shutdown()
    delete process.env.AGENTPROTO_SANDBOX_LEDGER
    ledgerReads.path = ""
    rmSync(tmp, { recursive: true, force: true })
  })

  it("list() reads the ledger once for all its sandbox rows", () => {
    const rows = registry.list()
    expect(ledgerReads.count).toBe(1)

    const boxed = rows.filter(r => r.sandboxId?.startsWith("sbx_") && r.sandboxId !== "sbx_unprobed")
    expect(boxed).toHaveLength(BOXES)
    for (const row of boxed) {
      expect(row.sandboxAlive).toBe(true)
      expect(typeof row.sandboxCheckedAt).toBe("string")
    }
    const unprobed = rows.find(r => r.sandboxId === "sbx_unprobed")
    expect(unprobed?.sandboxAlive).toBeUndefined()
    expect(unprobed?.sandboxCheckedAt).toBeUndefined()
  })

  it("listSummaries() reads the ledger once for its page", () => {
    const { summaries } = registry.listSummaries({ limit: 200 })
    expect(summaries.length).toBe(BOXES + 1)
    expect(ledgerReads.count).toBe(1)
  })

  it("does not carry the ledger across reads: a verdict written between two list() calls shows up", () => {
    expect(registry.list().find(r => r.sandboxId === "sbx_0")?.sandboxAlive).toBe(true)
    recordSandboxLiveness("sbx_0", false)
    expect(registry.list().find(r => r.sandboxId === "sbx_0")?.sandboxAlive).toBe(false)
  })
})
