import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { publicSessionDescriptor } from "../descriptor-public.js"
import { isPidReused, launchedPid, type PidIdentityProbe } from "../pid-identity.js"
import { createSessionsRegistry } from "../sessions.js"
import type { AgentSessionLike } from "../types.js"

const probe = (over: Partial<PidIdentityProbe> = {}): PidIdentityProbe => ({
  bootId: () => "boot-a",
  startTicks: () => 100,
  uptimeSec: () => 5000,
  ...over,
})
const noBootId = { bootId: () => undefined, startTicks: () => undefined }

describe("pid identity", () => {
  it("accepts the process it recorded", () => {
    const { pid, pidIdentity } = launchedPid(42, probe())
    expect(pid).toBe(42)
    expect(pidIdentity).toEqual({ bootId: "boot-a", startTicks: 100 })
    expect(isPidReused(42, pidIdentity, probe({ uptimeSec: () => 1 }))).toBe(false)
  })

  it("detects a pid from another boot, even with equal start ticks", () => {
    const { pidIdentity } = launchedPid(42, probe())
    expect(isPidReused(42, pidIdentity, probe({ bootId: () => "boot-b" }))).toBe(true)
  })

  it("detects a pid reused within the same boot when start ticks are readable", () => {
    const { pidIdentity } = launchedPid(42, probe())
    expect(isPidReused(42, pidIdentity, probe({ startTicks: () => 200 }))).toBe(true)
  })

  it("without a boot id, only an uptime that went back proves a reboot", () => {
    const { pidIdentity } = launchedPid(42, probe(noBootId))
    expect(pidIdentity).toEqual({ uptimeSec: 5000 })
    expect(isPidReused(42, pidIdentity, probe({ ...noBootId, uptimeSec: () => 60 }))).toBe(true)
    expect(isPidReused(42, pidIdentity, probe({ ...noBootId, uptimeSec: () => 5000 }))).toBe(false)
    expect(isPidReused(42, pidIdentity, probe({ ...noBootId, uptimeSec: () => 9000 }))).toBe(false)
  })

  it("never claims reuse without proof", () => {
    const { pidIdentity } = launchedPid(42, probe())
    expect(isPidReused(42, undefined, probe())).toBe(false)
    expect(isPidReused(42, {}, probe())).toBe(false)
    expect(isPidReused(42, pidIdentity, probe(noBootId))).toBe(false)
  })

  it("clears the previous stamp when the new session has no local pid", () => {
    const desc = { ...launchedPid(42, probe()) }
    Object.assign(desc, launchedPid(undefined, probe()))
    expect(desc).toEqual({ pid: null, pidIdentity: undefined })
  })
})

describe("processAlive of a restored session", () => {
  let tmp: string
  let persistPath: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pid-identity-"))
    persistPath = join(tmp, "sessions.json")
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  /** `process.pid` stands for a live process that took over the recorded pid. */
  const restore = (extra: Record<string, unknown>) => {
    const row = {
      id: "sess_restored",
      kind: "agent-cli",
      workspaceSlug: "default",
      command: "fake (agent)",
      pid: process.pid,
      status: "exited",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T01:00:00.000Z",
      ...extra,
    }
    writeFileSync(persistPath, JSON.stringify({ sessions: [row] }))
    return createSessionsRegistry({ persistPath })
  }

  it.skipIf(process.platform === "win32")("is false when the pid was recorded in another boot", () => {
    const reg = restore({ pidIdentity: { bootId: "another-boot" } })
    expect(reg.get("sess_restored")?.processAlive).toBe(false)
    expect(reg.peek("sess_restored")?.processAlive).toBe(false)
    expect(reg.list({ includeArchived: true }).find(d => d.id === "sess_restored")?.processAlive).toBe(false)
    reg.shutdown()
  })

  it("keeps the bare pid answer for a row saved without the stamp", () => {
    const reg = restore({})
    expect(reg.get("sess_restored")?.processAlive).toBe(true)
    reg.shutdown()
  })

  it("persists the stamp of a launched session, which still reads alive after a reload", () => {
    const agentSession: AgentSessionLike = {
      sessionId: "acp-pid-identity",
      pid: process.pid,
      async *send() {
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const reg = createSessionsRegistry({ persistPath })
    const desc = reg.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession, adapterSlug: "fake" })
    expect(reg.get(desc.id)?.processAlive).toBe(true)
    expect(publicSessionDescriptor(desc)).not.toHaveProperty("pidIdentity")
    reg.shutdown()

    const saved = JSON.parse(readFileSync(persistPath, "utf8")).sessions.find((s: { id: string }) => s.id === desc.id)
    expect(saved.pidIdentity).toEqual(launchedPid(process.pid).pidIdentity)
    const reloaded = createSessionsRegistry({ persistPath })
    expect(reloaded.get(desc.id)?.processAlive).toBe(true)
    reloaded.shutdown()
  })
})
