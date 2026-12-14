/**
 * The turnRetry controller writes the account circuit breaker: a turn that ends
 * in a usage cap closes the profile the session was billed to (until the
 * provider's own reset, else a strike backoff), a clean turn reopens it, and a
 * per-IP free-tier cap or a plain rate limit never touches the account.
 *
 * Hermetic: real registry + event bus, scripted adapter sessions, a temp-dir
 * health store.
 */

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createTurnRetryController, decideTurnRetry, isCreditExhaustedMessage } from "../lifecycle/turn-retry.js"
import { resolveTurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import { createAccountHealthStore } from "../accounts/health.js"

const T0 = Date.parse("2026-11-15T10:00:00Z")
const H = 3_600_000

const GO_WEEKLY =
  "AI_APICallError: OpenCode Go usage limit reached (weekly, resets in 1d 9h). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/org_X/go."
const GO_NO_TIME = "Go usage limit exceeded"
/** Real opencode Go refusal of 2026-11-14 (providerID=opencode-go; org id elided). */
const GO_EMPTY = "AI_APICallError: Insufficient balance. Top up at https://opencode.ai/console/org_X/billing?credits=1."
const ZEN_EMPTY = '402: {"type":"server_error","message":"Upstream request failed: Insufficient account funds"}'
const FREE_CAP =
  "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go"

async function until(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const fail = (message: string): AgentStreamEvent[] => [
  { kind: "error", error: { message } },
  { kind: "turn-end", reason: "error" },
]
const ok: AgentStreamEvent[] = [
  { kind: "text-delta", text: "done\n" },
  { kind: "turn-end", reason: "completed" },
]

function scripted(scripts: AgentStreamEvent[][]): AgentSessionLike {
  let turn = 0
  return {
    sessionId: "scripted",
    async *send() {
      const script = scripts[Math.min(turn, scripts.length - 1)]!
      turn += 1
      for (const evt of script) yield evt
    },
    async cancel() {},
    async close() {},
  }
}

describe("turnRetry controller writes account health", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agp-health-ctl-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  function harness(opts: { scripts: AgentStreamEvent[][]; withPolicy?: boolean; profileRef?: string }) {
    const store = createAccountHealthStore({ dir, now: () => T0 })
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const notices: string[] = []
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
      accountHealth: store,
      now: () => T0,
      log: () => {},
    })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: scripted(opts.scripts),
      adapterSlug: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      accessProfile: { profileRef: opts.profileRef ?? "example-ws01", endpoint: "opencode-go", method: "api-key" },
      ...(opts.withPolicy === false
        ? {}
        : { turnRetry: resolveTurnRetryPolicy({ on: ["rate-limit"], baseDelayMs: 5, factor: 1, maxDelayMs: 5 }) }),
    })
    return {
      store,
      registry,
      desc,
      notices,
      done: () => {
        controller.dispose()
        registry.shutdown()
      },
    }
  }

  it("closes the billed account until the provider's own reset time", async () => {
    const h = harness({ scripts: [fail(GO_WEEKLY)] })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(async () => (await h.store.get("example-ws01")) !== undefined, "health mark")
    const view = await h.store.get("example-ws01")
    expect(view).toMatchObject({
      state: "exhausted",
      untilBasis: "observed",
      until: new Date(T0 + 33 * H).toISOString(),
      strikes: 1,
    })
    expect(h.notices.join("\n")).toMatch(/account "example-ws01" marked exhausted/)
    h.done()
  })

  it("falls back to the strike backoff when the message names no time", async () => {
    const h = harness({ scripts: [fail(GO_NO_TIME)] })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(async () => (await h.store.get("example-ws01")) !== undefined, "health mark")
    expect(await h.store.get("example-ws01")).toMatchObject({ untilBasis: "estimated", strikes: 1 })
    h.done()
  })

  it("marks the account even for a session with no turnRetry policy", async () => {
    const h = harness({ scripts: [fail(GO_WEEKLY)], withPolicy: false })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(async () => (await h.store.get("example-ws01")) !== undefined, "health mark")
    h.done()
  })

  it("never closes an account for the per-IP free-tier cap or a rate limit", async () => {
    for (const message of [FREE_CAP, "429 Too Many Requests: rate limit exceeded"]) {
      const h = harness({ scripts: [fail(message)] })
      await h.registry.sendPrompt(h.desc.id, "go")
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(await h.store.list()).toEqual([])
      h.done()
    }
  })

  it("a clean turn reopens the account", async () => {
    const h = harness({ scripts: [ok] })
    await h.store.mark("example-ws01", { reason: "earlier cap" })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(async () => (await h.store.get("example-ws01")) === undefined, "health cleared")
    h.done()
  })
})

describe("an empty wallet is an exhausted account (brique 2)", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agp-health-credit-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it.each([GO_EMPTY, ZEN_EMPTY, "402 Payment Required"])("%s closes the account on a backoff", async message => {
    const store = createAccountHealthStore({ dir, now: () => T0 })
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const controller = createTurnRetryController({
      registry: {
        get: registry.get,
        list: registry.list,
        enqueuePrompt: registry.enqueuePrompt,
        patchTurnRetry: registry.patchTurnRetry,
        setModel: registry.setModel,
        interruptSession: registry.interruptSession,
        recordNotice: registry.recordNotice,
      },
      sessionEvents,
      accountHealth: store,
      now: () => T0,
      log: () => {},
    })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: scripted([fail(message)]),
      adapterSlug: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      accessProfile: { profileRef: "example-ws003", endpoint: "opencode-go", method: "api-key" },
      turnRetry: resolveTurnRetryPolicy({ on: ["usage-limit"] }),
    })
    await registry.sendPrompt(desc.id, "go")
    await until(async () => (await store.get("example-ws003")) !== undefined, "health mark")
    expect(await store.get("example-ws003")).toMatchObject({ state: "exhausted", untilBasis: "estimated", strikes: 1 })
    controller.dispose()
    registry.shutdown()
  })

  it("a rejected key (401) does not close the account: it is broken, not spent", async () => {
    const store = createAccountHealthStore({ dir, now: () => T0 })
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const controller = createTurnRetryController({
      registry: {
        get: registry.get,
        list: registry.list,
        enqueuePrompt: registry.enqueuePrompt,
        patchTurnRetry: registry.patchTurnRetry,
        setModel: registry.setModel,
        interruptSession: registry.interruptSession,
        recordNotice: registry.recordNotice,
      },
      sessionEvents,
      accountHealth: store,
      now: () => T0,
      log: () => {},
    })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: scripted([fail("401 Unauthorized: invalid x-api-key")]),
      adapterSlug: "opencode",
      accessProfile: { profileRef: "example-ws003", endpoint: "opencode-go", method: "api-key" },
      turnRetry: resolveTurnRetryPolicy({ on: ["usage-limit"] }),
    })
    await registry.sendPrompt(desc.id, "go")
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(await store.list()).toEqual([])
    controller.dispose()
    registry.shutdown()
  })

  it("an opted-in session diverts an empty wallet to rotate / fallback instead of skipping it as auth", () => {
    const row = {
      id: "s1",
      kind: "agent-cli",
      status: "running",
      turnRetry: resolveTurnRetryPolicy({ on: ["usage-limit"] }),
    } as Parameters<typeof decideTurnRetry>[0]
    expect(decideTurnRetry(row, { kind: "turn-end", reason: "error", error: GO_EMPTY })).toMatchObject({
      action: "divert",
      errorClass: "usage-limit",
    })
  })

  it("isCreditExhaustedMessage tells a wallet from a plan window or a bad key", () => {
    expect(isCreditExhaustedMessage(GO_EMPTY)).toBe(true)
    expect(isCreditExhaustedMessage(ZEN_EMPTY)).toBe(true)
    expect(isCreditExhaustedMessage(GO_WEEKLY)).toBe(false)
    expect(isCreditExhaustedMessage("401 Unauthorized")).toBe(false)
    expect(isCreditExhaustedMessage("Insufficient permissions to list funds")).toBe(false)
  })
})
