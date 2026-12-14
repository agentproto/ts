/**
 * `turnRetry.fallback` — after same-config retries are exhausted, an ordered
 * overlay chain is walked forward from `fallbackStep`. Each overlay merges
 * over the BASE (spawn) config and is applied with the least disruptive
 * transition: a model-only change is a live switch, an access (or route)
 * change is a restart, and a harness change is a continue-fresh handoff.
 * Ineligible overlays are skipped, the cursor never moves backwards, and an
 * exhausted chain leaves the session idle instead of looping.
 *
 * Hermetic: real registry + event bus with fake adapter sessions and
 * millisecond backoffs (same approach as turn-retry-rotation.test.ts).
 */

import { describe, expect, it } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import type { AgentSessionLike, AgentStreamEvent, SessionDescriptor } from "../sessions/sessions.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionFallbackEvent, type SessionTurnRetryEvent } from "../sessions/event-bus.js"
import { createModelCooldowns } from "../model-cooldowns.js"
import {
  classifyTurnError,
  createTurnRetryController,
  TURN_RETRY_PROMPT_SOURCE,
  type TurnRetryFallbackEffective,
} from "../lifecycle/turn-retry.js"
import { createRotationTargetCheck } from "../lifecycle/turn-retry-eligibility.js"
import { resolveTurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import type { ModelPolicy } from "../model-policy.js"
import { ZERO_COST_LIST_ID } from "../model-list-store.js"
import { FREE_MODEL, OTHER_FREE_MODEL, PAID_MODEL, THIRD_FREE_MODEL } from "./helpers/catalog-models.js"

const FAST = { baseDelayMs: 5, factor: 1, maxDelayMs: 5 }
const FREE_A = FREE_MODEL
const FREE_B = OTHER_FREE_MODEL
const FREE_C = THIRD_FREE_MODEL
const OPENCODE_LIMIT =
  "Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go"

const HANDOFF_BRIEF = "checkpoint brief from the handoff"

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const ok: AgentStreamEvent[] = [
  { kind: "text-delta", text: "done\n" },
  { kind: "turn-end", reason: "completed" },
]
const fail = (message: string): AgentStreamEvent[] => [
  { kind: "error", error: { message } },
  { kind: "turn-end", reason: "error" },
]

function scriptedSession(scripts: AgentStreamEvent[][], trace: string[]) {
  const prompts: string[] = []
  let turn = 0
  let model: string | undefined
  const session: AgentSessionLike = {
    sessionId: "scripted",
    async *send(message: unknown) {
      prompts.push(typeof message === "string" ? message : JSON.stringify(message))
      trace.push(`prompt@${model ?? "initial"}`)
      const script = scripts[Math.min(turn, scripts.length - 1)]!
      turn += 1
      for (const evt of script) yield evt
    },
    async cancel() {},
    async close() {},
    async setModel(modelId: string) {
      model = modelId
      trace.push(`setModel:${modelId}`)
      return { applied: true, model: modelId }
    },
  }
  return { session, prompts }
}

function harness(opts: {
  scripts: AgentStreamEvent[][]
  turnRetry: Parameters<typeof resolveTurnRetryPolicy>[0]
  model?: string
  modelPolicy?: ModelPolicy
  cooldowns?: ReturnType<typeof createModelCooldowns>
  isHarnessInstalled?: (harness: string) => Promise<boolean>
  getAuthProfile?: (id: string) => Promise<{ disabled?: boolean } | undefined>
  checkFallbackTarget?: (
    desc: SessionDescriptor,
    target: TurnRetryFallbackEffective,
  ) => Promise<string | undefined>
  beforeRestart?: () => Promise<void>
}) {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const enqueued: Array<{ id: string; source: string | undefined }> = []
  const enqueuePrompt = registry.enqueuePrompt.bind(registry)
  registry.enqueuePrompt = (id, prompt, enqueueOpts) => {
    enqueued.push({ id, source: enqueueOpts?.source })
    return enqueuePrompt(id, prompt, enqueueOpts)
  }
  const trace: string[] = []
  const notices: string[] = []
  const cooldowns = opts.cooldowns ?? createModelCooldowns()
  const restarts: Array<{ id: string; overrides: { model?: string; access?: { profileRef: string } } }> = []
  const handoffs: Array<{ id: string; opts: { harness: string; model?: string; access?: { profileRef: string } } }> = []
  let freshPrompts: string[] = []

  const controller = createTurnRetryController({
    registry: {
      get: registry.get,
      list: registry.list,
      enqueuePrompt: registry.enqueuePrompt,
      patchTurnRetry: registry.patchTurnRetry,
      setModel: registry.setModel,
      interruptSession: registry.interruptSession,
      recordNotice: (id, text) => {
        notices.push(text)
        return registry.recordNotice(id, text)
      },
    },
    sessionEvents,
    cooldowns,
    ...(opts.isHarnessInstalled ? { isHarnessInstalled: opts.isHarnessInstalled } : {}),
    ...(opts.getAuthProfile ? { getAuthProfile: opts.getAuthProfile } : {}),
    ...(opts.checkFallbackTarget ? { checkFallbackTarget: opts.checkFallbackTarget } : {}),
    restartSession: async (prev, overrides) => {
      restarts.push({ id: prev.id, overrides })
      if (opts.beforeRestart) await opts.beforeRestart()
      return prev
    },
    handoffSession: async (prev, handoffOpts) => {
      handoffs.push({ id: prev.id, opts: handoffOpts })
      const fresh = scriptedSession([ok], trace)
      freshPrompts = fresh.prompts
      const desc = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: "/tmp",
        agentSession: fresh.session,
        adapterSlug: handoffOpts.harness,
        harness: handoffOpts.harness,
        ...(handoffOpts.model ? { model: handoffOpts.model } : {}),
      })
      // The real handoff (continueAgentSessionFresh) spawns the successor
      // with its checkpoint brief as the first prompt.
      void registry.sendPrompt(desc.id, HANDOFF_BRIEF)
      return desc
    },
    log: () => {},
  })

  const events: SessionTurnRetryEvent[] = []
  const fallbackEvents: SessionFallbackEvent[] = []
  sessionEvents.on("session:turn-retry", ev => events.push(ev))
  sessionEvents.on("session:fallback", ev => fallbackEvents.push(ev))

  const { session, prompts } = scriptedSession(opts.scripts, trace)
  const spawn = () =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: session,
      adapterSlug: "fake",
      model: opts.model ?? FREE_A,
      ...(opts.modelPolicy ? { modelPolicy: opts.modelPolicy } : {}),
      turnRetry: resolveTurnRetryPolicy(opts.turnRetry),
    })

  return {
    sessionEvents,
    registry,
    cooldowns,
    events,
    fallbackEvents,
    notices,
    trace,
    prompts,
    restarts,
    handoffs,
    enqueued,
    freshPrompts,
    focusPrompts: () => freshPrompts,
    spawn,
    phases: () => events.map(e => e.phase),
    done: () => {
      controller.dispose()
      registry.shutdown()
    },
  }
}

describe("turn retry fallback", () => {
  it("model-only overlay: live switch after retries are exhausted", async () => {
    const h = harness({
      scripts: [fail("429 status code"), fail("429 status code"), ok],
      turnRetry: { on: ["rate-limit"], maxRetries: 1, fallback: [{ model: FREE_B }], ...FAST },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.prompts.length === 3 && h.registry.get(desc.id)?.busy === false, "fallback turn")

    expect(h.trace.filter(t => t.startsWith("setModel"))).toEqual([`setModel:${FREE_B}`])
    expect(h.trace.at(-1)).toBe(`prompt@${FREE_B}`)
    expect(h.registry.get(desc.id)?.model).toBe(FREE_B)
    expect(h.registry.get(desc.id)?.fallbackStep).toBe(0)
    expect(h.fallbackEvents).toHaveLength(1)
    expect(h.fallbackEvents[0]).toMatchObject({
      transition: "live",
      from: { model: FREE_A },
      to: { model: FREE_B },
      failure: { errorClass: "rate-limit" },
    })
    expect(h.phases()).not.toContain("exhausted")
    h.done()
  })

  it("access overlay: restarts with the profile override", async () => {
    const h = harness({
      scripts: [fail("429 status code"), fail("429 status code"), ok],
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ access: { profileRef: "alt" } }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.prompts.length === 3, "fallback turn")

    expect(h.restarts).toHaveLength(1)
    expect(h.restarts[0]).toMatchObject({ id: desc.id, overrides: { access: { profileRef: "alt" } } })
    expect(h.fallbackEvents[0]).toMatchObject({
      transition: "restart",
      from: {},
      to: { accessProfileRef: "alt" },
    })
    expect(h.registry.get(desc.id)?.fallbackStep).toBe(0)
    h.done()
  })

  it("harness overlay: hands the session off and prompts the successor", async () => {
    const h = harness({
      scripts: [fail("429 status code"), fail("429 status code")],
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ harness: "other", model: FREE_C }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await Promise.resolve()
    await until(() => h.fallbackEvents.length === 1, "handoff event")
    await until(() => h.focusPrompts().length === 1, "handoff prompt")
    expect(h.focusPrompts()[0]).toContain(HANDOFF_BRIEF)

    expect(h.handoffs).toHaveLength(1)
    expect(h.handoffs[0]).toMatchObject({
      id: desc.id,
      opts: { harness: "other", model: FREE_C },
    })
    const event = h.fallbackEvents[0]!
    expect(event).toMatchObject({
      transition: "handoff",
      from: { harness: "fake", model: FREE_A },
      to: { harness: "other", model: FREE_C },
    })
    expect(event.newSessionId).toBeDefined()
    // The successor runs on the handoff's own brief; turn-retry must not
    // stack its continuation prompt on top of it.
    expect(
      h.enqueued.filter(e => e.id === event.newSessionId && e.source === TURN_RETRY_PROMPT_SOURCE),
    ).toEqual([])
    expect(h.registry.get(event.newSessionId!)?.fallbackStep).toBe(0)
    expect(h.registry.get(desc.id)?.fallbackStep).toBeUndefined()
    h.done()
  })

  it("skips an overlay whose harness is not installed", async () => {
    const h = harness({
      scripts: [fail("429 status code"), fail("429 status code"), ok],
      isHarnessInstalled: async harness => harness !== "missing",
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ harness: "missing" }, { model: FREE_B }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.prompts.length === 3, "fallback turn")

    expect(h.handoffs).toHaveLength(0)
    expect(h.registry.get(desc.id)?.model).toBe(FREE_B)
    expect(h.fallbackEvents[0]).toMatchObject({ transition: "live", to: { model: FREE_B } })
    expect(h.notices.join("\n")).toContain('harness "missing" is not installed')
    h.done()
  })

  it("skips an overlay refused by the session model policy", async () => {
    const h = harness({
      scripts: [fail("429 status code"), fail("429 status code"), ok],
      modelPolicy: { allow: [ZERO_COST_LIST_ID] },
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ model: PAID_MODEL }, { model: FREE_B }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.prompts.length === 3, "fallback turn")

    expect(h.trace).not.toContain(`setModel:${PAID_MODEL}`)
    expect(h.registry.get(desc.id)?.model).toBe(FREE_B)
    expect(h.fallbackEvents[0]).toMatchObject({ transition: "live", to: { model: FREE_B } })
    expect(h.notices.join("\n")).toContain("policy:")
    h.done()
  })

  it("moves the cursor forward only across two failures", async () => {
    const h = harness({
      scripts: [
        fail("429 status code"),
        fail("429 status code"),
        fail("429 status code"),
        fail("429 status code"),
        ok,
      ],
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ model: FREE_B }, { model: FREE_C }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(
      () => h.prompts.length === 5 && h.registry.get(desc.id)?.busy === false,
      "second fallback",
    )

    expect(h.trace.filter(t => t.startsWith("setModel"))).toEqual([
      `setModel:${FREE_B}`,
      `setModel:${FREE_C}`,
    ])
    expect(h.fallbackEvents.map(e => e.to.model)).toEqual([FREE_B, FREE_C])
    expect(h.registry.get(desc.id)?.fallbackStep).toBe(1)
    h.done()
  })

  it("an exhausted chain does not loop", async () => {
    const h = harness({
      scripts: [fail("429 status code")],
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ model: FREE_B }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.phases().includes("exhausted"), "exhaustion")

    // original + retry, fallback to B, one retry on B, then exhausted.
    expect(h.prompts).toHaveLength(4)
    expect(h.fallbackEvents).toHaveLength(1)
    expect(h.registry.get(desc.id)?.fallbackStep).toBe(0)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(h.prompts).toHaveLength(4)
    h.done()
  })

  it("resets the retry budget on the session the fallback step lands on", async () => {
    const h = harness({
      scripts: [
        fail("429 status code"),
        fail("429 status code"),
        fail("429 status code"),
        ok,
      ],
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ model: FREE_B }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.prompts.length === 4 && h.registry.get(desc.id)?.busy === false, "clean turn")

    // The failure on B schedules a fresh same-config retry (attempt 1),
    // instead of immediately exhausting into the next chain step.
    const scheduled = h.events.filter(e => e.phase === "scheduled")
    expect(scheduled.map(e => e.attempt)).toEqual([1, 1])
    expect(h.fallbackEvents).toHaveLength(1)
    expect(h.registry.get(desc.id)?.fallbackStep).toBe(0)
    h.done()
  })

  it("usage-limit with a chain falls back with zero same-config retries", async () => {
    const withChain = harness({
      scripts: [fail(OPENCODE_LIMIT), ok],
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 3,
        fallback: [{ model: FREE_B }],
        ...FAST,
      },
    })
    const d1 = withChain.spawn()
    await withChain.registry.sendPrompt(d1.id, "go")
    await until(() => withChain.prompts.length === 2, "usage-limit fallback")

    expect(withChain.phases()).not.toContain("scheduled")
    expect(withChain.fallbackEvents).toHaveLength(1)
    expect(withChain.fallbackEvents[0]).toMatchObject({
      transition: "live",
      failure: { errorClass: "usage-limit" },
    })
    expect(withChain.registry.get(d1.id)?.model).toBe(FREE_B)
    withChain.done()

    const withoutChain = harness({
      scripts: [fail(OPENCODE_LIMIT), ok],
      turnRetry: { on: ["rate-limit"], maxRetries: 3, ...FAST },
    })
    const d2 = withoutChain.spawn()
    await withoutChain.registry.sendPrompt(d2.id, "go")
    await until(() => withoutChain.phases().includes("skipped"), "usage-limit skip")

    expect(withoutChain.prompts).toHaveLength(1)
    expect(withoutChain.fallbackEvents).toHaveLength(0)
    expect(withoutChain.notices.join("\n")).toContain("provider usage cap")
    withoutChain.done()
  })

  it("classifies the opencode Go usage-limit message as usage-limit", () => {
    expect(classifyTurnError(OPENCODE_LIMIT)).toBe("usage-limit")
  })

  it("ignores a second fallback trigger while the first step is in flight", async () => {
    let releaseRestart!: () => void
    const restartGate = new Promise<void>(resolve => {
      releaseRestart = resolve
    })
    let restartStarted = false
    const h = harness({
      scripts: [fail(OPENCODE_LIMIT), ok],
      beforeRestart: async () => {
        restartStarted = true
        await restartGate
      },
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ access: { profileRef: "alt" } }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    const first = h.registry.sendPrompt(desc.id, "go")
    await until(() => restartStarted, "restart start")

    h.sessionEvents.emit({
      type: "session:turn-end",
      sessionId: desc.id,
      awaitingInput: false,
      reason: "error",
      error: OPENCODE_LIMIT,
      ts: new Date().toISOString(),
    })
    await until(() => h.notices.some(n => n.includes("fallback already in progress")), "duplicate notice")
    expect(h.restarts).toHaveLength(1)

    releaseRestart()
    await first
    await until(() => h.prompts.length === 2, "fallback continuation")
    expect(h.restarts).toHaveLength(1)
    expect(h.fallbackEvents).toHaveLength(1)
    h.done()
  })

  it("checks an ambient session's fallback profile against that profile", async () => {
    const profile = {
      id: "zen",
      endpoint: "opencode",
      method: "api-key",
      models: { mode: "allow", ids: [FREE_C] },
    } as AuthProfile
    const check = createRotationTargetCheck({
      getProfile: async id => (id === "zen" ? profile : undefined),
    })
    const h = harness({
      scripts: [fail(OPENCODE_LIMIT), ok],
      checkFallbackTarget: async (desc, target) =>
        target.model === undefined ? undefined : check(desc, { model: target.model }),
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [
          { model: FREE_B, access: { profileRef: "zen" } },
          { model: FREE_C, access: { profileRef: "zen" } },
        ],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.prompts.length === 2, "profile fallback")

    expect(h.restarts).toHaveLength(1)
    expect(h.restarts[0]?.overrides).toMatchObject({
      model: FREE_C,
      access: { profileRef: "zen" },
    })
    expect(h.fallbackEvents[0]).toMatchObject({ transition: "restart", to: { model: FREE_C } })
    h.done()
  })

  it("a non-classified failure does not trigger a fallback", async () => {
    const h = harness({
      scripts: [
        fail("tool exploded"),
        fail("429 status code"),
        fail("429 status code"),
        ok,
      ],
      turnRetry: {
        on: ["rate-limit"],
        maxRetries: 1,
        fallback: [{ model: FREE_B }],
        ...FAST,
      },
    })
    const desc = h.spawn()
    await h.registry.sendPrompt(desc.id, "go")
    await until(() => h.phases().includes("skipped"), "skip")

    // The tool error is not a FailureClass: no fallback, no model switch.
    expect(h.prompts).toHaveLength(1)
    expect(h.fallbackEvents).toHaveLength(0)
    expect(h.trace.some(t => t.startsWith("setModel"))).toBe(false)
    expect(h.registry.get(desc.id)?.fallbackStep).toBeUndefined()

    // A later CLASSIFIED failure still reaches the chain, proving the test
    // exercises the fallback path rather than passing vacuously.
    await h.registry.sendPrompt(desc.id, "go again")
    await until(() => h.prompts.length === 4 && h.fallbackEvents.length === 1, "classified fallback")
    expect(h.trace).toContain(`setModel:${FREE_B}`)
    expect(h.registry.get(desc.id)?.fallbackStep).toBe(0)
    h.done()
  })
})
