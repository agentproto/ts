/**
 * A turn that ends in error must say WHY in every place a human or parent
 * reads it: the `session:turn-end` event, the turn-retry notice, the derived
 * session outcome, and the notice sent to the parent.
 *
 * The detail is short and redacted (kind + truncated provider message), and
 * explicitly says "the harness gave no reason" when the adapter reported an
 * error without a message.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  buildSessionErrorDetail,
  formatSessionErrorDetail,
  HARNESS_GAVE_NO_REASON,
  redactErrorText,
  SESSION_ERROR_DETAIL_MAX,
} from "../lifecycle/error-detail.js"
import {
  createSessionsRegistry,
  NO_OUTPUT_STALL_TURN_ERROR,
  type AgentSessionLike,
  type AgentStreamEvent,
} from "../sessions/sessions.js"
import { createSessionEventBus, type SessionTurnEndEvent } from "../sessions/event-bus.js"
import { classifyTurnError, createTurnRetryController } from "../lifecycle/turn-retry.js"
import { resolveTurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import { wireSupervisorNotify } from "../orchestration/supervisor-notify.js"
import { deriveSessionOutcome } from "../lifecycle/outcome.js"

const tick = (ms = 20) => new Promise(res => setTimeout(res, ms))

function scriptedSession(events: AgentStreamEvent[]): AgentSessionLike {
  return {
    sessionId: "acp-scripted",
    async *send() {
      for (const evt of events) yield evt
    },
    async cancel() {},
    async close() {},
  }
}

function throwingSession(message: string): AgentSessionLike {
  return {
    sessionId: "acp-throwing",
    async *send() {
      throw new Error(message)
    },
    async cancel() {},
    async close() {},
  }
}

describe("error detail helper", () => {
  it("classifies the known failure kinds", () => {
    expect(buildSessionErrorDetail("429 Too Many Requests: rate limit exceeded").kind).toBe("quota")
    expect(buildSessionErrorDetail("Insufficient credits. Top up at https://opencode.ai/billing").kind).toBe("quota")
    expect(buildSessionErrorDetail("401 Unauthorized: invalid api key").kind).toBe("authentication")
    expect(buildSessionErrorDetail("EPROTO: The TLS handshake failed").kind).toBe("network")
    expect(buildSessionErrorDetail("Model not found: opencode-go/nope").kind).toBe("model")
    expect(buildSessionErrorDetail("something odd happened").kind).toBe("unknown")
  })

  it("reads the real OpenCode free-usage message as quota", () => {
    const message =
      "Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going"
    const detail = buildSessionErrorDetail(message)
    expect(detail).toEqual({ kind: "quota", message })
    expect(formatSessionErrorDetail(detail)).toBe(`quota: ${message}`)
  })

  it("says explicitly when the harness gave no reason", () => {
    for (const message of [undefined, null, "", "   "]) {
      expect(buildSessionErrorDetail(message as string | undefined)).toEqual({
        kind: "unknown",
        message: HARNESS_GAVE_NO_REASON,
      })
    }
  })

  it("keeps retry classification after redaction strips credentials and URL queries", () => {
    const raw = "429 Too Many Requests from https://api.example.com/v1/chat?api_key=secret-key-123&token=abc"
    const redacted = redactErrorText(raw)
    expect(redacted).not.toContain("secret-key-123")
    expect(redacted).not.toContain("api.example.com/v1/chat")
    expect(classifyTurnError(redacted)).toBe("rate-limit")
    expect(classifyTurnError(redacted)).toBe(classifyTurnError(raw))

    const auth = "401 Unauthorized: Authorization: Bearer sk-live-secret-999 then retry"
    expect(classifyTurnError(redactErrorText(auth))).toBe("auth")
  })

  it("truncates by code point without splitting an astral character", () => {
    const long = "a".repeat(SESSION_ERROR_DETAIL_MAX - 2) + "😀" + "tail"
    const detail = buildSessionErrorDetail(long)
    expect(detail.message.length).toBeLessThanOrEqual(SESSION_ERROR_DETAIL_MAX)
    expect(detail.message.endsWith("…")).toBe(true)
    expect(detail.message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(detail.message).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it("redacts credentials, authorization headers and full URLs with query strings, and truncates", () => {
    const secret = "Authorization: Bearer sk-secret-token-123456789 and https://api.example.com/v1/chat?api_key=supersecret&x=1"
    const detail = buildSessionErrorDetail(`401 ${secret}`)
    expect(detail.kind).toBe("authentication")
    expect(detail.message).not.toContain("sk-secret-token-123456789")
    expect(detail.message).not.toContain("supersecret")
    expect(detail.message).not.toContain("api.example.com/v1/chat")
    expect(detail.message).not.toMatch(/authorization/i)
    expect(detail.message.length).toBeLessThanOrEqual(SESSION_ERROR_DETAIL_MAX)
    expect(formatSessionErrorDetail(detail)).toContain("authentication")

    const rawHeader = buildSessionErrorDetail("400 rejected header authorization: raw-header-canary-42 then continued")
    expect(rawHeader.message).not.toContain("raw-header-canary-42")
    expect(rawHeader.message).toContain("then continued")

    const long = buildSessionErrorDetail("x".repeat(1000))
    expect(long.message.length).toBeLessThanOrEqual(SESSION_ERROR_DETAIL_MAX)
    expect(long.message.endsWith("…")).toBe(true)
  })
})

describe("turn-end error detail end to end", () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "turn-error-detail-"))
  })
  afterEach(async () => {
    await tick(30)
    rmSync(tmp, { recursive: true, force: true })
  })

  it("a bare turn-end error says the harness gave no reason on the event, descriptor and parent notice", async () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: scriptedSession([{ kind: "turn-end", reason: "completed" }]),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: scriptedSession([{ kind: "turn-end", reason: "error" }]),
      adapterSlug: "opencode",
      label: "worker",
      parentSessionId: parent.id,
      notifyParent: ["turn-end"],
    })
    const ends: SessionTurnEndEvent[] = []
    bus.on("session:turn-end", ev => ends.push(ev))

    await reg.sendPrompt(child.id, "go")

    expect(ends).toHaveLength(1)
    expect(ends[0]).toMatchObject({
      reason: "error",
      errorDetail: { kind: "unknown", message: HARNESS_GAVE_NO_REASON },
    })
    expect(reg.get(child.id)?.lastTurnErrorDetail).toEqual({
      kind: "unknown",
      message: HARNESS_GAVE_NO_REASON,
    })
    const notice = enqueueSpy.mock.calls.find(c => c[0] === parent.id)?.[1] as string | undefined
    expect(notice).toContain(HARNESS_GAVE_NO_REASON)
    reg.shutdown()
  })

  it("classifies and redacts a provider message across turn-end, retry notice and outcome", async () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    const secretMessage =
      "401 Unauthorized: Authorization: Bearer sk-secret-token-123456789 at https://api.example.com/v1/chat?api_key=supersecret"
    const turnEnds: SessionTurnEndEvent[] = []
    bus.on("session:turn-end", ev => turnEnds.push(ev))
    const notices: string[] = []
    const controller = createTurnRetryController({
      registry: {
        get: reg.get,
        list: reg.list,
        enqueuePrompt: reg.enqueuePrompt,
        patchTurnRetry: reg.patchTurnRetry,
        recordNotice: (id, text) => {
          notices.push(text)
          return reg.recordNotice(id, text)
        },
      },
      sessionEvents: bus,
      log: () => {},
    })
    const desc = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: scriptedSession([
        { kind: "error", error: { message: secretMessage } },
        { kind: "turn-end", reason: "error" },
      ]),
      adapterSlug: "opencode",
      turnRetry: resolveTurnRetryPolicy({ on: ["rate-limit"], maxRetries: 0 }),
    })

    await reg.sendPrompt(desc.id, "go")
    await tick()

    expect(turnEnds).toHaveLength(1)
    const detail = turnEnds[0]!.errorDetail!
    expect(detail.kind).toBe("authentication")
    expect(detail.message).not.toContain("sk-secret-token-123456789")
    expect(detail.message).not.toContain("supersecret")
    expect(turnEnds[0]!.error).not.toContain("sk-secret-token-123456789")
    expect(turnEnds[0]!.error).not.toContain("supersecret")
    expect(reg.get(desc.id)?.lastTurnErrorDetail).toEqual(detail)
    expect(notices.some(n => n.includes("[turn-retry] not retrying"))).toBe(true)
    expect(notices.some(n => n.includes("authentication"))).toBe(true)
    expect(notices.some(n => n.includes("sk-secret-token-123456789"))).toBe(false)

    reg.kill(desc.id)
    const outcome = reg.get(desc.id)?.outcome
    expect(outcome?.error).toEqual(detail)

    controller.dispose()
    reg.shutdown()
  })

  it("keeps keys, tokens, authorization headers and query URLs out of all four surfaces", async () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })
    const notices: string[] = []
    const retryEvents: unknown[] = []
    bus.on("session:turn-retry", ev => retryEvents.push(ev))
    const controller = createTurnRetryController({
      registry: {
        get: reg.get,
        list: reg.list,
        enqueuePrompt: reg.enqueuePrompt,
        patchTurnRetry: reg.patchTurnRetry,
        recordNotice: (id, text) => {
          notices.push(text)
          return reg.recordNotice(id, text)
        },
      },
      sessionEvents: bus,
      log: () => {},
    })
    const canaries = [
      "sk-live-key-canary-1234567890",
      "token-canary-abcdef",
      "raw-auth-canary-987654",
      "query-canary-xyz",
    ]
    const message =
      "401 Unauthorized: key sk-live-key-canary-1234567890 token=token-canary-abcdef " +
      "authorization: raw-auth-canary-987654 at https://api.example.com/v1/chat?api_key=query-canary-xyz"

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: scriptedSession([{ kind: "turn-end", reason: "completed" }]),
      adapterSlug: "claude-code",
    })
    const turnEnds: SessionTurnEndEvent[] = []
    bus.on("session:turn-end", ev => {
      if (ev.sessionId !== parent.id) turnEnds.push(ev)
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: scriptedSession([
        { kind: "error", error: { message } },
        { kind: "turn-end", reason: "error" },
      ]),
      adapterSlug: "opencode",
      label: "canary",
      parentSessionId: parent.id,
      notifyParent: ["turn-end"],
      turnRetry: resolveTurnRetryPolicy({ on: ["rate-limit"], maxRetries: 0 }),
    })

    await reg.sendPrompt(child.id, "go")
    await tick()

    expect(turnEnds).toHaveLength(1)
    expect(turnEnds[0]!.errorDetail?.kind).toBe("authentication")
    expect(notices.some(n => n.includes("[turn-retry] not retrying"))).toBe(true)
    const parentNotice = enqueueSpy.mock.calls.find(c => c[0] === parent.id)?.[1] as string | undefined
    expect(parentNotice).toContain("[child-done]")
    expect(parentNotice).toContain("authentication")
    const outcome = deriveSessionOutcome(reg.get(child.id)!)
    expect(outcome.error?.kind).toBe("authentication")

    const surfaces: Record<string, string> = {
      turnEndEvent: JSON.stringify(turnEnds[0]),
      retryEvent: JSON.stringify(retryEvents),
      retryNotices: notices.join("\n"),
      parentMessage: parentNotice ?? "",
      outcome: JSON.stringify(outcome),
    }
    for (const [name, text] of Object.entries(surfaces)) {
      for (const canary of canaries) {
        expect(text, `${name} leaked ${canary}`).not.toContain(canary)
      }
    }
    expect(surfaces.turnEndEvent).not.toMatch(/authorization:/i)
    expect(surfaces.retryNotices).not.toMatch(/authorization:/i)
    expect(surfaces.parentMessage).not.toMatch(/authorization:/i)
    expect(surfaces.outcome).not.toMatch(/authorization:/i)

    controller.dispose()
    reg.shutdown()
  })

  it("reads an OpenCode free-usage error as quota on the event, descriptor and outcome", async () => {
    const message =
      "Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going"
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    const turnEnds: SessionTurnEndEvent[] = []
    bus.on("session:turn-end", ev => turnEnds.push(ev))
    const desc = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: scriptedSession([
        { kind: "error", error: { message } },
        { kind: "turn-end", reason: "error" },
      ]),
      adapterSlug: "opencode",
    })

    await reg.sendPrompt(desc.id, "go")
    await tick()

    expect(turnEnds).toHaveLength(1)
    expect(turnEnds[0]!.errorDetail).toEqual({ kind: "quota", message })
    const after = reg.get(desc.id)!
    expect(after.lastTurnErrorDetail).toEqual({ kind: "quota", message })
    expect(deriveSessionOutcome(after).error).toEqual({ kind: "quota", message })

    reg.shutdown()
  })

  it("a thrown provider error records the redacted detail on the outcome and parent crash notice", async () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: scriptedSession([{ kind: "turn-end", reason: "completed" }]),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: throwingSession(
        "AI_APICallError: Insufficient credits. Top up at https://opencode.ai/billing?credits=1 Bearer sk-live-secret-abcdef123456",
      ),
      adapterSlug: "opencode",
      label: "migrated",
      parentSessionId: parent.id,
      notifyParentOnCrash: true,
    })

    await reg.sendPrompt(child.id, "go").catch(() => undefined)
    await tick()

    const outcome = reg.get(child.id)?.outcome
    expect(outcome?.error).toMatchObject({ kind: "quota" })
    expect(outcome?.error?.message).toContain("Insufficient credits")
    expect(outcome?.error?.message).not.toContain("sk-live-secret-abcdef123456")
    expect(outcome?.error?.message).not.toContain("credits=1")

    const notice = enqueueSpy.mock.calls.find(c => c[0] === parent.id)?.[1] as string | undefined
    expect(notice).toContain("[child-crashed]")
    expect(notice).toContain("quota")
    expect(notice).not.toContain("sk-live-secret-abcdef123456")
    reg.shutdown()
  })

  it("a later stall replaces a stale prior-turn error detail", async () => {
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let sendCount = 0
    const session: AgentSessionLike = {
      sessionId: "acp-sequential",
      async *send() {
        sendCount += 1
        if (sendCount === 1) {
          yield { kind: "error", error: { message: "502 Bad Gateway" } }
          yield { kind: "turn-end", reason: "error" }
          return
        }
        await gate
      },
      async cancel() {},
      async close() {},
    }
    const desc = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: session,
      adapterSlug: "opencode",
    })

    await reg.sendPrompt(desc.id, "first")
    expect(reg.get(desc.id)?.lastTurnErrorDetail).toEqual({ kind: "network", message: "502 Bad Gateway" })

    const second = reg.sendPrompt(desc.id, "second")
    await tick(20)
    expect(reg.get(desc.id)?.busy).toBe(true)
    expect(reg.markStalled(desc.id, Date.now())).toBe(true)
    const after = reg.get(desc.id)!
    expect(after.lastTurnErrorMessage).toBe(NO_OUTPUT_STALL_TURN_ERROR)
    expect(after.lastTurnErrorDetail).toEqual(buildSessionErrorDetail(NO_OUTPUT_STALL_TURN_ERROR))
    expect(deriveSessionOutcome(after).error).toEqual(buildSessionErrorDetail(NO_OUTPUT_STALL_TURN_ERROR))

    release()
    await second.catch(() => undefined)
    reg.kill(desc.id)
    reg.shutdown()
  })

  it("outcome derivation carries the detail for an errored descriptor and the no-reason fallback", () => {
    const base = {
      id: "s",
      kind: "agent-cli" as const,
      workspaceSlug: "default",
      command: "x",
      pid: null,
      status: "error" as const,
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:01:00.000Z",
    }
    expect(deriveSessionOutcome({ ...base, lastError: "Model not found: foo" }).error).toMatchObject({
      kind: "model",
    })
    expect(deriveSessionOutcome({ ...base, lastTurnReason: "error" }).error).toEqual({
      kind: "unknown",
      message: HARNESS_GAVE_NO_REASON,
    })
  })
})
