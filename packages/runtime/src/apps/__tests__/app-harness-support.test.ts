/**
 * A harness that cannot run an app's sessions is refused on every path that
 * starts or starts again an app session, before the adapter, a session dir or a
 * checkpoint exists. The same harness keeps working for a session the user
 * starts, isolated or not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { cloudSessionMetaFilePath, encodeCloudSessionMeta } from "@agentproto/cloud-agent"
import { withNativeLines } from "../../approvals/native-lines/wrap.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import {
  continueAgentSessionFresh,
  resetContinueFreshMemoForTests,
  validateHandoffSpawnEligibility,
} from "../../lifecycle/continue-fresh.js"
import { restartAgentSession } from "../../lifecycle/restart-core.js"
import { createTurnRetryController } from "../../lifecycle/turn-retry.js"
import { resolveTurnRetryPolicy } from "../../lifecycle/turn-retry-policy.js"
import { recordedAppHarnessMessage } from "../../harness-slug-hint.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { SessionsRegistryAgentHost } from "../../sessions/registry-agent-host.js"
import {
  createSessionsRegistry,
  type AgentSessionLike,
  type AgentSessionResumer,
  type AgentStreamEvent,
  type SessionDescriptor,
  type SessionsRegistry,
} from "../../sessions/sessions.js"
import { spawnAgentSession } from "../../spawn/session-spawn.js"
import { boundaryMeta, buildAppBoundary, type AppBoundary } from "../boundary.js"
import { recordedAppHostProblem } from "../session-refusals/host-release.js"
import { installAppSessionSource } from "../session-refusals/lookup.js"

const REFUSED = /app sessions do not run on harness "hermes".*Choose another agent/

let base: string
let appDir: string
let boundary: AppBoundary
let registry: SessionsRegistry
let started: string[]
let resolver: AgentAdapterResolver

const session = (events: AgentStreamEvent[] = [{ kind: "turn-end", reason: "completed" }]): AgentSessionLike => ({
  sessionId: "acp_test",
  async *send() {
    yield* events
  },
  async cancel() {},
  async close() {},
})

/** Session dirs the daemon keeps under its home; a refusal adds none. */
const sessionDirs = (): string[] => {
  const root = join(homedir(), ".agentproto", "adapter-config")
  return existsSync(root) ? readdirSync(root) : []
}

beforeEach(() => {
  resetContinueFreshMemoForTests()
  base = realpathSync(mkdtempSync(join(tmpdir(), "app-harness-")))
  appDir = join(base, "app")
  mkdirSync(appDir)
  boundary = buildAppBoundary({ app: { appId: "@acme/audit", dir: appDir, dataDir: join(appDir, "data") } })
  registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
  started = []
  resolver = async slug => ({
    commandPreview: slug,
    startSession: async () => {
      started.push(slug)
      return session()
    },
  })
})
afterEach(() => {
  registry.shutdown()
  rmSync(base, { recursive: true, force: true })
})

/** A recorded session of the app, or the user's own without `meta`. */
const recorded = (adapterSlug: string, meta?: Record<string, string>, over: Record<string, unknown> = {}): SessionDescriptor =>
  registry.spawnAgent({
    workspaceSlug: "default", cwd: appDir, agentSession: session(), adapterSlug, ...(meta ? { meta } : {}), ...over,
  })

describe("spawn", () => {
  it("refuses a session given an app boundary or an app id, and creates nothing", async () => {
    const before = sessionDirs()
    for (const app of [{ appBoundary: boundary }, { appId: "@acme/audit" }]) {
      const result = await spawnAgentSession({ registry, resolveAgentAdapter: resolver }, { adapter: "hermes", cwd: appDir, ...app })
      expect(result).toMatchObject({ ok: false, code: "app_harness_unsupported", message: expect.stringMatching(REFUSED) })
    }
    expect(started).toEqual([])
    expect(registry.list()).toEqual([])
    expect(sessionDirs()).toEqual(before)
  })

  it("refuses it when only the harness name says so", async () => {
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver },
      { adapter: "claude-code", harness: "hermes", cwd: appDir, appBoundary: boundary },
    )
    expect(result).toMatchObject({ ok: false, code: "app_harness_unsupported", message: expect.stringMatching(REFUSED) })
    expect(started).toEqual([])
  })

  it("refuses a child of an app's session", async () => {
    const parent = recorded("claude-code", boundaryMeta(boundary))
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver },
      { adapter: "hermes", cwd: appDir, autoParentSessionId: parent.id },
    )
    expect(result).toMatchObject({ ok: false, code: "app_harness_unsupported" })
    expect(started).toEqual([])
  })

  it("leaves the user's own sessions alone, isolated or not", async () => {
    for (const isolation of [{}, { commandSandbox: "strict" as const }]) {
      const result = await spawnAgentSession({ registry, resolveAgentAdapter: resolver }, { adapter: "hermes", cwd: appDir, ...isolation })
      expect(result).toMatchObject({ ok: true })
    }
    expect(started).toEqual(["hermes", "hermes"])
  })
})

describe("workflow step", () => {
  const host = (own?: AppBoundary) =>
    new SessionsRegistryAgentHost(registry, createSessionEventBus(), resolver, { cwd: appDir, ...(own ? { boundary: own } : {}) })

  it("refuses a step of an app's workflow, and creates nothing", async () => {
    const before = sessionDirs()
    await expect(host(boundary).spawn("hermes", { stepId: "draft" })).rejects.toThrow(REFUSED)
    expect(started).toEqual([])
    expect(registry.list()).toEqual([])
    expect(sessionDirs()).toEqual(before)
  })

  it("leaves a workflow no app owns alone", async () => {
    await host().spawn("hermes", { stepId: "draft" })
    expect(started).toEqual(["hermes"])
  })
})

describe("restart", () => {
  it("refuses an app's session, whatever was recorded of its boundary", async () => {
    const before = sessionDirs()
    for (const meta of [boundaryMeta(boundary), { appBoundary: "{not json" }, { appAgent: "@acme/audit" }]) {
      await expect(restartAgentSession(registry, resolver, recorded("hermes", meta), { forceAgentResume: true })).rejects.toMatchObject({
        code: "unsupported_strategy", status: 400, reason: expect.stringMatching(REFUSED),
      })
    }
    expect(started).toEqual([])
    expect(sessionDirs()).toEqual(before)
  })

  it("leaves the recorded session as it was", async () => {
    const adapterConfigDir = join(base, "config")
    mkdirSync(adapterConfigDir)
    writeFileSync(join(adapterConfigDir, ".agentproto-hermes-home.json"), "")
    writeFileSync(cloudSessionMetaFilePath(adapterConfigDir), JSON.stringify({ vendor: "cursor", sessionId: "remote-1" }))
    // Without the refusal, a restart learns the remote id and records it.
    const old = recorded("hermes", { ...boundaryMeta(boundary), cloud: encodeCloudSessionMeta({ vendor: "cursor" }) }, {
      adapterConfigDir,
    })
    const before = structuredClone(registry.get(old.id))
    await expect(restartAgentSession(registry, resolver, old, { forceAgentResume: true })).rejects.toThrow(REFUSED)
    expect(registry.get(old.id)).toEqual(before)
  })

  it("leaves the user's own session alone", async () => {
    await restartAgentSession(registry, resolver, recorded("hermes"), { forceAgentResume: true })
    expect(started).toEqual(["hermes"])
  })
})

describe("in-place resume", () => {
  function reload(meta?: Record<string, string>, harness = "hermes") {
    const persistPath = join(base, "sessions.json")
    writeFileSync(persistPath, JSON.stringify({
      savedAt: "2026-07-23T00:00:00Z",
      sessions: [{
        id: "sess_old", kind: "agent-cli", workspaceSlug: "default", command: `${harness} (agent)`, pid: null, status: "running",
        startedAt: "2026-07-23T00:00:00Z", busy: false, adapterSlug: harness, adapterSessionId: "acp-old", cwd: appDir,
        ...(meta ? { meta } : {}),
      }],
    }))
    const resumeAgent = vi.fn(async () => session()) as unknown as AgentSessionResumer
    return { resumeAgent, reg: createSessionsRegistry({ persistPath, resumeAgent }) }
  }

  it("a prompt to an app's old session is refused, and a daemon start skips it", async () => {
    const { reg, resumeAgent } = reload(boundaryMeta(boundary))
    try {
      expect(await reg.resumeOnBoot("sess_old")).toEqual({ status: "skipped", reason: "not-resumable" })
      await expect(reg.sendPrompt("sess_old", "go on")).rejects.toThrow(REFUSED)
      expect(resumeAgent).not.toHaveBeenCalled()
      expect(reg.get("sess_old")?.resumeAttempts ?? 0).toBe(0)
    } finally {
      reg.shutdown()
    }
  })

  it("the same for an app that needs a newer agentproto", async () => {
    const { reg, resumeAgent } = reload(boundaryMeta({ ...boundary, appId: "@acme/newer" }), "claude-code")
    installAppSessionSource({
      sessions: reg, declaringApp: () => undefined, appOfRun: () => undefined, appOfAppRun: () => undefined, maintenanceAppDir: () => undefined,
      isInstalled: id => id === "@acme/newer", hostProblem: () => "needs agentproto 9.0.0 or later",
    })
    try {
      expect(await reg.resumeOnBoot("sess_old")).toEqual({ status: "skipped", reason: "not-resumable" })
      await expect(reg.sendPrompt("sess_old", "go on")).rejects.toThrow("needs agentproto 9.0.0 or later")
      expect(resumeAgent).not.toHaveBeenCalled()
      expect(reg.get("sess_old")?.resumeAttempts ?? 0).toBe(0)
    } finally {
      reg.shutdown()
    }
  })

  it.each(["first", "last"])("asks the gateway that holds the session, installed %s, and no other one that has the app", async order => {
    const { reg, resumeAgent } = reload(boundaryMeta({ ...boundary, appId: "@acme/shared" }), "claude-code")
    const other = createSessionsRegistry({ persistPath: join(base, "other.json") })
    const install = (sessions: typeof reg, problem: string | undefined) => installAppSessionSource({
      sessions, declaringApp: () => undefined, appOfRun: () => undefined, appOfAppRun: () => undefined, maintenanceAppDir: () => undefined,
      isInstalled: id => id === "@acme/shared", hostProblem: () => problem,
    })
    const both = [() => install(reg, "needs agentproto 9.0.0 or later"), () => install(other, undefined)]
    for (const run of order === "first" ? both : both.reverse()) run()
    try {
      const row = reg.get("sess_old")!
      const start = (registry: typeof reg) => spawnAgentSession({ registry, resolveAgentAdapter: resolver }, { adapter: "claude-code", cwd: appDir, appId: "@acme/shared" })
      await expect(reg.sendPrompt("sess_old", "go on")).rejects.toThrow("needs agentproto 9.0.0 or later")
      expect(resumeAgent).not.toHaveBeenCalled()
      expect(recordedAppHostProblem(other, row.meta)).toBeUndefined()
      expect(await validateHandoffSpawnEligibility({ registry: reg, resolveAgentAdapter: resolver }, row, { harness: "claude-code" })).toMatchObject({ code: "app_host_too_old" })
      expect(await validateHandoffSpawnEligibility({ registry: other, resolveAgentAdapter: resolver }, row, { harness: "claude-code" })).toBeUndefined()
      expect(await start(reg)).toMatchObject({ ok: false, code: "app_host_too_old" })
      expect(await start(other)).not.toMatchObject({ code: "app_host_too_old" })
    } finally {
      reg.shutdown()
      other.shutdown()
    }
  })

  it("the user's own session still resumes", async () => {
    const { reg, resumeAgent } = reload()
    try {
      expect(await reg.resumeOnBoot("sess_old")).toMatchObject({ status: "resumed" })
      expect(resumeAgent).toHaveBeenCalledOnce()
    } finally {
      reg.shutdown()
    }
  })
})

describe("continuation, handoff and harness change", () => {
  const contextContinuity = { mode: "auto", warnAtPct: 55, compactAtPct: 65, continueFreshAtPct: 75, hardStopAtPct: 90 }
  const deps = () => ({ registry, resolveAgentAdapter: resolver })

  it("refuses to continue on the harness or to hand off to it, before any checkpoint", async () => {
    const checkpoints = join(base, "checkpoints")
    const old = recorded("hermes", boundaryMeta(boundary), { contextContinuity })
    const other = recorded("claude-code", boundaryMeta(boundary), { contextContinuity })
    await expect(continueAgentSessionFresh(deps(), old, { baseDir: checkpoints })).rejects.toMatchObject({
      code: "app_harness_unsupported", message: expect.stringMatching(REFUSED),
    })
    await expect(continueAgentSessionFresh(deps(), other, { harness: "hermes", baseDir: checkpoints })).rejects.toMatchObject({
      code: "app_harness_unsupported",
    })
    expect(started).toEqual([])
    expect(existsSync(checkpoints)).toBe(false)
    expect(registry.get(other.id)?.continuedTo).toBeUndefined()
  })

  it("an app's old session can still be handed off to another harness", async () => {
    const old = recorded("hermes", boundaryMeta(boundary), { contextContinuity })
    await continueAgentSessionFresh(deps(), old, { harness: "claude-code", baseDir: join(base, "checkpoints") })
    expect(started).toEqual(["claude-code"])
  })

  it("the handoff dry run gives the same refusal", async () => {
    const other = recorded("claude-code", boundaryMeta(boundary))
    expect(await validateHandoffSpawnEligibility(deps(), other, { harness: "hermes" })).toMatchObject({ code: "app_harness_unsupported" })
    expect(await validateHandoffSpawnEligibility(deps(), recorded("claude-code"), { harness: "hermes" })).toBeUndefined()
  })

  it("a turn-retry fallback to the harness is skipped for the next one", async () => {
    const sessionEvents = createSessionEventBus()
    const own = createSessionsRegistry({ sessionEvents, persist: false })
    const notices: string[] = []
    const failing = session([{ kind: "error", error: { message: "rate limit reached (429)" } }, { kind: "turn-end", reason: "error" }])
    const controller = createTurnRetryController({
      registry: Object.assign(Object.create(own) as SessionsRegistry, {
        recordNotice: (_id: string, text: string) => void notices.push(text),
      }),
      sessionEvents,
      handoffSession: async (prev, to) =>
        (await continueAgentSessionFresh({ registry: own, resolveAgentAdapter: resolver }, prev, { ...to, baseDir: join(base, "checkpoints") })).descriptor,
    } as Parameters<typeof createTurnRetryController>[0])
    try {
      const desc = own.spawnAgent({
        workspaceSlug: "default", cwd: appDir, agentSession: failing, adapterSlug: "claude-code", harness: "claude-code",
        meta: boundaryMeta(boundary), contextContinuity: contextContinuity as never,
        turnRetry: resolveTurnRetryPolicy({
          on: ["rate-limit"], maxRetries: 1, fallback: [{ harness: "hermes" }, { harness: "codex" }],
          baseDelayMs: 5, factor: 1, maxDelayMs: 5,
        }),
      })
      await own.sendPrompt(desc.id, "go")
      await vi.waitFor(() => expect(started).toEqual(["codex"]), 10_000)
      await vi.waitFor(() => expect(notices.join("\n")).toMatch(REFUSED), 10_000)
    } finally {
      controller.dispose?.()
      own.shutdown()
    }
  })
})

describe("the wrapper every start goes through", () => {
  it("refuses app zones on the harness even when the caller checked nothing", async () => {
    const adapter = (await withNativeLines(resolver)("hermes"))!
    await expect(adapter.startSession({ cwd: appDir, fsZones: { readOnly: [appDir], writable: [] } })).rejects.toThrow(REFUSED)
    expect(started).toEqual([])
    await adapter.startSession({ cwd: appDir, commandSandbox: "strict" })
    expect(started).toEqual(["hermes"])
  })
})

describe("recordedAppHarnessMessage", () => {
  it("only speaks for an app's session on a harness that cannot run it", () => {
    expect(recordedAppHarnessMessage("hermes", { appAgent: "@acme/audit" })).toMatch(REFUSED)
    expect(recordedAppHarnessMessage("codex", { appAgent: "@acme/audit" })).toBeUndefined()
    expect(recordedAppHarnessMessage("hermes", { workflowRunId: "w" })).toBeUndefined()
    expect(recordedAppHarnessMessage("hermes", undefined)).toBeUndefined()
  })
})
