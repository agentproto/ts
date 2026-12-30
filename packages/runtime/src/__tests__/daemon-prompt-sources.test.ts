/**
 * A prompt the daemon sends by itself names what sent it, and a prompt that
 * names nobody is of unknown origin: it is the operator's only on a proven
 * request.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runWithProof } from "../operator-proof/context.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"

let tmp: string
let registry: SessionsRegistry

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "daemon-sources-"))
  registry = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: createSessionEventBus() })
})

afterEach(() => {
  registry.shutdown()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const agent: AgentSessionLike = {
  sessionId: "acp",
  async *send() {
    yield { kind: "turn-end", reason: "completed" }
  },
  async cancel() {},
  async close() {},
}

const spawn = (extra: Record<string, unknown> = {}) =>
  registry.spawnAgent({ workspaceSlug: "demo-app", cwd: "/tmp", agentSession: agent, adapterSlug: "fake", ...extra }).id

async function sourceOf(id: string): Promise<string | undefined> {
  const read = () => {
    const p = sessionEventsPath(id, tmp)
    const lines = existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : []
    return lines.map(l => JSON.parse(l) as { kind: string; source?: string }).filter(r => r.kind === "user-prompt")
  }
  await vi.waitFor(() => expect(read()).toHaveLength(1))
  return read()[0]!.source
}

const asOperator = <T>(fn: () => T) => runWithProof({ current: () => ({ kind: "operator" as const }) }, fn)

describe("a prompt that names no sender", () => {
  it("is unknown when the daemon sends it by itself", async () => {
    const id = spawn()
    await registry.sendPrompt(id, "carry on")
    expect(await sourceOf(id)).toBe("unknown")
  })

  it("is unknown when queued too", async () => {
    const id = spawn()
    await registry.enqueuePrompt(id, "carry on", { queue: true })
    expect(await sourceOf(id)).toBe("unknown")
  })

  it("stays the operator's on a proven request", async () => {
    const id = spawn()
    await asOperator(() => registry.sendPrompt(id, "carry on"))
    expect(await sourceOf(id)).toBeUndefined()
  })

  it("is unknown as a spawn's opening prompt with no parent and no request", async () => {
    expect(await sourceOf(spawn({ initialPrompt: "review this" }))).toBe("unknown")
  })

  it("is decided on a compaction as before it was named: only a session or an unproven request is refused", async () => {
    const id = spawn({ contextContinuity: { mode: "manual", compactRequiresOperator: true } })
    await expect(registry.sendPrompt(id, "/compact", { source: "agent:sess_a" })).rejects.toThrow(/operator's agreement/)
    for (const opts of [undefined, { source: "daemon:nudge" }, { source: "inbound:webhook" }]) {
      await expect(registry.sendPrompt(id, "/compact", opts)).resolves.toBeUndefined()
    }
  })
})
