/**
 * Opt-in turn retry (`agent_start.turnRetry`, `turn-retry.ts`): a turn that
 * fails on a transient provider error (429, 5xx, a silent no-output stall) is
 * followed by a short continuation prompt to the SAME live session after
 * backoff — and every "never retry" case stays a plain stop.
 *
 * The integration half drives the real registry + event bus with fake
 * adapter sessions and millisecond backoffs, so it exercises the actual
 * turn-end / stall / interrupt paths in `sessions.ts`, not a mock of them.
 */

import { beforeAll, describe, it, expect } from "vitest"
import {
  createSessionsRegistry,
  NO_OUTPUT_STALL_TURN_ERROR,
  type AgentSessionLike,
  type AgentStreamEvent,
  type SessionDescriptor,
} from "../sessions/sessions.js"
import { createSessionEventBus, type SessionTurnRetryEvent } from "../sessions/event-bus.js"
import {
  buildContinuationPrompt,
  classifyTurnError,
  computeTurnRetryDelayMs,
  createTurnRetryController,
  decideTurnRetry,
  decideTurnRetryAction,
  extractHttpStatus,
  extractRetryAfterMs,
  isReadOnlyToolName,
  isSandboxSession,
  NO_OUTPUT_STALL_MARKER,
  TURN_RETRY_INTERRUPT_BY,
  TURN_RETRY_PROMPT_SOURCE,
  turnRetryGaveUpNotice,
  turnRetryGaveUpSenderNotice,
  turnRetryReplayTarget,
} from "../lifecycle/turn-retry.js"
import { parseTurnRetryPolicy, resolveTurnRetryPolicy, type TurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import type { MigrateSandboxSessionResult } from "../lifecycle/migrate.js"

// Load the module graph once, under its own limit: on a busy runner it takes
// seconds, which must not count against one test's timeout.
beforeAll(async () => {
  await import("../http/http-server.js")
}, 60_000)

// ── pure halves ──────────────────────────────────────────────────────────

describe("classifyTurnError", () => {
  it.each([
    ["429 status code (no body)", "rate-limit"],
    ["AI_APICallError: Rate limit exceeded for ling-3.1-flash-free", "rate-limit"],
    ["Too Many Requests", "rate-limit"],
    ["RESOURCE_EXHAUSTED: quota", "rate-limit"],
    ["502 Bad Gateway", "upstream-5xx"],
    ["upstream returned status: 503", "upstream-5xx"],
    ['{"type":"error","error":{"type":"overloaded_error"}}', "upstream-5xx"],
    ["Internal server error", "upstream-5xx"],
    ["HTTP 504", "upstream-5xx"],
    ["Endpoint is unavailable", "upstream-5xx"],
    ["Endpoint is currently unavailable", "upstream-5xx"],
    ["Endpoint unavailable", "upstream-5xx"],
    ["401 Unauthorized", "auth"],
    ["status: 403", "auth"],
    ["402 Payment Required", "usage-limit"],
    ["Invalid API key provided", "auth"],
    // Billing reported with a 429 is still billing — not retryable.
    ["429: insufficient_quota, check your plan", "usage-limit"],
    // pi's "NNN: body" shape: the leading status is the signal, and the body's
    // `server_error` type must not turn a billing refusal into a 5xx retry.
    ['402: {"type":"server_error","message":"Upstream request failed: Insufficient account funds"}', "usage-limit"],
    ['{"type":"server_error","message":"Upstream request failed: Insufficient account funds"}', "usage-limit"],
    ["Insufficient wallet balance", "usage-limit"],
    ["insufficient available credits", "usage-limit"],
    // Real opencode Go refusal of 2026-11-14 (providerID=opencode-go, org id elided): the wallet is empty.
    ["AI_APICallError: Insufficient balance. Top up at https://opencode.ai/console/org_X/billing?credits=1.", "usage-limit"],
    ["Your credit balance is too low to access the Anthropic API", "usage-limit"],
    // codex-acp on an exhausted ChatGPT workspace (the turn itself fails with a
    // bare "Internal error"; `providerLimitFromTurnText` recovers this line).
    ["Your workspace is out of credits. Add credits to continue.", "usage-limit"],
    // Real opencode Go plan-window cap of 2026-11-14/15 (already a usage cap, with its reset time).
    ["AI_APICallError: OpenCode Go usage limit reached (weekly, resets in 1d 9h). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/org_X/go.", "usage-limit"],
    // A rejected key stays auth: the account is broken, not spent.
    ["AI_APICallError: Invalid API key", "auth"],
    ["401: invalid x-api-key", "auth"],
    ['503: {"type":"server_error","message":"Upstream request failed"}', "upstream-5xx"],
    ["Insufficient permissions to list funds", "other"],
    ["Go usage limit exceeded", "usage-limit"],
    ["You've hit your session limit · resets 5pm", "usage-limit"],
    ["Internal error: You've hit your weekly limit · resets 12pm (Europe/Paris)", "usage-limit"],
    ["You've hit your weekly usage limit", "usage-limit"],
    ["Weekly limit reached", "usage-limit"],
    ["weekly usage limit exceeded", "usage-limit"],
    ["429 Too Many Requests: rate limit exceeded", "rate-limit"],
    ["429: requests per minute limit reached", "rate-limit"],
    ["context length exceeded: max_tokens 500", "other"],
    ["Internal error: API Error: 400 ...", "other"],
    ["missing_required_parameter: Missing required parameter 'messages[2].reasoning_content'", "other"],
    [NO_OUTPUT_STALL_MARKER, "no-output-stall"],
    [undefined, "other"],
  ])("%s → %s", (message, expected) => {
    expect(classifyTurnError(message)).toBe(expected)
  })

  it("classifies the live OpenCode Zen out-of-funds refusal as an empty account (usage-limit)", () => {
    const live = '402: {"type":"server_error","message":"Upstream request failed: Insufficient account funds"}'
    expect(extractHttpStatus(live)).toBe(402)
    expect(classifyTurnError(live)).toBe("usage-limit")
  })

  it("the stall marker matches the registry's constant", () => {
    expect(NO_OUTPUT_STALL_MARKER).toBe(NO_OUTPUT_STALL_TURN_ERROR)
  })
})

describe("extractHttpStatus", () => {
  it.each([
    ["402: out of credits", 402],
    ['  503: {"type":"server_error"}', 503],
    ["429 status code (no body)", 429],
    ["status: 503", 503],
  ])("%s → %s", (message, expected) => {
    expect(extractHttpStatus(message)).toBe(expected)
  })

  it.each([
    "max_tokens 500",
    "context length exceeded: max_tokens 500",
    "request 402 bytes over the limit: see docs",
    "999: not a status",
  ])("does not read a bare number as a status: %s", message => {
    expect(extractHttpStatus(message)).toBeUndefined()
  })
})

describe("backoff + hints", () => {
  const policy = resolveTurnRetryPolicy({ on: ["rate-limit"], baseDelayMs: 1000, factor: 2, maxDelayMs: 5000 })
  it("compounds and caps", () => {
    expect([0, 1, 2, 3].map(a => computeTurnRetryDelayMs(policy, a))).toEqual([1000, 2000, 4000, 5000])
  })
  it("raises the delay to a retry-after hint, still capped", () => {
    expect(computeTurnRetryDelayMs(policy, 0, 3000)).toBe(3000)
    expect(computeTurnRetryDelayMs(policy, 0, 60_000)).toBe(5000)
  })
  it.each([
    ["Rate limited. Retry after 30s", 30_000],
    ["retry-after: 12", 12_000],
    ["please try again in 2 minutes", 120_000],
    ["retry in 250ms", 250],
    ["rate limited", undefined],
  ])("extractRetryAfterMs(%s) = %s", (msg, ms) => {
    expect(extractRetryAfterMs(msg)).toBe(ms)
  })
})

describe("parseTurnRetryPolicy", () => {
  it("fills defaults from the shorthand", () => {
    expect(parseTurnRetryPolicy("all")).toEqual({
      on: ["rate-limit", "upstream-5xx", "no-output-stall"],
      action: "retry",
      maxRetries: 3,
      maxMigrations: 2,
      baseDelayMs: 5000,
      factor: 2,
      maxDelayMs: 60000,
    })
    expect(parseTurnRetryPolicy("rate-limit, upstream-5xx")?.on).toEqual(["rate-limit", "upstream-5xx"])
  })
  it("accepts an object or JSON string", () => {
    expect(parseTurnRetryPolicy('{"on":["rate-limit"],"maxRetries":5,"retryAfterToolCalls":true}')).toMatchObject({
      on: ["rate-limit"],
      maxRetries: 5,
      retryAfterToolCalls: true,
    })
  })
  it("accepts a non-negative maxMigrations (0 = never migrate)", () => {
    expect(parseTurnRetryPolicy({ on: ["rate-limit"], action: "migrate", maxMigrations: 0 })).toMatchObject({
      action: "migrate",
      maxMigrations: 0,
    })
  })
  it("rejects invalid input whole", () => {
    expect(parseTurnRetryPolicy("crashed")).toBeUndefined()
    // An empty `on` is the explicit opt-out (kept, not invalid)...
    expect(parseTurnRetryPolicy({ on: [] })).toMatchObject({ on: [] })
    expect(parseTurnRetryPolicy({ on: ["rate-limit"], maxRetries: -1 })).toBeUndefined()
    expect(parseTurnRetryPolicy({ on: ["rate-limit"], maxMigrations: -1 })).toBeUndefined()
    expect(parseTurnRetryPolicy("{bad")).toBeUndefined()
  })
})

describe("isReadOnlyToolName", () => {
  it.each([
    ["read", true],
    ["Read File", true],
    ["grep", true],
    ["webfetch", true],
    ["bash", false],
    ["edit", false],
    ["Write /tmp/x", false],
    ["", false],
  ])("%s → %s", (name, ro) => {
    expect(isReadOnlyToolName(name)).toBe(ro)
  })
})

describe("decideTurnRetry", () => {
  const policy: TurnRetryPolicy = resolveTurnRetryPolicy({ on: ["rate-limit", "upstream-5xx", "no-output-stall"] })
  const desc = (over: Partial<SessionDescriptor> = {}): SessionDescriptor =>
    ({ id: "s", kind: "agent-cli", status: "running", turnRetry: policy, ...over }) as SessionDescriptor
  const errEnd = (error: string, extra: object = {}) => ({ kind: "turn-end" as const, reason: "error", error, ...extra })

  it("ignores a session without the policy and a non-error turn-end", () => {
    expect(decideTurnRetry(desc({ turnRetry: undefined }), errEnd("429 status code")).action).toBe("ignore")
    expect(decideTurnRetry(desc(), { kind: "turn-end", reason: "completed" }).action).toBe("ignore")
  })
  it("retries a rate-limit with the first backoff", () => {
    expect(decideTurnRetry(desc(), errEnd("429 status code"))).toMatchObject({
      action: "retry",
      errorClass: "rate-limit",
      attempt: 1,
      delayMs: 5000,
    })
  })
  it("never retries a killed / exited / errored session (kill, cost-cap kill)", () => {
    for (const status of ["killed", "exited", "error"] as const) {
      expect(decideTurnRetry(desc({ status }), errEnd("429 status code"))).toMatchObject({ action: "skip" })
    }
  })
  it("names the session's lastError when a dead session is not retried", () => {
    expect(
      decideTurnRetry(desc({ status: "error", lastError: "adapter exited: missing API key" }), errEnd("429 status code")),
    ).toMatchObject({
      action: "skip",
      skipReason: "session error: adapter exited: missing API key",
    })
  })
  it("never retries an interrupted turn", () => {
    expect(decideTurnRetry(desc(), errEnd("429 status code", { interrupted: true }))).toMatchObject({
      action: "skip",
      skipReason: "turn was interrupted",
    })
  })
  it("never retries after a governance policy failure (cost budget)", () => {
    expect(decideTurnRetry(desc(), errEnd("429 status code"), { halted: true })).toMatchObject({ action: "skip" })
  })
  it("ignores a stall that is not the no-output stall", () => {
    expect(decideTurnRetry(desc({ lastTurnErrorMessage: "429 status code" }), { kind: "stall" }).action).toBe("ignore")
    expect(decideTurnRetry(desc({ lastTurnErrorMessage: NO_OUTPUT_STALL_MARKER }), { kind: "stall" })).toMatchObject({
      action: "retry",
      errorClass: "no-output-stall",
    })
  })
  it("reports exhaustion once maxRetries consecutive retries were sent", () => {
    expect(decideTurnRetry(desc({ turnRetryAttempts: 3 }), errEnd("503 Service Unavailable"))).toMatchObject({
      action: "exhausted",
      attempts: 3,
    })
  })
})

// ── integration: real registry + controller ──────────────────────────────

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Fake adapter: each turn plays the next script (the last one repeats). A
 *  script is the event list for that turn; `"hang"` waits until cancel(). */
function scriptedSession(scripts: Array<AgentStreamEvent[] | "hang">) {
  const prompts: string[] = []
  let turn = 0
  let release: (() => void) | undefined
  const session: AgentSessionLike = {
    sessionId: "scripted",
    async *send(message: unknown) {
      prompts.push(typeof message === "string" ? message : JSON.stringify(message))
      const script = scripts[Math.min(turn, scripts.length - 1)]!
      turn += 1
      if (script === "hang") {
        await new Promise<void>(resolve => {
          release = resolve
        })
        yield { kind: "turn-end", reason: "cancelled" }
        return
      }
      for (const evt of script) yield evt
    },
    async cancel() {
      release?.()
      release = undefined
    },
    async close() {},
  }
  return { session, prompts }
}

const ok: AgentStreamEvent[] = [
  { kind: "text-delta", text: "done\n" },
  { kind: "turn-end", reason: "completed" },
]
const fail = (message: string, before: AgentStreamEvent[] = []): AgentStreamEvent[] => [
  ...before,
  { kind: "error", error: { message } },
  { kind: "turn-end", reason: "error" },
]
const toolCall = (toolName: string, id: string): AgentStreamEvent[] => [
  { kind: "tool-call", toolCallId: id, toolName, arguments: {} } as AgentStreamEvent,
  { kind: "tool-result", toolCallId: id, result: "ok" } as AgentStreamEvent,
]

const FAST = { baseDelayMs: 5, factor: 1, maxDelayMs: 5 }

function harness(scripts: Array<AgentStreamEvent[] | "hang">, turnRetry?: Parameters<typeof resolveTurnRetryPolicy>[0]) {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const notices: string[] = []
  const controller = createTurnRetryController({
    registry: {
      get: registry.get,
      list: registry.list,
      enqueuePrompt: registry.enqueuePrompt,
      patchTurnRetry: registry.patchTurnRetry,
      recordNotice: (id, text) => {
        notices.push(text)
        return registry.recordNotice(id, text)
      },
      notifyPromptSender: (id, text) => registry.notifyPromptSender(id, text),
    },
    sessionEvents,
    log: () => {},
  })
  const events: SessionTurnRetryEvent[] = []
  sessionEvents.on("session:turn-retry", ev => events.push(ev))
  const { session, prompts } = scriptedSession(scripts)
  const desc = registry.spawnAgent({
    workspaceSlug: "default",
    cwd: "/tmp",
    agentSession: session,
    adapterSlug: "fake",
    ...(turnRetry ? { turnRetry: resolveTurnRetryPolicy(turnRetry) } : {}),
  })
  const phases = () => events.map(e => e.phase)
  const done = () => {
    controller.dispose()
    registry.shutdown()
  }
  return { sessionEvents, registry, controller, events, notices, phases, prompts, desc, done }
}

describe("turn retry — retried classes", () => {
  it.each([
    ["rate-limit", "429 status code (no body)"],
    ["upstream-5xx", "502 Bad Gateway"],
  ] as const)("%s: sends one continuation prompt, counts it, resets on a clean turn", async (cls, message) => {
    const h = harness([fail(message), ok], { on: [cls], ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.prompts.length === 2 && h.registry.get(h.desc.id)?.busy === false, "continuation turn")

    expect(h.prompts[1]).toContain(buildContinuationPrompt(message))
    expect(h.phases()).toEqual(["scheduled", "sent"])
    expect(h.events[0]).toMatchObject({ errorClass: cls, attempt: 1, maxRetries: 3, delayMs: 5, error: message })
    // The clean continuation turn reset the counter.
    await until(() => h.registry.get(h.desc.id)?.turnRetryAttempts === undefined, "counter reset")
    expect(h.registry.get(h.desc.id)?.nextTurnRetryAt).toBeUndefined()
    h.done()
  })

  it("exposes the retry counter on the descriptor while failures persist, then gives up", async () => {
    const h = harness([fail("429 status code")], { on: ["rate-limit"], maxRetries: 2, ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.phases().includes("exhausted"), "exhaustion")

    expect(h.prompts).toHaveLength(3) // original + 2 retries
    expect(h.phases()).toEqual(["scheduled", "sent", "scheduled", "sent", "exhausted"])
    expect(h.registry.get(h.desc.id)?.turnRetryAttempts).toBe(2)
    expect(h.registry.get(h.desc.id)?.lastTurnRetryAt).toBeDefined()
    await sleep(20)
    expect(h.prompts).toHaveLength(3)
    h.done()
  })

  it("no-output-stall: interrupts the stuck turn and re-prompts", async () => {
    const h = harness(["hang", ok], { on: ["no-output-stall"], ...FAST })
    const first = h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.registry.get(h.desc.id)?.busy === true, "turn start")
    expect(h.registry.markStalled(h.desc.id, Date.now())).toBe(true)

    await first
    await until(() => h.prompts.length === 2 && h.registry.get(h.desc.id)?.busy === false, "continuation turn")
    // A stall produced nothing: the retry re-sends the INSTRUCTION, not a
    // "continue" nothing was ever started for.
    expect(h.prompts[1]).toContain("go")
    expect(h.phases()).toEqual(["scheduled", "sent"])
    expect(h.events[0]?.errorClass).toBe("no-output-stall")
    h.done()
  })

  it("retries a turn that only made read-only tool calls", async () => {
    const h = harness([fail("429 status code", toolCall("read", "t1")), ok], { on: ["rate-limit"], ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.prompts.length === 2, "continuation")
    h.done()
  })

  it("retries an EPROTO cut after read-only shell commands (opencode titles the call with its command)", async () => {
    const shell = (command: string, id: string): AgentStreamEvent[] => [
      { kind: "tool-call", toolCallId: id, toolName: "bash", arguments: {} } as AgentStreamEvent,
      { kind: "tool-call", toolCallId: id, toolName: command, arguments: { command }, isUpdate: true } as AgentStreamEvent,
      { kind: "tool-result", toolCallId: id, result: "ok" } as AgentStreamEvent,
    ]
    const h = harness(
      [
        fail("EPROTO: The TLS handshake failed. Does the server speak TLS on this port?", [
          ...shell("git status --short && git diff --stat", "t1"),
          ...shell('grep -n "turn-retry" /tmp/x.log | tail -20', "t2"),
          ...toolCall("read", "t3"),
        ]),
        ok,
      ],
      { on: ["upstream-5xx"], ...FAST },
    )
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.prompts.length === 2, "continuation")
    expect(h.phases()).toEqual(["scheduled", "sent"])
    h.done()
  })

  it("retryAfterToolCalls opts a side-effecting turn back in", async () => {
    const h = harness([fail("429 status code", toolCall("bash", "t1")), ok], {
      on: ["rate-limit"],
      retryAfterToolCalls: true,
      ...FAST,
    })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.prompts.length === 2, "continuation")
    h.done()
  })

  it("records each transition as a transcript notice", async () => {
    const h = harness([fail("429 status code"), ok], { on: ["rate-limit"], ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.prompts.length === 2, "continuation")
    expect(h.notices).toEqual([
      "[turn-retry] rate-limit: retry 1/3 in 0s",
      "[turn-retry] retry 1/3 (rate-limit) — sending continuation prompt",
    ])
    h.done()
  })
})

describe("turn retry — never retried", () => {
  async function expectNoRetry(
    h: ReturnType<typeof harness>,
    expectedPhases: string[],
  ): Promise<void> {
    await sleep(30)
    expect(h.prompts).toHaveLength(1)
    expect(h.phases()).toEqual(expectedPhases)
    expect(h.registry.get(h.desc.id)?.turnRetryAttempts).toBeUndefined()
    h.done()
  }

  it("off by default: no policy, no event, no prompt", async () => {
    const h = harness([fail("429 status code")])
    await h.registry.sendPrompt(h.desc.id, "go")
    await expectNoRetry(h, [])
  })

  it.each(["401 Unauthorized", "403 Forbidden"])("auth error %s", async message => {
    const h = harness([fail(message)], { on: ["rate-limit", "upstream-5xx", "no-output-stall"], ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await expectNoRetry(h, ["skipped"])
    expect(h.events[0]?.errorClass).toBe("auth")
  })

  it("an empty wallet (402) is a usage cap, not retried on the same config unless opted in", async () => {
    const h = harness([fail("402 Payment Required")], { on: ["rate-limit", "upstream-5xx", "no-output-stall"], ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await expectNoRetry(h, ["skipped"])
    expect(h.events[0]?.errorClass).toBe("usage-limit")
  })

  it("a class not listed in `on`", async () => {
    const h = harness([fail("502 Bad Gateway")], { on: ["rate-limit"], ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await expectNoRetry(h, ["skipped"])
  })

  it("retries an upstream-5xx error 'Endpoint is unavailable'", async () => {
    const h = harness([fail("Endpoint is unavailable"), ok], {
      on: ["upstream-5xx"],
      ...FAST,
    })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.prompts.length === 2 && h.registry.get(h.desc.id)?.busy === false, "continuation turn")

    expect(h.prompts[1]).toContain(buildContinuationPrompt("Endpoint is unavailable"))
    expect(h.phases()).toEqual(["scheduled", "sent"])
    expect(h.events[0]).toMatchObject({ errorClass: "upstream-5xx", attempt: 1, maxRetries: 3, delayMs: 5, error: "Endpoint is unavailable" })
    // The clean continuation turn reset the counter.
    await until(() => h.registry.get(h.desc.id)?.turnRetryAttempts === undefined, "counter reset")
    expect(h.registry.get(h.desc.id)?.nextTurnRetryAt).toBeUndefined()
    h.done()
  })

  it("never retries a missing_required_parameter error", async () => {
    const h = harness([fail("missing_required_parameter: Missing required parameter 'messages[2].reasoning_content'")], {
      on: ["rate-limit", "upstream-5xx", "no-output-stall"],
      ...FAST,
    })
    await h.registry.sendPrompt(h.desc.id, "go")
    await expectNoRetry(h, ["skipped"])
    expect(h.events[0]?.errorClass).toBe("other")
  })

  it("a turn that already made a side-effecting tool call", async () => {
    const h = harness([fail("429 status code", toolCall("bash", "t1"))], { on: ["rate-limit"], ...FAST })
    await h.registry.sendPrompt(h.desc.id, "go")
    await expectNoRetry(h, ["skipped"])
    expect(h.events[0]?.skipReason).toContain("bash")
  })

  it("an EPROTO cut after read-only commands and one edit", async () => {
    const h = harness(
      [
        fail("EPROTO: The TLS handshake failed. Does the server speak TLS on this port?", [
          ...toolCall("git status --short && git diff --stat", "t1"),
          ...toolCall("edit", "t2"),
        ]),
      ],
      { on: ["upstream-5xx"], ...FAST },
    )
    await h.registry.sendPrompt(h.desc.id, "go")
    await expectNoRetry(h, ["skipped"])
    expect(h.events[0]?.skipReason).toContain("1 possibly side-effecting tool call(s) (edit)")
  })

  it("a user interrupt (turn ends interrupted, even with an error)", async () => {
    // The adapter reports a 429 as its turn is cancelled — still the user's Stop.
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const controller = createTurnRetryController({ registry, sessionEvents, log: () => {} })
    const phases: string[] = []
    sessionEvents.on("session:turn-retry", ev => phases.push(ev.phase))
    let release!: () => void
    let sends = 0
    const session: AgentSessionLike = {
      sessionId: "interrupted",
      async *send() {
        sends += 1
        await new Promise<void>(r => (release = r))
        yield { kind: "error", error: { message: "429 status code" } }
        yield { kind: "turn-end", reason: "error" }
      },
      async cancel() {
        release()
      },
      async close() {},
    }
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: session,
      adapterSlug: "fake",
      turnRetry: resolveTurnRetryPolicy({ on: ["rate-limit"], ...FAST }),
    })
    const turn = registry.sendPrompt(desc.id, "go")
    await until(() => registry.get(desc.id)?.busy === true, "turn start")
    await registry.interruptSession(desc.id)
    await turn.catch(() => {})
    await sleep(30)
    expect(sends).toBe(1)
    expect(phases).toEqual(["skipped"])
    controller.dispose()
    registry.shutdown()
  })

  it("a kill during the backoff window cancels the pending retry", async () => {
    const h = harness([fail("429 status code")], { on: ["rate-limit"], baseDelayMs: 40, factor: 1, maxDelayMs: 40 })
    await h.registry.sendPrompt(h.desc.id, "go")
    expect(h.controller.pendingIds()).toEqual([h.desc.id])
    expect(h.registry.get(h.desc.id)?.nextTurnRetryAt).toBeDefined()
    await h.registry.kill(h.desc.id)
    await expectNoRetry(h, ["scheduled", "cancelled"])
  })

  it("a user prompt during the backoff window supersedes the retry", async () => {
    const h = harness([fail("429 status code"), ok], { on: ["rate-limit"], baseDelayMs: 40, factor: 1, maxDelayMs: 40 })
    await h.registry.sendPrompt(h.desc.id, "go")
    await h.registry.sendPrompt(h.desc.id, "do something else")
    await sleep(70)
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1]).toContain("do something else")
    expect(h.phases()).toEqual(["scheduled", "cancelled"])
    h.done()
  })

  it("a failed governance policy (cost budget) halts retries", async () => {
    const h = harness([fail("429 status code")], { on: ["rate-limit"], baseDelayMs: 40, factor: 1, maxDelayMs: 40 })
    await h.registry.sendPrompt(h.desc.id, "go")
    h.sessionEvents.emit({ type: "policy:failed", policyId: "p1", sessionId: h.desc.id, ts: new Date().toISOString() })
    await sleep(60)
    expect(h.prompts).toHaveLength(1)
    expect(h.phases()).toEqual(["scheduled", "cancelled"])
    h.done()
  })

  it("a stall that recovers before the backoff lands", async () => {
    const h = harness(["hang"], { on: ["no-output-stall"], baseDelayMs: 40, factor: 1, maxDelayMs: 40 })
    const turn = h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.registry.get(h.desc.id)?.busy === true, "turn start")
    h.registry.markStalled(h.desc.id, Date.now())
    h.registry.clearStalled(h.desc.id)
    await sleep(60)
    expect(h.prompts).toHaveLength(1)
    expect(h.phases()).toEqual(["scheduled", "cancelled"])
    await h.registry.interruptSession(h.desc.id)
    await turn.catch(() => {})
    h.done()
  })
})

// ── admission decides the `sent` transition ─────────────────────────────

/** A controller driven through its narrow structural registry slice, with no
 *  real session behind it: `enqueuePrompt` is whatever the test says, so the
 *  `sent` transition and the attempt booking can be observed directly. */
function stubHarness(opts: {
  enqueuePrompt: (id: string, message: unknown, o?: { interrupt?: boolean; interruptBy?: string; source?: string; dedupeKey?: string }) => Promise<unknown>
  row?: Partial<SessionDescriptor>
  turnRetry?: Parameters<typeof resolveTurnRetryPolicy>[0]
}) {
  const sessionEvents = createSessionEventBus()
  const events: SessionTurnRetryEvent[] = []
  sessionEvents.on("session:turn-retry", ev => events.push(ev))
  const notices: string[] = []
  const senderNotices: string[] = []
  const enqueued: Array<{ message: unknown; opts?: { interrupt?: boolean; dedupeKey?: string } }> = []
  const row = {
    id: "s1",
    kind: "agent-cli",
    status: "running",
    turnRetry: resolveTurnRetryPolicy(opts.turnRetry ?? { on: ["rate-limit"], ...FAST }),
    ...opts.row,
  } as SessionDescriptor
  const registry = {
    get: (id: string) => (id === row.id ? row : undefined),
    list: () => [row],
    enqueuePrompt: async (id: string, message: unknown, o?: { interrupt?: boolean; interruptBy?: string; source?: string; dedupeKey?: string }) => {
      if (id !== row.id) throw new Error(`no session "${id}"`)
      enqueued.push({
        message,
        ...(o?.interrupt !== undefined || o?.dedupeKey !== undefined
          ? { opts: { ...(o?.interrupt !== undefined ? { interrupt: o.interrupt } : {}), ...(o?.dedupeKey !== undefined ? { dedupeKey: o.dedupeKey } : {}) } }
          : {}),
      })
      return opts.enqueuePrompt(id, message, o)
    },
    recordNotice: (id: string, text: string) => {
      if (id !== row.id) return false
      notices.push(text)
      return true
    },
    notifyPromptSender: (id: string, text: string) => {
      if (id !== row.id) return
      senderNotices.push(text)
    },
    patchTurnRetry: (id: string, patch: Record<string, unknown>) => {
      if (id !== row.id) return false
      const r = row as unknown as Record<string, unknown>
      for (const key of ["turnRetryAttempts", "lastTurnRetryAt", "nextTurnRetryAt"] as const) {
        if (!(key in patch)) continue
        const value = patch[key]
        if (value === null || value === undefined) delete r[key]
        else r[key] = value
      }
      return true
    },
  }
  const controller = createTurnRetryController({ registry, sessionEvents, log: () => {} })
  const turnEnd = (error: string) =>
    sessionEvents.emit({
      type: "session:turn-end",
      sessionId: row.id,
      awaitingInput: false,
      reason: "error",
      error,
      ts: new Date().toISOString(),
    })
  const emit = (ev: Parameters<typeof sessionEvents.emit>[0]) => sessionEvents.emit(ev)
  return { row, events, notices, senderNotices, enqueued, controller, turnEnd, emit, phases: () => events.map(e => e.phase) }
}

/** Emit a clean turn-end (a manual prompt completed) through the bus. */
function emitCleanTurnEnd(h: ReturnType<typeof stubHarness>): void {
  h.emit({
    type: "session:turn-end",
    sessionId: h.row.id,
    awaitingInput: false,
    reason: "completed",
    ts: new Date().toISOString(),
  })
}

describe("turn retry — admission decides the `sent` transition", () => {
  it("a rejected admission is not `sent`, costs nothing against maxRetries", async () => {
    const h = stubHarness({
      enqueuePrompt: async () => {
        throw new Error("SessionNotAliveError: resume failed — session s1")
      },
      turnRetry: { on: ["rate-limit"], maxRetries: 1, ...FAST },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("cancelled"), "rejected admission")

    expect(h.enqueued).toHaveLength(1)
    expect(h.phases()).toEqual(["scheduled", "cancelled"])
    expect(h.events[1]).toMatchObject({ phase: "cancelled", attempt: 1, errorClass: "rate-limit" })
    expect(h.events[1]?.skipReason).toContain("continuation prompt rejected")
    // No send notice, only a cancellation one — and the counter untouched.
    expect(h.notices.some(n => n.includes("sending continuation prompt"))).toBe(false)
    expect(h.notices).toContain(
      "[turn-retry] cancelled retry 1: continuation prompt rejected: SessionNotAliveError: resume failed — session s1",
    )
    expect(h.row.turnRetryAttempts).toBeUndefined()
    expect(h.row.lastTurnRetryAt).toBeUndefined()

    // The failed admission did not burn the budget: the next failure still
    // reaches `enqueuePrompt` instead of reporting `exhausted`.
    h.turnEnd("429 status code")
    await until(() => h.phases().length === 4, "the retry budget survived the rejection")
    expect(h.enqueued).toHaveLength(2)
    expect(h.phases()).toEqual(["scheduled", "cancelled", "scheduled", "cancelled"])
    h.controller.dispose()
  })

  it("a successful admission is what marks `sent` and books the attempt", async () => {
    const h = stubHarness({ enqueuePrompt: async () => ({ queued: false, delivery: "delivered" }) })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("sent"), "sent transition")

    expect(h.enqueued).toHaveLength(1)
    expect(h.phases()).toEqual(["scheduled", "sent"])
    expect(h.notices).toEqual([
      "[turn-retry] rate-limit: retry 1/3 in 0s",
      "[turn-retry] retry 1/3 (rate-limit) — sending continuation prompt",
    ])
    expect(h.row.turnRetryAttempts).toBe(1)
    expect(h.row.lastTurnRetryAt).toBeDefined()
    h.controller.dispose()
  })

  it("a retry that lands while the session moved on writes the `[turn-retry]` notice", async () => {
    // Same guard as a kill during the backoff window, but the timer fires
    // first: another turn is busy by the time the retry is ready.
    const h = stubHarness({ enqueuePrompt: async () => ({}), row: { busy: true, turnsCompleted: 0 } })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("cancelled"), "stale retry")

    expect(h.enqueued).toHaveLength(0)
    expect(h.phases()).toEqual(["scheduled", "cancelled"])
    expect(h.events[1]?.skipReason).toBe("the session moved on (new turn) before the retry landed")
    expect(h.notices).toContain(
      "[turn-retry] cancelled retry 1: the session moved on (new turn) before the retry landed",
    )
    h.controller.dispose()
  })

  describe("a manual prompt sent during a pending retry backoff", () => {
    it("a newer turn-end cancels the pending retry, and a clean one resets the counter", async () => {
      const h = stubHarness({ enqueuePrompt: async () => ({}), row: { turnsCompleted: 0 } })
      h.turnEnd("429 status code")
      await until(() => h.phases().includes("scheduled"), "retry scheduled")

      // The user typed "go on" and the turn ran — its turn-end (clean)
      // supersedes the pending retry: the timer is cancelled, no prompt is
      // enqueued underneath the user's, and the booked attempt (only booked
      // on `sent`, never here) is not double-counted: the counter is REset.
      h.row.turnsCompleted = 1
      emitCleanTurnEnd(h)
      await until(() => h.phases().includes("cancelled"), "pending retry cancelled")
      expect(h.enqueued).toHaveLength(0)
      expect(h.row.turnRetryAttempts).toBeUndefined()

      // A next failure counts from 1 again.
      h.turnEnd("429 status code")
      await until(() => h.phases().filter(x => x === "scheduled").length === 2, "re-scheduled")
      expect(h.events.at(-1)).toMatchObject({ phase: "scheduled", attempt: 1 })
      h.controller.dispose()
    })

    it("a manual turn that fails while a retry is pending re-schedules the SAME attempt, not a second one", async () => {
      const h = stubHarness({ enqueuePrompt: async () => ({}), row: { turnsCompleted: 0 } })
      h.turnEnd("429 status code")
      await until(() => h.phases().includes("scheduled"), "retry scheduled")

      // The manual "go on" turn itself failed for a transient reason: the
      // pending retry for the OLDER turn is cancelled, the failed manual turn
      // gets its own decision — still the FIRST attempt of this budget.
      h.row.turnsCompleted = 1
      h.turnEnd("429 status code")
      await until(() => h.phases().includes("cancelled"), "stale pending retry cancelled")
      const scheduled = h.events.filter(e => e.phase === "scheduled")
      expect(scheduled).toHaveLength(2)
      expect(scheduled[0]).toMatchObject({ attempt: 1 })
      expect(scheduled[1]).toMatchObject({ attempt: 1 })
      expect(h.row.turnRetryAttempts).toBeUndefined()
      h.controller.dispose()
    })
  })
})

describe("turn-end event fields the controller relies on", () => {
  it("carries toolCalls and interrupted", async () => {
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const ends: Array<{ toolCalls?: string[]; interrupted?: boolean }> = []
    sessionEvents.on("session:turn-end", ev => ends.push({ toolCalls: ev.toolCalls, interrupted: ev.interrupted }))
    const { session } = scriptedSession([[...toolCall("bash", "a"), ...toolCall("read", "b"), ...ok], "hang"])
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: session, adapterSlug: "fake" })
    await registry.sendPrompt(desc.id, "one")
    const second = registry.sendPrompt(desc.id, "two")
    await until(() => registry.get(desc.id)?.busy === true, "second turn")
    await registry.interruptSession(desc.id)
    await second.catch(() => {})
    expect(ends[0]).toEqual({ toolCalls: ["bash", "read"], interrupted: undefined })
    expect(ends[1]).toEqual({ toolCalls: undefined, interrupted: true })
    registry.shutdown()
  })

  it("the continuation prompt carries the daemon provenance", () => {
    expect(TURN_RETRY_PROMPT_SOURCE).toBe("daemon:turn-retry")
  })
})

describe("turnRetry plumbing", () => {
  it("POST /sessions/agent forwards a resolved policy and drops an invalid one", async () => {
    const { buildSpawnSessionHttpArgs } = await import("../http/http-server.js")
    expect(buildSpawnSessionHttpArgs({ turnRetry: "rate-limit" }, "x").turnRetry).toEqual(
      resolveTurnRetryPolicy({ on: ["rate-limit"] }),
    )
    expect(
      buildSpawnSessionHttpArgs({ turnRetry: { on: ["upstream-5xx"], maxRetries: 1 } }, "x").turnRetry,
    ).toMatchObject({ on: ["upstream-5xx"], maxRetries: 1 })
    expect(buildSpawnSessionHttpArgs({ turnRetry: { on: ["crashed"] } }, "x").turnRetry).toBeUndefined()
    // An empty `on` (or a null body) is the explicit opt-out — kept, not dropped.
    expect(buildSpawnSessionHttpArgs({ turnRetry: { on: [] } }, "x").turnRetry).toMatchObject({ on: [] })
    expect(buildSpawnSessionHttpArgs({ turnRetry: null }, "x").turnRetry).toMatchObject({ on: [] })
    expect(buildSpawnSessionHttpArgs({ turnRetry: "off" }, "x").turnRetry).toMatchObject({ on: [] })
    expect(buildSpawnSessionHttpArgs({}, "x").turnRetry).toBeUndefined()
  })

  it("agent_start schema and user presets accept the input shape", async () => {
    const { userPresetSchema } = await import("../user-presets.js")
    expect(userPresetSchema.parse({ id: "free-zen", label: "Free Zen", turnRetry: { on: ["rate-limit"] } }).turnRetry).toEqual({
      on: ["rate-limit"],
    })
    expect(() => userPresetSchema.parse({ id: "x", label: "x", turnRetry: { on: ["nope"] } })).toThrow()
    // An explicit opt-out is stored as-is (empty `on`, or a JSON null).
    expect(userPresetSchema.parse({ id: "x", label: "x", turnRetry: { on: [] } }).turnRetry).toEqual({ on: [] })
    expect(userPresetSchema.parse({ id: "x", label: "x", turnRetry: null }).turnRetry).toBeNull()
    expect(
      userPresetSchema.parse({ id: "x", label: "x", turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 4 } })
        .turnRetry,
    ).toEqual({ on: ["rate-limit"], action: "migrate", maxMigrations: 4 })
  })

  it("agent_start accepts action and maxMigrations (object and JSON-string turnRetry)", async () => {
    const { agentStartInputSchema } = await import("../spawn/agent-start-schema.js")
    const base = { adapter: "claude-code", prompt: "hi" }
    expect(agentStartInputSchema.parse({ ...base, turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 2 } }).turnRetry).toEqual({
      on: ["rate-limit"],
      action: "migrate",
      maxMigrations: 2,
    })
    // `jsonTolerant` also carries the knobs through a JSON-stringified value.
    expect(
      agentStartInputSchema.parse({ ...base, turnRetry: '{"on":["rate-limit"],"action":"migrate","maxMigrations":1}' })
        .turnRetry,
    ).toEqual({ on: ["rate-limit"], action: "migrate", maxMigrations: 1 })
    // The default action stays "retry" once the policy is resolved.
    expect(resolveTurnRetryPolicy({ on: ["rate-limit"] })).toMatchObject({ action: "retry", maxMigrations: 2 })
    expect(() => agentStartInputSchema.parse({ ...base, turnRetry: { on: ["rate-limit"], action: "rotate" } })).toThrow()
    expect(() => agentStartInputSchema.parse({ ...base, turnRetry: { on: ["rate-limit"], maxMigrations: -1 } })).toThrow()
  })
})

// ── turnRetry.action: "migrate" ────────────────────────────────────────────

describe("isSandboxSession", () => {
  it("returns true for remote agent-cli sessions", () => {
    expect(isSandboxSession({ kind: "agent-cli", remote: true })).toBe(true)
  })
  it("returns false for local agent-cli sessions", () => {
    expect(isSandboxSession({ kind: "agent-cli", remote: false })).toBe(false)
  })
  it("returns false for non-agent-cli sessions", () => {
    expect(isSandboxSession({ kind: "external", remote: true })).toBe(false)
  })
})

describe("decideTurnRetryAction", () => {
  const baseRetry = {
    action: "retry" as const,
    errorClass: "rate-limit" as const,
    attempt: 1,
    delayMs: 5000,
    error: "429 status code",
  }
  const rule = { action: "migrate" as const, maxRetries: 3, maxMigrations: 2 }

  it("passes through unchanged when action is retry", () => {
    const result = decideTurnRetryAction(baseRetry, { ...rule, action: "retry" }, { kind: "agent-cli", remote: true }, { attempts: 0, migrations: 0 })
    expect(result.action).toBe("retry")
    if (result.action === "retry") expect(result.delayMs).toBe(5000)
  })

  it("falls back to retry with note when session is not sandbox", () => {
    const result = decideTurnRetryAction(baseRetry, rule, { kind: "agent-cli", remote: false }, { attempts: 0, migrations: 0 })
    expect(result.action).toBe("retry")
    if (result.action === "retry") expect(result.note).toContain("needs a sandbox session")
  })

  it("migrates when sandbox session and under migration cap", () => {
    const result = decideTurnRetryAction(baseRetry, rule, { kind: "agent-cli", remote: true }, { attempts: 0, migrations: 0 })
    expect(result.action).toBe("migrate")
    if (result.action === "migrate") {
      expect(result.errorClass).toBe("rate-limit")
      expect(result.attempt).toBe(1)
      expect(result.error).toBe("429 status code")
    }
  })

  it("falls back to retry with note when migration cap reached but retry budget remains", () => {
    const result = decideTurnRetryAction(baseRetry, rule, { kind: "agent-cli", remote: true }, { attempts: 0, migrations: 2 })
    expect(result.action).toBe("retry")
    if (result.action === "retry") expect(result.note).toContain("migration cap reached")
  })

  it("gives up when both migration cap and retry budget are spent", () => {
    const result = decideTurnRetryAction(baseRetry, rule, { kind: "agent-cli", remote: true }, { attempts: 3, migrations: 2 })
    expect(result.action).toBe("give-up")
    if (result.action === "give-up") {
      expect(result.errorClass).toBe("rate-limit")
      expect(result.attempts).toBe(3)
      expect(result.migrations).toBe(2)
      expect(result.error).toBe("429 status code")
    }
  })

  it("uses 1-based migration attempt number", () => {
    const r1 = decideTurnRetryAction(baseRetry, rule, { kind: "agent-cli", remote: true }, { attempts: 0, migrations: 0 })
    const r2 = decideTurnRetryAction(baseRetry, rule, { kind: "agent-cli", remote: true }, { attempts: 0, migrations: 1 })
    if (r1.action === "migrate") expect(r1.attempt).toBe(1)
    if (r2.action === "migrate") expect(r2.attempt).toBe(2)
  })
})

describe("turnRetryGaveUpNotice", () => {
  it("names the migrations only when the migrate action was in play", () => {
    // Plain `exhausted` — the wording this notice always had.
    expect(turnRetryGaveUpNotice({ attempts: 3, errorClass: "rate-limit" })).toBe(
      "[turn-retry] gave up after 3 consecutive retries (rate-limit) — leaving the session idle",
    )
    expect(turnRetryGaveUpNotice({ attempts: 3, errorClass: "rate-limit", migrations: 2 })).toBe(
      "[turn-retry] gave up after 3 consecutive retries and 2 migrations (rate-limit) — leaving the session idle",
    )
    expect(turnRetryGaveUpNotice({ attempts: 1, errorClass: "upstream-5xx", migrations: 1 })).toBe(
      "[turn-retry] gave up after 1 consecutive retries and 1 migration (upstream-5xx) — leaving the session idle",
    )
    // A `maxMigrations: 0` policy that gives up says so rather than hiding it.
    expect(turnRetryGaveUpNotice({ attempts: 1, errorClass: "rate-limit", migrations: 0 })).toBe(
      "[turn-retry] gave up after 1 consecutive retries and 0 migrations (rate-limit) — leaving the session idle",
    )
  })
})

describe("turn retry — migrate action (wired with fake migrateSession)", () => {
  const FAST = { baseDelayMs: 0, factor: 1, maxDelayMs: 0 }

  function makeMigrationResult(newId: string): MigrateSandboxSessionResult {
    return {
      ok: true,
      descriptor: { id: newId, kind: "agent-cli", status: "running", remote: true } as SessionDescriptor,
      migratedFrom: "s1",
      checkpoint: {} as any,
      restore: { source: "live", snapshot: {} as any, branch: "main", record: {} as any },
      oldSessionKilled: false,
    }
  }

  function migrateHarness(opts: {
    migrateSession?: (prev: SessionDescriptor) => Promise<MigrateSandboxSessionResult>
    row?: Partial<SessionDescriptor>
    turnRetry?: Parameters<typeof resolveTurnRetryPolicy>[0]
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
    restartSession?: (prev: SessionDescriptor, overrides: { model?: string }) => Promise<SessionDescriptor>
  }) {
    const sessionEvents = createSessionEventBus()
    const events: SessionTurnRetryEvent[] = []
    sessionEvents.on("session:turn-retry", ev => events.push(ev))
    const notices: string[] = []
    const enqueued: Array<{ sessionId: string; message: unknown }> = []
    const row = {
      id: "s1",
      kind: "agent-cli",
      status: "running",
      remote: true,
      turnRetry: resolveTurnRetryPolicy(opts.turnRetry ?? { on: ["rate-limit"], action: "migrate", maxMigrations: 2, ...FAST }),
      ...opts.row,
    } as SessionDescriptor
    // Every row the controller can see — `s1` plus whatever a migration
    // patches into existence (the fake `migrateSession` "spawns" it, the
    // first `patchTurnRetry` lands it here, exactly like the real registry
    // holding the descriptor `migrateSandboxSession` created).
    const rows = new Map<string, SessionDescriptor>([[row.id, row]])
    const rowFor = (id: string): SessionDescriptor | undefined => {
      const existing = rows.get(id)
      if (existing) return existing
      if (id === row.id || !/^s\d+$/.test(id)) return undefined
      const created = {
        id,
        kind: "agent-cli",
        status: "running",
        remote: true,
        turnRetry: row.turnRetry,
      } as SessionDescriptor
      rows.set(id, created)
      return created
    }
    const registry = {
      get: (id: string) => rows.get(id),
      list: () => [...rows.values()],
      enqueuePrompt: async (id: string, message: unknown) => {
        if (!rowFor(id)) throw new Error(`no session "${id}"`)
        enqueued.push({ sessionId: id, message })
        return { queued: false, delivery: "delivered" }
      },
      recordNotice: (id: string, text: string) => {
        if (!rowFor(id)) return false
        notices.push(text)
        return true
      },
      patchTurnRetry: (id: string, patch: Record<string, unknown>) => {
        const r = rowFor(id)
        if (!r) return false
        const target = r as unknown as Record<string, unknown>
        for (const key of ["turnRetryAttempts", "turnMigrations", "lastTurnRetryAt", "nextTurnRetryAt"] as const) {
          if (!(key in patch)) continue
          const value = patch[key]
          if (value === null || value === undefined) delete target[key]
          else target[key] = value
        }
        return true
      },
    }
    const controller = createTurnRetryController({
      registry,
      sessionEvents,
      migrateSession: opts.migrateSession,
      ...(opts.restartSession ? { restartSession: opts.restartSession } : {}),
      log: () => {},
      setTimer: opts.setTimer ?? (fn => setTimeout(fn, 0)),
    })
    const turnEnd = (error: string, sessionId = row.id) =>
      sessionEvents.emit({
        type: "session:turn-end",
        sessionId,
        awaitingInput: false,
        reason: "error",
        error,
        ts: new Date().toISOString(),
      })
    return {
      row,
      rows,
      events,
      notices,
      enqueued,
      controller,
      turnEnd,
      phases: () => events.map(e => e.phase),
    }
  }

  it("migrates sandbox session to fresh box and re-prompts there", async () => {
    const h = migrateHarness({
      migrateSession: async () => makeMigrationResult("s2"),
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 2, ...FAST },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("migrated"), "migration")

    // Migration emits scheduled + migrated (no sent phase - sent is for in-place retries)
    expect(h.phases()).toEqual(["scheduled", "migrated"])
    expect(h.events[1]).toMatchObject({ phase: "migrated", attempt: 1, migratedTo: "s2" })
    expect(h.notices).toContain("[turn-retry] rate-limit: migrate 1/2 to a fresh box in 0s")
    expect(h.notices).toContain("[turn-retry] migrated 1/2 (rate-limit) — the session moved to s2; re-prompting it")
    // Continuation prompt sent on the NEW session
    expect(h.enqueued).toHaveLength(1)
    expect(h.enqueued[0]?.sessionId).toBe("s2")
    // Migration counter booked on old session
    expect(h.row.turnMigrations).toBe(1)
    h.controller.dispose()
  })

  it("a migrated box is handed the instruction itself, not a generic continue", async () => {
    // A fresh box is a new conversation: a "continue" names work nothing there
    // was ever started for, so the instruction (and only it) goes over.
    const h = migrateHarness({
      migrateSession: async () => makeMigrationResult("s2"),
      row: { lastPrompt: { ts: "p1", text: "ship the fix" } },
    })
    h.turnEnd("429 status code")
    await until(() => h.enqueued.length === 1, "prompt on the migrated session")

    expect(h.enqueued[0]?.sessionId).toBe("s2")
    expect(h.enqueued[0]?.message).toBe("ship the fix")
    h.controller.dispose()
  })

  it("a migrated box with no instruction on the row still gets a continuation prompt", async () => {
    const h = migrateHarness({ migrateSession: async () => makeMigrationResult("s2") })
    h.turnEnd("429 status code")
    await until(() => h.enqueued.length === 1, "continuation on the migrated session")

    expect(h.enqueued[0]?.message).toContain("Continue where you stopped")
    h.controller.dispose()
  })

  it("usage-limit with action migrate moves to a fresh box (new IP) without a backoff retry", async () => {
    const h = migrateHarness({
      migrateSession: async () => makeMigrationResult("s2"),
      turnRetry: { on: ["usage-limit"], action: "migrate", maxMigrations: 2, ...FAST },
    })
    h.turnEnd("Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go")
    await until(() => h.phases().includes("migrated"), "usage-limit migration")

    expect(h.phases()).toEqual(["scheduled", "migrated"])
    expect(h.events[1]).toMatchObject({ errorClass: "usage-limit", migratedTo: "s2" })
    expect(h.enqueued.map(e => e.sessionId)).toEqual(["s2"])
    expect(h.row.turnRetryAttempts).toBeUndefined()
    h.controller.dispose()
  })

  it("usage-limit whose migration fails gives up instead of re-prompting the capped box", async () => {
    const h = migrateHarness({
      migrateSession: async () => {
        throw new Error("box boot failed")
      },
      turnRetry: { on: ["usage-limit"], action: "migrate", maxMigrations: 2, ...FAST },
    })
    h.turnEnd("usage limit exceeded")
    await until(() => h.phases().includes("skipped"), "give up after failed migration")

    expect(h.phases()).toEqual(["scheduled", "migrate-failed", "skipped"])
    expect(h.enqueued).toHaveLength(0)
    expect(h.row.turnRetryAttempts).toBeUndefined()
    h.controller.dispose()
  })

  it("falls back to normal retry when migrateSession is not wired", async () => {
    const h = migrateHarness({
      migrateSession: undefined,
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 2, ...FAST },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("sent"), "fallback retry")

    expect(h.phases()).toEqual(["scheduled", "migrate-failed", "sent"])
    expect(h.events[1]?.phase).toBe("migrate-failed")
    expect(h.events[1]?.skipReason).toBe("no migration orchestrator is configured")
    // Normal retry booked on old session
    expect(h.row.turnRetryAttempts).toBe(1)
    expect(h.row.turnMigrations).toBeUndefined()
    h.controller.dispose()
  })

  it("falls back to normal retry when migrateSession throws", async () => {
    const h = migrateHarness({
      migrateSession: async () => { throw new Error("box boot failed") },
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 2, ...FAST },
    } as any)
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("sent"), "fallback retry after throw")

    expect(h.phases()).toEqual(["scheduled", "migrate-failed", "sent"])
    expect(h.events[1]?.skipReason).toContain("migration failed: box boot failed")
    expect(h.row.turnRetryAttempts).toBe(1)
    h.controller.dispose()
  })

  it("stops at maxMigrations and falls back to normal retry", async () => {
    const h = migrateHarness({
      migrateSession: async () => makeMigrationResult("s2"),
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 1, ...FAST },
      row: { turnMigrations: 1 },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("sent"), "cap reached fallback")

    // When cap reached, falls back to normal retry WITHOUT migrate-failed phase
    // (migrate-failed is only for actual migration attempts that fail)
    expect(h.phases()).toEqual(["scheduled", "sent"])
    // The fallback note is recorded in the transcript
    expect(h.notices.some(n => n.includes("no migration: migration cap reached"))).toBe(true)
    h.controller.dispose()
  })

  it("gives up when both maxMigrations and maxRetries are spent", async () => {
    const h = migrateHarness({
      migrateSession: async () => makeMigrationResult("s2"),
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 1, maxRetries: 1, ...FAST },
      row: { turnMigrations: 1, turnRetryAttempts: 1 },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("exhausted"), "give up")

    // give-up emits exhausted directly, no scheduled phase
    expect(h.phases()).toEqual(["exhausted"])
    expect(h.events[0]?.phase).toBe("exhausted")
    h.controller.dispose()
  })

  it("carries the migration budget onto the migrated session and spends it across sessions", async () => {
    const h = migrateHarness({
      migrateSession: async prev => makeMigrationResult(prev.id === "s1" ? "s2" : "s3"),
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 2, maxRetries: 3, ...FAST },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().filter(p => p === "migrated").length === 1, "first migration")
    expect(h.rows.get("s2")?.turnMigrations).toBe(1)

    // The NEW session fails again: `fireMigration` carried the counter over,
    // so its own attempt is the carried `p.attempt` + 1 — booked on the row
    // it leaves behind AND on the one the next migration lands on.
    h.turnEnd("429 status code", "s2")
    await until(() => h.phases().filter(p => p === "migrated").length === 2, "second migration")
    expect(h.events.filter(e => e.phase === "migrated").map(e => e.attempt)).toEqual([1, 2])
    expect(h.rows.get("s2")?.turnMigrations).toBe(2)
    expect(h.rows.get("s3")?.turnMigrations).toBe(2)

    // maxMigrations (2) is now spent ACROSS sessions: the next failure on the
    // current box falls back to a normal retry instead of migrating again.
    h.turnEnd("429 status code", "s3")
    await until(() => h.phases().includes("sent"), "cap-spent fallback")

    expect(h.phases()).toEqual(["scheduled", "migrated", "scheduled", "migrated", "scheduled", "sent"])
    expect(h.notices).toContain(
      "[turn-retry] no migration: migration cap reached (2/2) — retrying on the current box",
    )
    expect(h.rows.get("s3")?.turnRetryAttempts).toBe(1)
    expect(h.rows.get("s3")?.turnMigrations).toBe(2)
    expect(h.enqueued.map(e => e.sessionId)).toEqual(["s2", "s3", "s3"])
    h.controller.dispose()
  })

  it("once both caps are spent across sessions, the migrated session gives up", async () => {
    const h = migrateHarness({
      migrateSession: async prev => makeMigrationResult(prev.id === "s1" ? "s2" : "s3"),
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 1, maxRetries: 1, ...FAST },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("migrated"), "first migration")

    // The migrated session carries the migration cap but no spent retry
    // budget: its next failure falls back to a retry on its own box…
    h.turnEnd("429 status code", "s2")
    await until(() => h.phases().includes("sent"), "cap-spent fallback on the new box")
    expect(h.notices).toContain(
      "[turn-retry] no migration: migration cap reached (1/1) — retrying on the current box",
    )

    // …and that retry burning the last attempt leaves the following failure
    // nothing to migrate and nothing to retry: a plain give-up.
    h.turnEnd("429 status code", "s2")
    await until(() => h.phases().includes("exhausted"), "give up across sessions")

    expect(h.phases()).toEqual(["scheduled", "migrated", "scheduled", "sent", "exhausted"])
    expect(h.notices).toContain("[turn-retry] gave up after 1 consecutive retries (rate-limit) — leaving the session idle")
    expect(h.enqueued.map(e => e.sessionId)).toEqual(["s2", "s2"])
    expect(h.rows.get("s2")?.turnMigrations).toBe(1)
    h.controller.dispose()
  })

  it("a failed migration with the retry budget spent gives up instead of booking a retry", async () => {
    // The migration is held on its backoff timer so the retry budget can be
    // spent while it is in flight — `fireMigration` must then report
    // exhaustion rather than book an over-budget retry on the current box.
    let land: (() => void) | undefined
    const h = migrateHarness({
      migrateSession: async () => {
        throw new Error("box boot failed")
      },
      turnRetry: { on: ["rate-limit"], action: "migrate", maxMigrations: 2, maxRetries: 1, ...FAST },
      setTimer: fn => {
        land = fn
        return 0 as unknown as ReturnType<typeof setTimeout>
      },
    })
    h.turnEnd("429 status code")
    expect(h.phases()).toEqual(["scheduled"])

    h.row.turnRetryAttempts = 1
    land!()
    await until(() => h.phases().includes("exhausted"), "give up after a failed migration")

    expect(h.phases()).toEqual(["scheduled", "migrate-failed", "exhausted"])
    expect(h.enqueued).toHaveLength(0)
    expect(h.row.turnRetryAttempts).toBe(1)
    expect(h.notices).toContain(
      "[turn-retry] did not migrate 1/2 (migration failed: box boot failed) — the retry budget is spent",
    )
    expect(h.notices).toContain(
      "[turn-retry] gave up after 1 consecutive retries and 1 migration (rate-limit) — leaving the session idle",
    )
    h.controller.dispose()
  })

  it("usage-limit whose migration fails with the retry budget spent still walks the fallback chain", async () => {
    let land: (() => void) | undefined
    const restarts: Array<{ model?: string }> = []
    const h = migrateHarness({
      migrateSession: async () => {
        throw new Error("box boot failed")
      },
      restartSession: async (prev, overrides) => {
        restarts.push(overrides)
        return prev
      },
      turnRetry: {
        on: ["usage-limit"],
        action: "migrate",
        maxMigrations: 2,
        maxRetries: 1,
        fallback: [{ model: "opencode/big-pickle" }],
        ...FAST,
      },
      setTimer: fn => {
        land = fn
        return 0 as unknown as ReturnType<typeof setTimeout>
      },
    })
    h.turnEnd("Free usage limit reached. Free models work in OpenCode (https://opencode.ai)")
    expect(h.phases()).toEqual(["scheduled"])

    h.row.turnRetryAttempts = 1
    land!()
    await until(() => h.enqueued.length === 1, "fallback continuation")

    expect(h.phases()).toEqual(["scheduled", "migrate-failed"])
    expect(restarts).toEqual([{ model: "opencode/big-pickle" }])
    expect(h.notices.join("\n")).toContain("the retry budget is spent")
    expect(h.notices.join("\n")).not.toContain("leaving the session idle")
    h.controller.dispose()
  })
})

// ── an interruption the retry performed itself ───────────────────────────

describe("turn retry — its own interruption", () => {
  it("still retries a turn the RETRY cut, and only that one", () => {
    const policy = resolveTurnRetryPolicy({ on: ["rate-limit", "no-output-stall"] })
    const desc = { id: "s1", kind: "agent-cli", status: "running", turnRetry: policy } as SessionDescriptor
    const end = (extra: object) => ({ kind: "turn-end" as const, reason: "error", error: "429 status code", interrupted: true, ...extra })

    expect(decideTurnRetry(desc, end({ interruptedBy: TURN_RETRY_INTERRUPT_BY }))).toMatchObject({
      action: "retry",
      errorClass: "rate-limit",
    })
    // Every other provenance is somebody's Stop: a person, a console, an agent.
    for (const by of ["interruptSession", "enqueuePrompt", "agent:parent", undefined]) {
      expect(decideTurnRetry(desc, end(by === undefined ? {} : { interruptedBy: by }))).toMatchObject({
        action: "skip",
        skipReason: "turn was interrupted",
      })
    }
  })

  it("replays the instruction under a stable identity, and nothing without one", () => {
    expect(turnRetryReplayTarget({ lastPrompt: { ts: "p1", text: "ship the fix" } })).toEqual({
      text: "ship the fix",
      dedupeKey: "turn-retry:p1",
    })
    expect(turnRetryReplayTarget({})).toBeUndefined()
    expect(turnRetryReplayTarget({ lastPrompt: { ts: "p1", text: "   " } })).toBeUndefined()
  })

  it("labels the turn-end it caused, and is not cancelled by it", async () => {
    const h = harness(["hang", ok], { on: ["no-output-stall"], ...FAST })
    const ends: Array<{ interrupted?: boolean; interruptedBy?: string }> = []
    h.sessionEvents.on("session:turn-end", ev =>
      ends.push({
        ...(ev.interrupted !== undefined ? { interrupted: ev.interrupted } : {}),
        ...(ev.interruptedBy !== undefined ? { interruptedBy: ev.interruptedBy } : {}),
      }),
    )
    const turn = h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.registry.get(h.desc.id)?.busy === true, "turn start")
    expect(h.registry.markStalled(h.desc.id, Date.now())).toBe(true)

    await turn
    await until(() => h.prompts.length === 2 && h.registry.get(h.desc.id)?.busy === false, "replayed instruction")
    expect(ends[0]).toEqual({ interrupted: true, interruptedBy: TURN_RETRY_INTERRUPT_BY })
    // The instruction came back — not the generic "continue" of an error turn.
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1]).not.toContain("Continue where you stopped")
    // Its own cut does not read as "the stalled turn recovered".
    expect(h.phases()).toEqual(["scheduled", "sent"])
    h.done()
  })

  it("a person's Stop during the stall backoff still cancels the retry", async () => {
    const h = harness(["hang"], { on: ["no-output-stall"], baseDelayMs: 40, factor: 1, maxDelayMs: 40 })
    const turn = h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.registry.get(h.desc.id)?.busy === true, "turn start")
    h.registry.markStalled(h.desc.id, Date.now())
    await sleep(10)
    await h.registry.interruptSession(h.desc.id)
    await turn.catch(() => {})
    await sleep(60)
    expect(h.prompts).toHaveLength(1)
    expect(h.phases()).toEqual(["scheduled", "cancelled"])
    h.done()
  })

  it("never delivers the instruction twice: a second stall continues instead", async () => {
    const h = harness(["hang", "hang", ok], { on: ["no-output-stall"], maxRetries: 3, ...FAST })
    const turn = h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.registry.get(h.desc.id)?.busy === true, "turn start")
    h.registry.markStalled(h.desc.id, Date.now())
    await turn
    await until(() => h.prompts.length === 2 && h.registry.get(h.desc.id)?.busy === true, "replayed instruction")
    // Second stall of the same episode: the instruction is already in the
    // session (same identity), so the retry continues instead of re-sending it.
    h.registry.markStalled(h.desc.id, Date.now())
    await until(() => h.prompts.length === 3 && h.registry.get(h.desc.id)?.busy === false, "continuation")
    expect(h.prompts[1]).not.toContain("Continue where you stopped")
    expect(h.prompts[2]).toContain("Continue where you stopped")
    expect(h.notices.join("\n")).toContain("the instruction is already in this session")
    expect(h.phases()).toEqual(["scheduled", "sent", "scheduled", "sent"])
    h.done()
  })

  it("warns the instruction's sender when the retries are over", async () => {
    // A real registry: the sender is the session that spawned this one, and its
    // inbox is where the notice has to land. It is busy on its own turn, so the
    // notice parks instead of racing into a turn.
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const controller = createTurnRetryController({ registry, sessionEvents, log: () => {} })
    const parentTurn = scriptedSession(["hang"])
    const parent = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: parentTurn.session,
      adapterSlug: "fake",
    })
    const parentWork = registry.sendPrompt(parent.id, "supervise")
    await until(() => registry.get(parent.id)?.busy === true, "parent turn start")

    const childTurn = scriptedSession([fail("429 status code"), fail("429 status code")])
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: childTurn.session,
      adapterSlug: "fake",
      parentSessionId: parent.id,
      turnRetry: resolveTurnRetryPolicy({ on: ["rate-limit"], maxRetries: 1, ...FAST }),
    })
    void registry.sendPrompt(desc.id, "ship the fix").catch(() => {})

    await until(() => (registry.listInbox(parent.id)?.length ?? 0) > 0, "sender notice")
    const notice = registry.listInbox(parent.id)![0]!
    expect(notice.kind).toBe("notice")
    expect(notice.text).toContain("ship the fix")
    expect(notice.text).toContain("nothing will re-run it")
    expect(notice.text).toContain("Re-send it with agent_prompt")
    expect(notice.data).toMatchObject({ kind: "turn-retry-gave-up", sessionId: desc.id })

    await registry.interruptSession(parent.id)
    await parentWork.catch(() => {})
    controller.dispose()
    registry.shutdown()
  })

  it("names the unanswered instruction in the give-up notice", async () => {
    const h = stubHarness({
      enqueuePrompt: async () => ({}),
      row: { turnRetryAttempts: 3, lastPrompt: { ts: "p1", text: "ship the fix" } },
    })
    h.turnEnd("429 status code")
    await until(() => h.phases().includes("exhausted"), "exhausted")

    expect(h.senderNotices).toHaveLength(1)
    expect(h.senderNotices[0]).toContain("gave up after 3 retries (rate-limit)")
    expect(h.senderNotices[0]).toContain("ship the fix")
    expect(h.notices.join("\n")).toContain("leaving the session idle")
    h.controller.dispose()
  })
})
