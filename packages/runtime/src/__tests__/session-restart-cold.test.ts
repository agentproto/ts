/**
 * Restarting a session the in-memory registry no longer holds (older than its
 * history window, or reaped) from its disk sidecar: the three cases, the
 * sidecar's restart settings, and the HTTP answers. Hermetic: every read and
 * write goes to a temp dir.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resolveRestartTarget } from "../conversation-read.js"
import { coldRestartMissing, coldSessionDescriptor, resetColdSessionCache } from "../session-cold-list.js"
import { indexEntryFromDescriptor, type SessionIndexEntry } from "../session-index.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions.js"
import { createSessionEventBus } from "../session-event-bus.js"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restart-cold-"))
  resetColdSessionCache()
})
afterEach(() => {
  resetColdSessionCache()
  rmSync(dir, { recursive: true, force: true })
})

const registry = () =>
  createSessionsRegistry({ persist: false, sessionEvents: createSessionEventBus(), transcriptDir: dir })

const sidecar = (id: string, extra: Partial<SessionIndexEntry> = {}): void => {
  mkdirSync(join(dir, id), { recursive: true })
  const entry: SessionIndexEntry = {
    id,
    kind: "agent-cli",
    status: "killed",
    alive: false,
    startedAt: "2026-01-01T00:00:00.000Z",
    adapter: "example-adapter",
    cwd: "/work/example",
    ...extra,
  }
  writeFileSync(join(dir, id, "index.json"), JSON.stringify(entry))
}

const idle = (): AgentSessionLike => ({
  sessionId: "s",
  async *send() {
    yield { kind: "turn-end", reason: "completed" }
  },
  async cancel() {},
  async close() {},
})

describe("resolveRestartTarget", () => {
  it("a session the registry holds is used as is", async () => {
    const reg = registry()
    const row = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: idle(),
      adapterSlug: "example-adapter",
    })
    const target = await resolveRestartTarget(reg, row.id)
    expect(target.kind).toBe("registry")
  })

  it("a session absent from memory but on disk is restarted from the sidecar, with the settings it kept", async () => {
    sidecar("sess_cold0001", {
      model: "example-model",
      restart: {
        posture: "read-only",
        effort: "high",
        keepAlive: true,
        adapterSessionId: "conv-123",
        mountNames: ["tools"],
      },
    })
    const target = await resolveRestartTarget(registry(), "sess_cold0001")
    expect(target.kind).toBe("disk")
    if (target.kind !== "disk") return
    expect(target.prev).toMatchObject({
      id: "sess_cold0001",
      adapterSlug: "example-adapter",
      adapterSessionId: "conv-123",
      cwd: "/work/example",
      model: "example-model",
      posture: "read-only",
      effort: "high",
      keepAlive: true,
    })
    // Mounts are never restored, and the answer says so (no silent loss).
    expect(target.notRestored.join(" ")).toMatch(/mcpServers/)
  })

  it("an old sidecar without the restart block restarts with what exists and names what is missing", async () => {
    sidecar("sess_cold0002", { restart: undefined })
    // No conversation id on disk and none in the link index: not resumable.
    const target = await resolveRestartTarget(registry(), "sess_cold0002")
    expect(target).toMatchObject({ kind: "not-resumable" })
    expect(coldRestartMissing({ id: "x" } as SessionIndexEntry)).toEqual(
      expect.arrayContaining(["posture", "effort", "keepAlive"]),
    )
  })

  it("a session unknown everywhere is not found", async () => {
    expect(await resolveRestartTarget(registry(), "sess_nothere")).toEqual({ kind: "none" })
  })
})

describe("the sidecar carries the restart settings", () => {
  it("writes posture, effort, conversation id and mount NAMES, never mount values", () => {
    const entry = indexEntryFromDescriptor({
      id: "sess_w1",
      kind: "agent-cli",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      posture: "plan",
      effort: "low",
      adapterSessionId: "conv-9",
      mcpServers: [{ name: "tools", command: "x", env: { TOKEN: "secret-value" } }],
    } as never)
    expect(entry.restart).toMatchObject({
      posture: "plan",
      effort: "low",
      adapterSessionId: "conv-9",
      mountNames: ["tools"],
    })
    expect(JSON.stringify(entry)).not.toContain("secret-value")
  })

  it("round-trips through the cold descriptor", () => {
    sidecar("sess_rt", { restart: { posture: "bypass", adapterSessionId: "c" } })
    expect(coldSessionDescriptor("sess_rt", dir)).toMatchObject({ posture: "bypass", adapterSessionId: "c" })
  })
})
