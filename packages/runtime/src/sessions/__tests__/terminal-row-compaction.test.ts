/**
 * The registry's hot runtime map stays at what a fresh boot would load.
 *
 * Boot keeps per bucket the newest `HISTORY_CAP` (200) ordinary rows plus the
 * lineage of live sessions hot, and parks every other row in the
 * descriptor-only history tier. Rows created at runtime never took that way
 * back: every finished row kept its whole runtime until the next restart
 * (2 814 rows, 68 MB after 3 h on 2026-12-22). The compaction sweep moves the
 * rows a boot would leave cold, once nothing in memory depends on them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions.js"
import { spawnAgentSession } from "../../spawn/session-spawn.js"
import { manageHostGrantSessions } from "../../spawn/session-spawn/host-grant.js"

const HOUR = 60 * 60_000

function idleAgent(): AgentSessionLike {
  return {
    sessionId: "acp-compaction-test",
    async *send() {
      await new Promise(() => {})
    },
    async cancel() {},
    async close() {},
  }
}

describe("terminal row compaction", () => {
  let tmp: string
  let transcriptDir: string
  const registries: SessionsRegistry[] = []

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "terminal-row-compaction-"))
    transcriptDir = join(tmp, "sessions")
    mkdirSync(transcriptDir, { recursive: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const reg of registries.splice(0)) reg.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  function makeRegistry(extra: { persist?: boolean; terminalRowSweepMs?: number } = {}): SessionsRegistry {
    const reg = createSessionsRegistry({
      persistPath: join(tmp, "sessions.json"),
      transcriptDir,
      persist: extra.persist ?? false,
      terminalRowSweepMs: extra.terminalRowSweepMs ?? 0,
    })
    registries.push(reg)
    return reg
  }

  function finishedRows(reg: SessionsRegistry, count: number, parentSessionId?: string): string[] {
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
      const desc = reg.spawnAgent({
        workspaceSlug: "default",
        cwd: "/tmp",
        agentSession: idleAgent(),
        adapterSlug: "fake",
        ...(parentSessionId ? { parentSessionId } : {}),
      })
      reg.kill(desc.id)
      ids.push(desc.id)
    }
    return ids
  }

  it("keeps the host pairing owner after restart and refuses delegated child starts", async () => {
    const registry = makeRegistry({ persist: true })
    manageHostGrantSessions(registry)
    const session = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: idleAgent(),
      adapterSlug: "fake",
      hostGrantFingerprint: "controller-fingerprint",
    })
    const resolveAgentAdapter = vi.fn(async () => { throw new Error("The agent must not be resolved") })
    expect(await spawnAgentSession({
      registry,
      resolveAgentAdapter,
      callerCredentialSessionId: session.id,
    }, { adapter: "fake", cwd: tmp })).toMatchObject({ ok: false, code: "delegation_denied" })
    expect(resolveAgentAdapter).not.toHaveBeenCalled()
    registry.kill(session.id)
    registry.shutdown()
    const restarted = makeRegistry({ persist: true })
    expect(restarted.get(session.id)?.hostGrantFingerprint).toBe("controller-fingerprint")
  })

  it("shrinks the hot map to the boot budget once the sweep runs past the grace period", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
    const reg = makeRegistry({ terminalRowSweepMs: 60_000 })
    finishedRows(reg, 203)
    expect(reg.list({ includeArchived: true })).toHaveLength(203)

    vi.advanceTimersByTime(HOUR)
    // `list()` without `includeCold` is the hot map: 200 rows, like a fresh boot.
    expect(reg.list({ includeArchived: true })).toHaveLength(200)
    expect(reg.list({ includeArchived: true, includeCold: true })).toHaveLength(203)
  })

  it("keeps rows within the grace period, live lineage, and observed rows hot", () => {
    const reg = makeRegistry()
    const parent = finishedRows(reg, 1)[0]!
    const live = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: idleAgent(),
      adapterSlug: "fake",
      parentSessionId: parent,
    })
    const ids = finishedRows(reg, 203)
    // 205 hot rows, 2 of them (the live row and its parent) retained by lineage.
    expect(reg.compactTerminalRows().demoted).toEqual([])
    const detach = ids.map(id => reg.attach(id, () => {}))
    expect(reg.compactTerminalRows({ nowMs: Date.now() + HOUR }).demoted).toEqual([])
    for (const off of detach) off?.()

    const result = reg.compactTerminalRows({ nowMs: Date.now() + HOUR })
    expect(result.demoted).toHaveLength(3)
    expect(result.hot).toBe(202)
    expect(result.demoted).not.toContain(parent)
    expect(result.demoted).not.toContain(live.id)
    expect(reg.get(live.id)?.status).toBe("running")
  })

  it("serves a compacted row from the history tier and restores it on demand", () => {
    const reg = makeRegistry()
    const ids = finishedRows(reg, 201)
    const { demoted } = reg.compactTerminalRows({ nowMs: Date.now() + HOUR })
    expect(demoted).toHaveLength(1)
    const id = demoted[0]!
    expect(ids).toContain(id)

    const cold = reg.get(id)
    expect(cold).toMatchObject({ id, status: "killed", cold: true })
    // The output tail falls back to the transcript.
    mkdirSync(join(transcriptDir, id), { recursive: true })
    writeFileSync(
      join(transcriptDir, id, "events.jsonl"),
      JSON.stringify({ seq: 1, ts: new Date().toISOString(), kind: "text-delta", text: "final answer\n" }) + "\n",
    )
    expect(reg.readOutputTail(id, 10)).toEqual(["final answer"])

    // A mutation restores the row into the hot map.
    expect(reg.archiveSession(id).archived).toBe(true)
    expect(reg.get(id)?.cold).toBeUndefined()
  })

  it("persists compacted rows: a restart still sees every row", () => {
    const reg = makeRegistry({ persist: true })
    finishedRows(reg, 202)
    expect(reg.compactTerminalRows({ nowMs: Date.now() + HOUR }).demoted).toHaveLength(2)
    reg.shutdown()
    registries.splice(registries.indexOf(reg), 1)

    const next = makeRegistry({ persist: true })
    expect(next.list({ includeArchived: true, includeCold: true })).toHaveLength(202)
  })
})
