/**
 * Proof around reserved compaction and parked context answers:
 * - a cron/tool job runs with the proof recorded at creation (never upgraded);
 * - the daemon's own compaction needs its explicit mark;
 * - queued items carry the admission verdict and old items are not trusted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerAgentTools } from "../agent-tools.js"
import { createCronScheduler } from "../automation/cron-scheduler.js"
import { cronCreatorOf, operatorCronCreator } from "../automation/cron-creator.js"
import { CONTEXT_CONTINUITY_DEFAULTS } from "../lifecycle/context-continuity.js"
import { runWithProof } from "../operator-proof/context.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { attachSessionCredentialStore, clearSessionCredentials, hasSessionCredential, verifySessionToken } from "../sessions/credentials.js"
import { deliverSessionToken } from "../sessions/token-file/deliver.js"
import { SESSION_TOKEN_FILE_ENV } from "../sessions/token-file/shape.js"
import { hasSecretSession, holdSecretSession } from "../secret-session.js"
import { runAsDaemon, runAsTask } from "../messaging/turn-origin.js"
import { inProcessTools } from "../tools/guarded-call/in-process-tools.js"
import { principalOfCreator } from "../tools/guarded-call/principal.js"
import { createGuardedToolCall } from "../tools/guarded-call/guarded-call.js"

const asOperator = <T>(fn: () => T): T => runWithProof({ current: () => ({ kind: "operator" as const }) }, fn)
const asAnonymous = <T>(fn: () => T): T => runWithProof({ current: () => ({ kind: "anonymous" as const }) }, fn)

let tmp: string
let registry: SessionsRegistry

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "job-compaction-proof-"))
  registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
})
afterEach(() => {
  registry.shutdown()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function recorder() {
  const sent: string[] = []
  let closed = false
  const session: AgentSessionLike = {
    sessionId: "acp-record",
    async *send(message) {
      sent.push(typeof message === "string" ? message : JSON.stringify(message))
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() { closed = true },
  }
  return { session, sent, closed: () => closed }
}

const spawnReserved = () => {
  const a = recorder()
  const desc = registry.spawnAgent({
    workspaceSlug: "default",
    cwd: tmp,
    agentSession: a.session,
    adapterSlug: "fake",
    contextContinuity: { ...CONTEXT_CONTINUITY_DEFAULTS, mode: "manual", compactRequiresOperator: true },
  })
  return { desc, ...a }
}

function controllable() {
  const sent: string[] = []
  let release = () => {}
  const open = new Promise<void>(resolve => {
    release = resolve
  })
  let turns = 0
  const session: AgentSessionLike = {
    sessionId: "acp-controlled",
    async *send(message) {
      sent.push(typeof message === "string" ? message : JSON.stringify(message))
      if (turns++ === 0) await open
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
  return { session, sent, finish: () => release() }
}

const spawnControlledReserved = () => {
  const a = controllable()
  const desc = registry.spawnAgent({
    workspaceSlug: "default",
    cwd: tmp,
    agentSession: a.session,
    adapterSlug: "fake",
    contextContinuity: { ...CONTEXT_CONTINUITY_DEFAULTS, mode: "manual", compactRequiresOperator: true },
  })
  return { desc, ...a }
}

describe("cron job proof at creation", () => {
  it("marks an operator creator proven only on a proven request", () => {
    const input = { callerSessionId: undefined, callerScopeOwnerId: undefined, credentialSessionId: undefined, registry }
    expect(asAnonymous(() => cronCreatorOf(input))).toEqual({ kind: "operator" })
    expect(asOperator(() => cronCreatorOf(input))).toEqual({ kind: "operator", proven: true })
    expect(asOperator(() => operatorCronCreator())).toEqual({ kind: "operator", proven: true })
  })

  it("refuses an anonymous cron compaction on a reserved session, and accepts a proven operator's", async () => {
    const target = spawnReserved()
    const scheduler = createCronScheduler({ sessionEvents: createSessionEventBus(), registry, workspace: tmp })
    try {
      const anonymous = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "prompt-session", sessionId: target.desc.id, prompt: "/compact" },
        createdBy: asAnonymous(() => operatorCronCreator()),
      })
      const refused = await scheduler.run(anonymous.id)
      expect(refused.result?.ok).toBe(false)
      expect(refused.result?.summary).toContain("without a proven operator identity")
      expect(target.sent).toEqual([])

      const proven = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "prompt-session", sessionId: target.desc.id, prompt: "/compact" },
        createdBy: asOperator(() => operatorCronCreator()),
      })
      const admitted = await scheduler.run(proven.id)
      expect(admitted.result?.ok).toBe(true)
      expect(target.sent.some(p => p.includes("/compact"))).toBe(true)
    } finally {
      scheduler.shutdown()
    }
  })

  it("refuses a claimed session's cron compaction and an old job without the proof mark", async () => {
    const target = spawnReserved()
    const claimed = recorder()
    const caller = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: claimed.session, adapterSlug: "fake" })
    const scheduler = createCronScheduler({ sessionEvents: createSessionEventBus(), registry, workspace: tmp })
    try {
      const claimedJob = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "prompt-session", sessionId: target.desc.id, prompt: "/compact" },
        createdBy: { kind: "session", sessionId: caller.id, proof: "claimed" },
      })
      const refusedClaimed = await scheduler.run(claimedJob.id)
      expect(refusedClaimed.result?.ok).toBe(false)
      expect(refusedClaimed.result?.summary).toContain("operator's agreement")
      expect(target.sent).toEqual([])

      const legacy = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "prompt-session", sessionId: target.desc.id, prompt: "/compact" },
        createdBy: { kind: "operator" },
      })
      const refusedLegacy = await scheduler.run(legacy.id)
      expect(refusedLegacy.result?.ok).toBe(false)
      expect(refusedLegacy.result?.summary).toContain("without a proven operator identity")
      expect(target.sent).toEqual([])
    } finally {
      scheduler.shutdown()
    }
  })

  it("refuses a compaction job created by an external or agent creator, never the daemon", async () => {
    const target = spawnReserved()
    const scheduler = createCronScheduler({ sessionEvents: createSessionEventBus(), registry, workspace: tmp })
    try {
      for (const createdBy of [{ kind: "external", id: "cli-1" } as const, { kind: "agent", cardKey: "card", agentId: "agent-1" } as const]) {
        const job = await scheduler.create({
          schedule: "0 0 1 1 *",
          action: { kind: "prompt-session", sessionId: target.desc.id, prompt: "/compact" },
          createdBy,
        })
        const res = await scheduler.run(job.id)
        expect(res.result?.ok).toBe(false)
        expect(res.result?.summary).toContain("without a proven operator identity")
      }
      expect(target.sent).toEqual([])
    } finally {
      scheduler.shutdown()
    }
  })

  it("carries a claimed session's proof through principalOfCreator on a tool job", async () => {
    const target = spawnReserved()
    const tools = inProcessTools(async () => {
      const server = new McpServer({ name: "job-proof", version: "0" })
      registerAgentTools(server, { registry, noCallerIdentity: "accept" })
      return server
    })
    const call = createGuardedToolCall({ tools, sessions: registry }).call
    const caller = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: recorder().session, adapterSlug: "fake" })
    const claimed = principalOfCreator({ kind: "session", sessionId: caller.id, proof: "claimed" })
    expect(claimed).toEqual({ kind: "session", sessionId: caller.id, verified: false })
    const denied = (await call(claimed, "agent_prompt", { sessionId: target.desc.id, prompt: "/compact" })) as { isError?: boolean }
    expect(denied.isError).toBe(true)
    expect(target.sent).toEqual([])
  })
})

describe("reserved compaction on spawn", () => {
  const reserved = { ...CONTEXT_CONTINUITY_DEFAULTS, mode: "manual" as const, compactRequiresOperator: true }

  it("refuses a reserved compaction at spawn before registering, closing the started session", async () => {
    const a = recorder()
    expect(() => asAnonymous(() => registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: a.session,
      adapterSlug: "fake",
      initialPrompt: "/compact",
      contextContinuity: reserved,
    }))).toThrow(/an unverified caller is refused/)
    await vi.waitFor(() => expect(a.closed()).toBe(true))
    expect(registry.list()).toEqual([])
    expect(a.sent).toEqual([])
  })

  it("settles a deferred spawn whose opening /compact is refused as failed, closing the session and revoking its credential", async () => {
    const a = recorder()
    const pending = asAnonymous(() => registry.spawnAgentPending({
      workspaceSlug: "default",
      cwd: tmp,
      adapterSlug: "fake",
      contextContinuity: reserved,
    }))
    const credDir = mkdtempSync(join(tmpdir(), "job-compaction-creds-"))
    const storePath = join(credDir, "session-credentials.json")
    clearSessionCredentials()
    attachSessionCredentialStore({ path: storePath })
    try {
      const delivered = deliverSessionToken(
        [{ name: "agentproto", transport: "http", ref: "http://127.0.0.1:18790/mcp" }],
        { mode: "shadow", adapter: "claude-code", daemonMcpUrl: "http://127.0.0.1:18790/mcp", sessionId: pending.id, configDir: join(credDir, "cfg"), cwd: tmp },
      )
      const tokenFile = delivered.env[SESSION_TOKEN_FILE_ENV]!
      const token = (JSON.parse(readFileSync(tokenFile, "utf8")) as { token: string }).token
      holdSecretSession(pending.id, { env: {}, revoke: async () => {} })
      expect(hasSessionCredential(pending.id)).toBe(true)
      expect(verifySessionToken(token)).toBe(pending.id)
      expect(hasSecretSession(pending.id)).toBe(true)
      expect(existsSync(tokenFile)).toBe(true)
      asAnonymous(() => registry.settlePendingAgent(pending.id, { ok: true, agentSession: a.session, cwd: tmp, initialPrompt: "/compact" }))
      const desc = registry.get(pending.id)!
      expect(desc.status).toBe("error")
      expect(desc.lastError).toContain("an unverified caller is refused")
      await vi.waitFor(() => {
        expect(hasSessionCredential(pending.id)).toBe(false)
        expect(verifySessionToken(token)).toBeUndefined()
        expect(existsSync(tokenFile)).toBe(false)
        expect(hasSecretSession(pending.id)).toBe(false)
      })
      expect(readFileSync(storePath, "utf8")).not.toContain(pending.id)
      expect(a.closed()).toBe(true)
      expect(a.sent).toEqual([])
    } finally {
      clearSessionCredentials()
      rmSync(credDir, { recursive: true, force: true })
    }
  })
})

describe("explicit daemon mark for internal compaction", () => {
  it("does not treat a plain job as the daemon, but lets the marked daemon compaction pass", async () => {
    const target = spawnReserved()
    await expect(runAsTask(undefined, () => registry.sendPrompt(target.desc.id, "/compact"))).rejects.toThrow(/without a proven operator identity/)
    await expect(runAsDaemon(() => registry.sendPrompt(target.desc.id, "/compact"))).resolves.toBeUndefined()
    expect(target.sent.some(p => p.includes("/compact"))).toBe(true)
  })
})

describe("queued items carry their admission verdict", () => {
  const startBusy = async () => {
    const target = spawnControlledReserved()
    const lines: string[] = []
    registry.attach(target.desc.id, line => lines.push(line))
    asOperator(() => registry.enqueuePrompt(target.desc.id, "work", {}))
    await vi.waitFor(() => expect(registry.get(target.desc.id)?.busy).toBe(true))
    return { ...target, lines, desc: registry.get(target.desc.id)! }
  }

  it("refuses an old queued compaction without a proof mark at drain", async () => {
    const target = await startBusy()
    target.desc.promptQueue = [{ id: "q_legacy", message: "/compact", queuedAt: new Date().toISOString() }]
    target.finish()
    await vi.waitFor(() => expect(target.lines.join("\n")).toContain("queued compaction prompt"))
    expect(target.sent.some(p => p.startsWith("/compact"))).toBe(false)
  })

  it("never lets an old queued answer word become an ordinary prompt on a reserved session", async () => {
    const target = await startBusy()
    target.desc.awaitingInput = true
    target.desc.awaitingQuestion = {
      source: "structured",
      text: "Context is at 80%. Continue fresh to avoid losing continuity?",
      options: ["continue-fresh", "keep-going"],
    }
    target.desc.promptQueue = [{ id: "q_old_answer", message: "keep-going", queuedAt: new Date().toISOString() }]
    target.finish()
    await vi.waitFor(() => expect(target.lines.join("\n")).toContain("reserves compaction to the operator, so an unverified caller may not answer"))
    expect(target.sent.some(p => p.includes("keep-going"))).toBe(false)
  })
})


describe("jobs never answer a parked context question", () => {
  it("refuses an anonymous job and a proven operator's job, on a session that does not reserve compaction, without sending the word", async () => {
    const a = recorder()
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: a.session, adapterSlug: "fake" })
    const park = () => {
      desc.awaitingInput = true
      desc.awaitingQuestion = {
        source: "structured",
        text: "Context is at 80%. Continue fresh to avoid losing continuity?",
        options: ["continue-fresh", "keep-going"],
      }
    }
    for (const opts of [{} as const, { operatorProven: true } as const]) {
      park()
      await expect(runAsTask(undefined, () => registry.enqueuePrompt(desc.id, "keep-going", {}), opts)).rejects.toThrow(/does not accept an answer/)
      expect(desc.awaitingInput).toBe(true)
      await expect(runAsTask(undefined, () => registry.sendPrompt(desc.id, "keep-going", {}), opts)).rejects.toThrow(/does not accept an answer/)
      expect(desc.awaitingInput).toBe(true)
    }
    expect(a.sent).toEqual([])
  })
})

describe("cron job proof on edit", () => {
  const action = { kind: "tool", tool: "worktree_gc" } as const
  const withScheduler = async <T>(fn: (scheduler: ReturnType<typeof createCronScheduler>) => Promise<T>): Promise<T> => {
    const scheduler = createCronScheduler({ sessionEvents: createSessionEventBus(), registry, workspace: tmp })
    try {
      return await fn(scheduler)
    } finally {
      scheduler.shutdown()
    }
  }

  it("drops a proven operator creator's proof when an unproven caller edits the action", async () => {
    await withScheduler(async scheduler => {
      const job = await scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: { kind: "operator", proven: true } })
      const edited = await scheduler.update(job.id, { action }, asAnonymous(() => operatorCronCreator()))
      expect(edited.createdBy).toEqual({ kind: "operator" })
      expect(scheduler.get(job.id)?.createdBy).toEqual({ kind: "operator" })
    })
  })

  it("drops a verified session creator's proof when another session edits the action", async () => {
    await withScheduler(async scheduler => {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action,
        createdBy: { kind: "session", sessionId: "sess_creator", proof: "proven" },
      })
      const edited = await scheduler.update(job.id, { action }, { kind: "session", sessionId: "sess_other", proof: "proven" })
      expect(edited.createdBy).toEqual({ kind: "session", sessionId: "sess_creator", proof: "claimed" })
    })
  })

  it("drops a verified session creator's proof when the same session edits by a bare claim", async () => {
    await withScheduler(async scheduler => {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action,
        createdBy: { kind: "session", sessionId: "sess_creator", proof: "proven" },
      })
      const edited = await scheduler.update(job.id, { action }, { kind: "session", sessionId: "sess_creator", proof: "claimed" })
      expect(edited.createdBy).toEqual({ kind: "session", sessionId: "sess_creator", proof: "claimed" })
    })
  })

  it("keeps the creator and its proof on a proven operator's action edit, and on the same verified session's edit", async () => {
    await withScheduler(async scheduler => {
      const operatorJob = await scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: { kind: "operator", proven: true } })
      const keptOperator = await scheduler.update(operatorJob.id, { action }, { kind: "operator", proven: true })
      expect(keptOperator.createdBy).toEqual({ kind: "operator", proven: true })

      const sessionJob = await scheduler.create({
        schedule: "0 0 1 1 *",
        action,
        createdBy: { kind: "session", sessionId: "sess_creator", proof: "proven" },
      })
      const keptByOperator = await scheduler.update(sessionJob.id, { action }, { kind: "operator", proven: true })
      expect(keptByOperator.createdBy).toEqual({ kind: "session", sessionId: "sess_creator", proof: "proven" })
      const keptBySession = await scheduler.update(sessionJob.id, { action }, { kind: "session", sessionId: "sess_creator", proof: "proven" })
      expect(keptBySession.createdBy).toEqual({ kind: "session", sessionId: "sess_creator", proof: "proven" })
    })
  })

  it("keeps the proof on schedule, label, pause and resume edits by an unproven caller", async () => {
    await withScheduler(async scheduler => {
      const job = await scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: { kind: "operator", proven: true } })
      const anonymous = asAnonymous(() => operatorCronCreator())
      expect((await scheduler.update(job.id, { schedule: "0 1 1 1 *" }, anonymous)).createdBy).toEqual({ kind: "operator", proven: true })
      expect((await scheduler.update(job.id, { label: "renamed", active: false }, anonymous)).createdBy).toEqual({ kind: "operator", proven: true })
      expect((await scheduler.update(job.id, { active: true, recurring: false }, anonymous)).createdBy).toEqual({ kind: "operator", proven: true })
    })
  })
})
