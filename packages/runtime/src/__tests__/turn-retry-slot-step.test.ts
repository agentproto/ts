/**
 * The implicit slot step of the turnRetry controller: a session billed to an
 * account of a slot that hits an account cap (usage cap or empty wallet) marks
 * that account exhausted and continues, with context, on the next account of
 * the same slot and the same model. No `turnRetry.fallback` line is needed for
 * it, and it runs before the fallback list. A single-account slot, a rejected
 * key (auth) and a multi-account slot with nothing left all leave it alone.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AgentSessionLike, AgentStreamEvent, SessionDescriptor } from "../sessions/sessions.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionFallbackEvent, type SessionTurnRetryEvent, type AutomaticAccessKind } from "../sessions/event-bus.js"
import { createTurnRetryController } from "../lifecycle/turn-retry.js"
import { resolveTurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import { createAccountHealthStore } from "../accounts/health.js"
import { allowAutomaticAccess, automaticAccessApprovalTarget } from "../lifecycle/automatic-access.js"
import { sealRules } from "../approvals/rules/seal.js"
import { createHumanProof } from "../approvals/rules/human-proof.js"
import type { AccountSlots } from "../accounts/slots.js"

const T0 = Date.parse("2026-11-15T10:00:00Z")
const GO_EMPTY = "AI_APICallError: Insufficient balance. Top up at https://opencode.ai/console/org_X/billing?credits=1."
const MODEL = "opencode-go/deepseek-v4.1-flash"

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const fail = (message: string): AgentStreamEvent[] => [
  { kind: "error", error: { message } },
  { kind: "turn-end", reason: "error" },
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

describe("turnRetry implicit slot step", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agp-slot-ctl-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  function harness(opts: {
    slots: AccountSlots
    slot?: string
    profileRef?: string | null
    message?: string
    fallback?: Array<{ harness?: string; model?: string; access?: { profileRef: string } }>
    protectAutomaticAccess?: boolean
    rotate?: boolean
    kinds?: Record<string, AutomaticAccessKind>
    allow?: (profile: string | undefined, kind: AutomaticAccessKind) => boolean
    checkFallbackTarget?: () => Promise<string | undefined>
    beforeRestart?: () => void
    replacementProfile?: string
    on?: Array<"usage-limit">
  }) {
    const health = createAccountHealthStore({ dir, now: () => T0 })
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const notices: string[] = []
    const restarts: Array<{ id: string; overrides: { model?: string; access?: { profileRef: string } } }> = []
    const prompts: string[] = []
    const handoffs: Array<{ profileRef: string; accessSlot?: string }> = []
    const restartSlots: Array<string | undefined> = []
    const fallbackEvents: SessionFallbackEvent[] = []
    const pendingEvents: SessionTurnRetryEvent[] = []
    sessionEvents.on("session:turn-retry", ev => { if (ev.phase === "access-pending") pendingEvents.push(ev) })
    sessionEvents.on("session:fallback", ev => fallbackEvents.push(ev))
    const controller = createTurnRetryController({
      registry: {
        get: registry.get,
        list: registry.list,
        enqueuePrompt: async (id, message, o) => {
          prompts.push(`${id}:${typeof message === "string" ? message : ""}`)
          return registry.enqueuePrompt(id, message, o)
        },
        patchTurnRetry: registry.patchTurnRetry,
        setModel: opts.rotate ? async () => ({ applied: false, reason: "requires-restart" }) : registry.setModel,
        interruptSession: registry.interruptSession,
        recordNotice: (id, text) => {
          notices.push(text)
          return registry.recordNotice(id, text)
        },
      },
      sessionEvents,
      accountHealth: health,
      loadAccountSlots: async () => opts.slots,
      getAuthProfile: async () => ({}),
      now: () => T0,
      classifyAutomaticAccess: async ref => ({ kind: opts.kinds?.[ref] ?? "unknown", identity: ref }),
      allowAutomaticAccess: async (_desc, change) => opts.allow?.(change.to.profileRef, change.to.kind) ?? false,
      ...(opts.checkFallbackTarget ? { checkFallbackTarget: async () => opts.checkFallbackTarget!() } : {}),
      handoffSession: async (prev, target, recheckAccess, accessSlot) => {
        const profile = target.access?.profileRef
        if (recheckAccess) await recheckAccess(profile, true, "api-key", profile)
        if (profile) handoffs.push({ profileRef: profile, ...(accessSlot ? { accessSlot } : {}) })
        return registry.spawnAgent({
          workspaceSlug: "default",
          cwd: "/tmp",
          agentSession: scripted([[{ kind: "turn-end", reason: "completed" }]]),
          adapterSlug: target.harness,
          accessProfile: { profileRef: profile ?? "next", endpoint: "example", method: "api-key" },
          turnRetry: prev.turnRetry,
        })
      },
      restartSession: async (prev: SessionDescriptor, overrides, recheckAccess, accessSlot) => {
        opts.beforeRestart?.()
        const actualProfile = opts.replacementProfile ?? overrides.access?.profileRef
        if (recheckAccess) await recheckAccess(actualProfile, true,
          opts.kinds?.[actualProfile ?? ""] === "subscription" ? "subscription" : "api-key", actualProfile)
        restarts.push({ id: prev.id, overrides })
        restartSlots.push(accessSlot)
        // the real hook mints a new session on the account the slot resolves to
        return registry.spawnAgent({
          workspaceSlug: "default",
          cwd: "/tmp",
          agentSession: scripted([[{ kind: "turn-end", reason: "completed" }]]),
          adapterSlug: "opencode",
          model: overrides.model ?? prev.model,
          accessProfile: { profileRef: overrides.access?.profileRef ?? "next", endpoint: "opencode-go", method: "api-key" },
          turnRetry: prev.turnRetry,
        })
      },
      log: () => {},
    })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: scripted([fail(opts.message ?? GO_EMPTY)]),
      adapterSlug: "opencode",
      model: MODEL,
      ...(opts.profileRef === null ? {} : { accessProfile: { profileRef: opts.profileRef ?? "ws01", endpoint: "opencode-go", method: "api-key" } }),
      ...(opts.slot ? { accessSlot: opts.slot } : {}),
      turnRetry: resolveTurnRetryPolicy({
        on: opts.on ?? ["usage-limit"],
        ...(opts.fallback ? { fallback: opts.fallback } : {}),
        ...(opts.rotate ? { rotate: [{ model: "opencode-go/other-model" }] } : {}),
        ...(opts.protectAutomaticAccess ? { protectAutomaticAccess: true } : {}),
        baseDelayMs: 5,
        factor: 1,
        maxDelayMs: 5,
      }),
    })
    return {
      health,
      registry,
      desc,
      notices,
      restarts,
      restartSlots,
      handoffs,
      prompts,
      fallbackEvents,
      pendingEvents,
      done: () => {
        controller.dispose()
        registry.shutdown()
      },
    }
  }

  it("marks the empty account and continues on the next account of the slot, same model, no fallback list", async () => {
    const h = harness({ slots: { "opencode-go": ["ws01", "ws003"] }, slot: "opencode-go" })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.restarts.length === 1, "slot restart")

    expect(await h.health.get("ws01")).toMatchObject({ state: "exhausted", untilBasis: "estimated" })
    // restart is handed the SLOT: the successor records accessSlot and the
    // resolver picks the first open account of the slot
    expect(h.restarts[0]).toEqual({ id: h.desc.id, overrides: { access: { profileRef: "slot:opencode-go" } } })
    expect(h.fallbackEvents[0]).toMatchObject({
      transition: "restart",
      from: { model: MODEL, accessProfileRef: "ws01" },
      to: { model: MODEL, accessProfileRef: "ws003" },
    })
    expect(h.notices.join("\n")).toMatch(/slot "opencode-go": account "ws01" is exhausted, continuing on "ws003"/)
    await until(() => h.prompts.some(p => p.includes("Continue where you stopped")), "continuation prompt")
    h.done()
  })

  it.each([
    ["pool", "unknown"], ["pool", "personal-key"], ["pool", "credits"],
    ["fallback", "personal-key"], ["rotation", "credits"],
  ] as const)("holds a protected %s change targeting %s access", async (path, kind) => {
    const h = harness({
      slots: { pool: ["ws01", "ws003"] },
      ...(path === "pool" ? { slot: "pool" } : {}),
      ...(path === "fallback" ? { fallback: [{ access: { profileRef: "ws003" } }] } : {}),
      ...(path === "rotation" ? { rotate: true } : {}),
      kinds: { ws01: path === "rotation" ? kind : "subscription", ws003: kind },
      protectAutomaticAccess: true,
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.notices.some(n => n.includes("automatic access change pending")) || h.restarts.length > 0, "change decision")
      expect(h.restarts).toHaveLength(0)
      expect(h.prompts).toHaveLength(0)
      expect(h.pendingEvents).toHaveLength(1)
      expect(h.pendingEvents[0]?.accessChange?.to.kind).toBe(kind)
    } finally {
      h.done()
    }
  })

  it.each(["subscription", "personal-key"] as const)("pins the authorized %s profile", async kind => {
    const h = harness({
      slots: { pool: ["ws01", "ws003"] },
      slot: "pool",
      protectAutomaticAccess: true,
      kinds: { ws01: "subscription", ws003: kind },
      allow: (id, type) => id === "ws003" && type === "personal-key",
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.fallbackEvents.length === 1, "applied change")
      expect(h.restarts[0]?.overrides.access?.profileRef).toBe("ws003")
      expect(h.fallbackEvents[0]?.to.accessProfileRef).toBe("ws003")
    } finally {
      h.done()
    }
  })

  it("holds the change when the approval is withdrawn before start", async () => {
    let approved = true
    const h = harness({
      slots: { pool: ["ws01", "ws003"] },
      slot: "pool",
      protectAutomaticAccess: true,
      kinds: { ws01: "subscription", ws003: "credits" },
      allow: (id, kind) => approved && id === "ws003" && kind === "credits",
      beforeRestart: () => { approved = false },
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.pendingEvents.length === 1, "revoked access decision")
      expect(h.restarts).toHaveLength(0)
      expect(h.prompts).toHaveLength(0)
    } finally {
      h.done()
    }
  })

  it("passes the exact approved account to a cross-harness handoff", async () => {
    const h = harness({
      slots: { other: "ws003" },
      fallback: [{ harness: "other-harness", access: { profileRef: "slot:other" } }],
      protectAutomaticAccess: true,
      kinds: { ws01: "subscription", ws003: "credits" },
      allow: (id, kind) => id === "ws003" && kind === "credits",
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.fallbackEvents.length === 1, "approved handoff")
      expect(h.restarts).toHaveLength(0)
      expect(h.handoffs).toEqual([{ profileRef: "ws003", accessSlot: "other" }])
      expect(h.fallbackEvents[0]?.to.accessProfileRef).toBe("ws003")
    } finally {
      h.done()
    }
  })

  it("passes the exact fallback profile and its slot to a restart", async () => {
    const h = harness({
      slots: { other: "ws003" }, fallback: [{ access: { profileRef: "slot:other" } }],
      protectAutomaticAccess: true, kinds: { ws01: "subscription", ws003: "subscription" },
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.restarts.length === 1, "fallback restart")
      expect(h.restarts[0]?.overrides.access?.profileRef).toBe("ws003")
      expect(h.restartSlots).toEqual(["other"])
    } finally { h.done() }
  })

  it("allows a profileless rotation restart that keeps its access", async () => {
    const h = harness({ slots: {}, profileRef: null, rotate: true, protectAutomaticAccess: true })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.restarts.length + h.pendingEvents.length > 0, "rotation decision")
      expect(h.pendingEvents).toHaveLength(0)
      expect(h.restarts[0]?.overrides).toEqual({ model: "opencode-go/other-model" })
    } finally { h.done() }
  })

  it("still holds an unapproved paid target for an ambient session", async () => {
    const h = harness({
      slots: {}, profileRef: null,
      fallback: [{ access: { profileRef: "paid" } }],
      protectAutomaticAccess: true, kinds: { paid: "credits" },
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.pendingEvents.length === 1 || h.restarts.length > 0, "ambient paid decision")
      expect(h.restarts).toHaveLength(0)
      expect(h.pendingEvents).toHaveLength(1)
      expect(h.pendingEvents[0]?.accessChange?.to).toMatchObject({ profileRef: "paid", kind: "credits" })
    } finally { h.done() }
  })

  it("holds an ambient protected fallback whose slot cannot resolve", async () => {
    const h = harness({
      slots: {}, profileRef: null,
      fallback: [{ access: { profileRef: "slot:missing" } }],
      protectAutomaticAccess: true,
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.pendingEvents.length === 1 || h.restarts.length > 0, "unresolved slot decision")
      expect(h.restarts).toHaveLength(0)
      expect(h.pendingEvents).toHaveLength(1)
      expect(h.notices.join("\n")).toContain("automatic access change pending")
    } finally { h.done() }
  })

  it("holds an ambient protected fallback whose eligibility check throws", async () => {
    const h = harness({
      slots: {}, profileRef: null,
      fallback: [{ model: "opencode-go/other-model" }],
      protectAutomaticAccess: true,
      checkFallbackTarget: async () => { throw new Error("eligibility unavailable") },
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.pendingEvents.length === 1 || h.restarts.length > 0, "throwing check decision")
      expect(h.restarts).toHaveLength(0)
      expect(h.pendingEvents).toHaveLength(1)
      expect(h.notices.join("\n")).toContain("automatic access change pending")
    } finally { h.done() }
  })

  it("holds the change when the launch resolves a different profile", async () => {
    const h = harness({
      slots: { pool: ["ws01", "ws003"] },
      slot: "pool",
      protectAutomaticAccess: true,
      kinds: { ws01: "subscription", ws003: "subscription", replacement: "credits" },
      replacementProfile: "replacement",
    })
    try {
      await h.registry.sendPrompt(h.desc.id, "go")
      await until(() => h.pendingEvents.length === 1, "changed launch profile")
      expect(h.restarts).toHaveLength(0)
      expect(h.prompts).toHaveLength(0)
    } finally {
      h.done()
    }
  })

  it("accepts only the owner's exact sealed access rule and reads revocation live", async () => {
    const configPath = join(dir, "config.json")
    const approvalTarget = automaticAccessApprovalTarget("credits", "wallet")
    const change = {
      id: "change", from: { kind: "subscription" as const },
      to: { profileRef: "next", kind: "credits" as const }, approvalTarget,
    }
    const proof = () => createHumanProof({ channel: "ui_card", actor: "owner", decidedAt: new Date().toISOString() })
    const approve = () => allowAutomaticAccess(change, configPath, dir, "operator:worker")
    const setRule = async (target: string) => {
      const rules = { defaults: { rules: { [target]: "allow" } } }
      await writeFile(configPath, JSON.stringify({ approvals: { rules } }))
      return rules
    }
    await setRule(approvalTarget)
    expect(await approve()).toBe(false)
    await sealRules(dir, await setRule("action:automatic-access/*"), proof())
    expect(await approve()).toBe(false)
    await sealRules(dir, await setRule(approvalTarget), proof())
    expect(await approve()).toBe(true)
    for (const other of [automaticAccessApprovalTarget("credits", "other"), automaticAccessApprovalTarget("personal-key", "wallet")]) {
      expect(await allowAutomaticAccess({ ...change, approvalTarget: other }, configPath, dir, "operator:worker")).toBe(false)
    }
    await sealRules(dir, await setRule("action:automatic-access/*"), proof())
    expect(await approve()).toBe(false)
  })

  it("works for a session that never opted into usage-limit (the account cap is not retryable, the slot step still runs)", async () => {
    const h = harness({ slots: { "opencode-go": ["ws01", "ws003"] }, slot: "opencode-go", on: [] as never })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.restarts.length === 1, "slot restart")
    h.done()
  })

  it("every account of the slot spent: no slot move, the fallback list takes over", async () => {
    const h = harness({
      slots: { "opencode-go": ["ws01", "ws003"] },
      slot: "opencode-go",
      fallback: [{ access: { profileRef: "zen-account" } }],
    })
    await h.health.mark("ws003", { reason: "402", until: T0 + 5 * 3_600_000, untilBasis: "observed" })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.restarts.length === 1, "fallback restart")
    // the one restart is the fallback step (an access overlay), not a slot move
    expect(h.restarts[0]?.overrides).toEqual({ access: { profileRef: "zen-account" } })
    expect(h.notices.join("\n")).toMatch(/slot "opencode-go" has no other account/)
    h.done()
  })

  it("a single-account slot is not a multi-account slot: nothing moves without a fallback list", async () => {
    const h = harness({ slots: { "opencode-go": "ws01" }, slot: "opencode-go" })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.notices.some(n => n.includes("not retrying")), "give-up notice")
    expect(h.restarts).toHaveLength(0)
    h.done()
  })

  it("a rejected key (auth) never moves the session to another account", async () => {
    const h = harness({
      slots: { "opencode-go": ["ws01", "ws003"] },
      slot: "opencode-go",
      message: "401 Unauthorized: invalid x-api-key",
    })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.notices.some(n => n.includes("not retrying")), "skip notice")
    expect(h.restarts).toHaveLength(0)
    expect(await h.health.list()).toEqual([])
    h.done()
  })

  it("a session that is not on a slot is left alone", async () => {
    const h = harness({ slots: { "opencode-go": ["ws01", "ws003"] } })
    await h.registry.sendPrompt(h.desc.id, "go")
    await until(() => h.notices.some(n => n.includes("not retrying")), "skip notice")
    expect(h.restarts).toHaveLength(0)
    h.done()
  })
})
