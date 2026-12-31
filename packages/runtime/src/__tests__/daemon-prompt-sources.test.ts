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
import { runAsDaemon } from "../messaging/turn-origin.js"
import { isAutomatedPromptSource } from "../automation/session-retirement.js"
import { HUMAN_PROMPT_SOURCES } from "../approvals/refusal-reminder/installed.js"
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

  it("is decided on the call's proof, never on a written source: a session, an unverified caller or no origin is refused", async () => {
    const id = spawn({ contextContinuity: { mode: "manual", compactRequiresOperator: true } })
    const asSession = <T>(sessionId: string, fn: () => T) => runWithProof({ current: () => ({ kind: "session" as const, sessionId }) }, fn)
    const asAnonymous = <T>(fn: () => T) => runWithProof({ current: () => ({ kind: "anonymous" as const }) }, fn)
    const asPaired = <T>(fn: () => T) => runWithProof({ current: () => ({ kind: "paired" as const, origin: "paired:01234567" }) }, fn)
    await expect(asSession("sess_a", () => registry.sendPrompt(id, "/compact"))).rejects.toThrow(/operator's agreement/)
    await expect(asAnonymous(() => registry.sendPrompt(id, "/compact"))).rejects.toThrow(/unverified caller.*operator credential/)
    // No origin is not the daemon: only the explicit daemon mark passes.
    await expect(registry.sendPrompt(id, "/compact")).rejects.toThrow(/no proven origin/)
    await expect(registry.sendPrompt(id, "/compact", { source: "daemon:nudge" })).rejects.toThrow(/no proven origin/)
    // A source written into a proven call decides nothing by itself.
    await asOperator(() => registry.sendPrompt(id, "/compact", { source: "agent:sess_a" }))
    await runAsDaemon(() => registry.sendPrompt(id, "/compact"))
    await asPaired(() => registry.sendPrompt(id, "/compact"))
    await asOperator(() => registry.sendPrompt(id, "/compact"))
  })
})

describe("inbound prompt sources", () => {
  it("treats a person's chat provider as human, and every other inbound source as automated", () => {
    for (const source of ["telegram", "whatsapp", "slack"]) {
      expect(HUMAN_PROMPT_SOURCES.has(source), source).toBe(true)
      expect(isAutomatedPromptSource(source), source).toBe(false)
    }
    for (const source of ["inbound", "inbound:generic", "inbound:agentpush", "inbound:native"]) {
      expect(HUMAN_PROMPT_SOURCES.has(source), source).toBe(false)
      expect(isAutomatedPromptSource(source), source).toBe(true)
    }
  })
})
