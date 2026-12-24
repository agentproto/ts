import { describe, it, expect, vi, beforeEach } from "vitest"
import {
  CONTINUED_SOURCES_MAX,
  ContinueFreshSpawnError,
  MAX_RAPID_CONTINUATIONS,
  RAPID_CONTINUATION_WINDOW_MS,
  continueAgentSessionFresh,
  resetContinueFreshMemoForTests,
} from "../lifecycle/continue-fresh.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import type { SpawnAgentSessionDeps } from "../spawn/session-spawn.js"

vi.mock("../spawn/session-spawn.js", async importOriginal => {
  const mod = await importOriginal<typeof import("../spawn/session-spawn.js")>()
  return {
    ...mod,
    spawnAgentSession: vi.fn(),
  }
})

import { spawnAgentSession } from "../spawn/session-spawn.js"

// Unique id per call: continue-fresh is memoised per source id, so tests must
// not share a source.
let prevSeq = 0
const makePrev = (): SessionDescriptor =>
  ({
    id: `sess_prev_${++prevSeq}`,
    kind: "agent-cli",
    workspaceSlug: "ws",
    command: "claude",
    pid: 123,
    status: "running",
    startedAt: new Date().toISOString(),
    adapterSlug: "claude-code",
    harness: "claude-code",
    model: "claude-sonnet-5",
    effort: "high",
    posture: "default",
    contextProfile: "full",
    cwd: "/tmp/repo",
    route: { gateway: "anthropic" },
    accessProfile: { profileRef: "anthropic-main", label: "Main", endpoint: "anthropic", method: "oauth-bearer" },
    contextContinuity: {
      mode: "auto",
      warnAtPct: 55,
      compactAtPct: 65,
      continueFreshAtPct: 75,
      hardStopAtPct: 90,
      goal: true,
      plan: true,
      decisions: true,
      changedFiles: true,
      gitStatus: true,
      tests: true,
      errors: true,
      risks: true,
      nextStep: true,
      config: true,
      label: "auto",
    },
  }) as SessionDescriptor

const fakeRegistry = {
  get: vi.fn(),
  markRetired: vi.fn(),
  setPromptPolicy: vi.fn(),
  setOperator: vi.fn(),
  setToolDenyGrants: vi.fn(),
  setExposedToolOptIn: vi.fn(),
  setPinned: vi.fn(),
} as unknown as SpawnAgentSessionDeps["registry"]

const wireMarkRetired = (): void => {
  fakeRegistry.markRetired = vi.fn((id: string, opts?: { continuedTo?: string }) => {
    const d = fakeRegistry.get(id)
    if (d && opts?.continuedTo) d.continuedTo = opts.continuedTo
    return d
  })
}

const fakeResolveAdapter = vi.fn()

describe("continueAgentSessionFresh", () => {
  beforeEach(() => {
    resetContinueFreshMemoForTests()
    vi.mocked(spawnAgentSession).mockReset()
    vi.mocked(fakeResolveAdapter).mockReset()
    fakeRegistry.get = vi.fn()
    fakeRegistry.setPromptPolicy = vi.fn()
    fakeRegistry.setOperator = vi.fn()
    fakeRegistry.setToolDenyGrants = vi.fn()
    fakeRegistry.setExposedToolOptIn = vi.fn()
    fakeRegistry.setPinned = vi.fn(() => ({ id: "sess_new" }) as SessionDescriptor)
    wireMarkRetired()
  })

  it("spawns a new session without resumeSessionId", async () => {
    const prev = makePrev()
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    expect(spawnAgentSession).toHaveBeenCalledOnce()
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.adapter).toBe("claude-code")
    expect(input.harness).toBe("claude-code")
    expect(input.model).toBe("claude-sonnet-5")
    expect(input.effort).toBe("high")
    expect(input.route).toEqual({ gateway: "anthropic" })
    expect(input.access).toEqual({ profileRef: "anthropic-main" })
    expect(input.posture).toBe("default")
    expect(input.cwd).toBe("/tmp/repo")
    expect(input.resumeSessionId).toBeUndefined()
    expect(input.prompt).toContain("[continued session")
  })

  it("carries the agent-level clerk hook config onto the fresh session", async () => {
    const prev = { ...makePrev(), clerkHook: { enabled: true, debounceMs: 60_000 } } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.hooks).toEqual({ clerk: { enabled: true, debounceMs: 60_000 } })
  })

  it("threads notes and the handoff turn into the checkpoint prompt of the fresh session", async () => {
    const prev = makePrev()
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    const handoffAsker = vi.fn(async () =>
      JSON.stringify({ decisions: ["Use the v2 endpoint"], nextStep: "Run the migration" }),
    )

    const result = await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints", notes: "Do not touch the billing module.", handoffAsker },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.prompt).toContain("Do not touch the billing module.")
    expect(input.prompt).toContain("- Use the v2 endpoint")
    expect(input.prompt).toContain("Run the migration")
    expect(result.checkpoint.schemaVersion).toBe(1)
    expect(result.checkpoint.handoffTurn).toEqual({ status: "answered" })
  })

  it("does not ask the source session when askSource is false", async () => {
    const handoffAsker = vi.fn(async () => "{}")
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      makePrev(),
      { baseDir: "/tmp/checkpoints", askSource: false, handoffAsker },
    )
    expect(handoffAsker).not.toHaveBeenCalled()
  })

  it("strips the retired session's own callerSessionId stamp from carried mcpServers so the spawn re-stamps with the fresh id", async () => {
    // The spawn path respects an entry that already carries a
    // callerSessionId — copying prev's stamped mount verbatim would pin the
    // NEW session's outbound identity (and its children's auto-attach
    // lineage) to the dead id. Only OUR stale stamp is stripped: a foreign
    // pin someone set on purpose, non-daemon entries, and stdio entries all
    // ride through untouched.
    const prev = makePrev()
    prev.mcpServers = [
      {
        name: "agentproto",
        transport: "http",
        ref: `http://127.0.0.1:18790/mcp?callerSessionId=${prev.id}`,
      },
      {
        name: "pinned",
        transport: "http",
        ref: "http://127.0.0.1:18790/mcp?callerSessionId=someone-else",
      },
      { name: "local", transport: "stdio", ref: "some-command" },
    ]
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.mcpServers).toEqual([
      { name: "agentproto", transport: "http", ref: "http://127.0.0.1:18790/mcp" },
      {
        name: "pinned",
        transport: "http",
        ref: "http://127.0.0.1:18790/mcp?callerSessionId=someone-else",
      },
      { name: "local", transport: "stdio", ref: "some-command" },
    ])
  })

  it("strips the retired id from an imported passthrough mount too, so the spawn re-stamps it", async () => {
    const prev = makePrev()
    prev.mcpServers = [
      {
        name: "chrome-devtools",
        transport: "http",
        ref: `http://127.0.0.1:18790/mcp/imported/imp1?callerSessionId=${prev.id}`,
        headers: { "x-agentproto-caller-session-id": prev.id },
      },
    ]
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.mcpServers).toEqual([
      {
        name: "chrome-devtools",
        transport: "http",
        ref: "http://127.0.0.1:18790/mcp/imported/imp1",
      },
    ])
  })

  it("keeps the previous label and title verbatim (only a legacy (continued) tail is stripped)", async () => {
    const prev = makePrev()
    prev.label = "pm-agentproto (continued)"
    prev.title = "Fixing the billing module"
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.label).toBe("pm-agentproto")
    expect(input.title).toBe("Fixing the billing module")
  })

  it("asks the spawn to take over the retired row's slug (`replaces`)", async () => {
    const prev = makePrev()
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.replaces).toBe(prev.id)
  })

  it("stamps continuationGeneration: prev's generation + 1, or 1 from a base row", async () => {
    const base = makePrev()
    const baseNew = { id: "sess_new" } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: baseNew })
    const first = await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      base,
      { baseDir: "/tmp/checkpoints" },
    )
    expect(first.descriptor.continuationGeneration).toBe(1)

    // A second generation continues the count instead of resetting to 1.
    const secondPrev = first.descriptor
    secondPrev.contextContinuity = base.contextContinuity
    vi.mocked(spawnAgentSession).mockReset()
    vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: { id: "sess_new2" } as SessionDescriptor })
    const second = await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      secondPrev,
      { baseDir: "/tmp/checkpoints" },
    )
    expect(second.descriptor.continuationGeneration).toBe(2)
  })

  it("links provenance both ways", async () => {
    const prev = makePrev()
    const newDesc = { id: "sess_new" } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: newDesc,
    })

    const result = await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    expect(result.continuedFrom).toBe(prev.id)
    expect(newDesc.continuedFrom).toBe(prev.id)
    expect(newDesc.checkpointId).toBeDefined()
  })

  it("carries labelAddressing forward to the fresh session's new id", async () => {
    const prev = { ...makePrev(), operatorLabel: "bass", labelAddressing: "open" } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    const setLabelAddressing = vi.fn()
    fakeRegistry.setLabelAddressing = setLabelAddressing
    fakeRegistry.setOperatorLabel = vi.fn()

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    expect(setLabelAddressing).toHaveBeenCalledWith("sess_new", "open")
  })

  it("carries allowPromptFrom forward to the fresh session's new id", async () => {
    const prev = {
      ...makePrev(),
      allowPromptFrom: ["sess_peer", "label:orchestrator-brain-persistent"],
    } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    expect(fakeRegistry.setPromptPolicy).toHaveBeenCalledWith("sess_new", [
      "sess_peer",
      "label:orchestrator-brain-persistent",
    ])
  })

  it("carries the source's pin onto the fresh session (the only boot-resume exemption)", async () => {
    // `pinned` is what exempts a keepAlive row from the boot-resume idle
    // cutoff (`eager-resume.ts` `staleKeepAlive`). Before the fix, a
    // continue-fresh minted a new descriptor with no pin, so every
    // continuation silently un-pinned a long-lived brain.
    const prev = { ...makePrev(), pinned: true, pinnedOrder: 3 } as SessionDescriptor
    const fresh = { id: "sess_new" } as SessionDescriptor
    const setPinned = vi.fn(() => fresh)
    fakeRegistry.setPinned = setPinned
    vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: fresh })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    expect(setPinned).toHaveBeenCalledWith("sess_new", true)
    // The pin ORDER rides along so the successor keeps the source's slot.
    expect(fresh.pinnedOrder).toBe(3)
  })

  it("does not pin the fresh session when the source row was never pinned", async () => {
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      makePrev(),
      { baseDir: "/tmp/checkpoints" },
    )

    expect(fakeRegistry.setPinned).not.toHaveBeenCalled()
  })

  it("copies operator and operatorDigest from the source row onto the fresh session (AIP-46 operator binding, rule 5)", async () => {
    const prev = {
      ...makePrev(),
      operator: "operator:cto",
      operatorDigest: "sha256:aaa",
    } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    expect(fakeRegistry.setOperator).toHaveBeenCalledWith("sess_new", "operator:cto", "sha256:aaa", undefined)
    // Never read from the request the spawn core receives.
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.operator).toBeUndefined()
    expect(input.operatorDigest).toBeUndefined()
  })

  it("copies the proof flag of the source row as it is: a proved row stays proved, an unproved one is never made proved", async () => {
    for (const operatorProved of [true, false]) {
      vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: { id: "sess_new" } as SessionDescriptor })
      fakeRegistry.setOperator = vi.fn()
      await continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        { ...makePrev(), operator: "operator:cto", operatorProved } as SessionDescriptor,
        { baseDir: "/tmp/checkpoints" },
      )
      expect(fakeRegistry.setOperator).toHaveBeenCalledWith("sess_new", "operator:cto", undefined, operatorProved)
    }
  })

  it("copies toolDenyGrants from the source row onto the fresh session, never from the request", async () => {
    const grants = [
      { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/cron_create" }] },
    ]
    const prev = { ...makePrev(), toolDenyGrants: grants } as unknown as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    // the third argument is the copy of what the source inherited: none here
    expect(fakeRegistry.setToolDenyGrants).toHaveBeenCalledWith("sess_new", grants, undefined)
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect((input as unknown as Record<string, unknown>).toolDenyGrants).toBeUndefined()
  })

  it("copies the refusals the source row inherited too, apart from its own, and also when it has no own", async () => {
    const own = [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/cron_create" }] }]
    const inherited = [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/branch_gc" }] }]
    vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: { id: "sess_new" } as SessionDescriptor })
    const deps = { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }
    await continueAgentSessionFresh(deps, { ...makePrev(), toolDenyGrants: own, inheritedToolDenyGrants: inherited } as unknown as SessionDescriptor, { baseDir: "/tmp/checkpoints" })
    expect(fakeRegistry.setToolDenyGrants).toHaveBeenLastCalledWith("sess_new", own, inherited)
    await continueAgentSessionFresh(deps, { ...makePrev(), inheritedToolDenyGrants: inherited } as unknown as SessionDescriptor, { baseDir: "/tmp/checkpoints" })
    expect(fakeRegistry.setToolDenyGrants).toHaveBeenLastCalledWith("sess_new", undefined, inherited)
  })

  it("copies exposedToolOptIn from the source row onto the fresh session, and stamps none when the source has none", async () => {
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    const prev = { ...makePrev(), exposedToolOptIn: ["crm_leads_upsert"] } as unknown as SessionDescriptor
    await continueAgentSessionFresh({ registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }, prev, {
      baseDir: "/tmp/checkpoints",
    })
    expect(fakeRegistry.setExposedToolOptIn).toHaveBeenCalledWith("sess_new", ["crm_leads_upsert"])
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect((input as unknown as Record<string, unknown>).exposedToolOptIn).toBeUndefined()

    vi.mocked(fakeRegistry.setExposedToolOptIn).mockClear()
    await continueAgentSessionFresh({ registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }, makePrev(), {
      baseDir: "/tmp/checkpoints",
    })
    expect(fakeRegistry.setExposedToolOptIn).not.toHaveBeenCalled()
  })

  it("hands the declared allowlist to the spawn but not the role's denials, which the spawn recomputes from the role", async () => {
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    const prev = {
      ...makePrev(),
      toolRestrictions: { denyTools: ["agent_start", "agent_prompt"], allowTools: ["file_read"], profile: "antigravity" },
    } as unknown as SessionDescriptor
    await continueAgentSessionFresh({ registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }, prev, {
      baseDir: "/tmp/checkpoints",
    })
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect((input as unknown as Record<string, unknown>).carriedAllowTools).toEqual(["file_read"])
    expect(input.allowTools).toBeUndefined()
    expect((input as unknown as Record<string, unknown>).toolRestrictions).toBeUndefined()

    vi.mocked(spawnAgentSession).mockClear()
    await continueAgentSessionFresh({ registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }, makePrev(), {
      baseDir: "/tmp/checkpoints",
    })
    expect((vi.mocked(spawnAgentSession).mock.calls[0]![1] as unknown as Record<string, unknown>).carriedAllowTools).toBeUndefined()
  })

  it("stamps no toolDenyGrants on the fresh session when the source row has none", async () => {
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      makePrev(),
      { baseDir: "/tmp/checkpoints" },
    )

    expect(fakeRegistry.setToolDenyGrants).not.toHaveBeenCalled()
  })

  it("stamps no operator on the fresh session when the source row has none", async () => {
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      makePrev(),
      { baseDir: "/tmp/checkpoints" },
    )

    expect(fakeRegistry.setOperator).not.toHaveBeenCalled()
  })

  it("stamps handoff with matching from/to harness on a same-harness continuation", async () => {
    const prev = makePrev()
    const newDesc = { id: "sess_new", harness: "claude-code", adapterSlug: "claude-code" } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: newDesc,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    expect(newDesc.handoff).toEqual({
      fromHarness: "claude-code",
      toHarness: "claude-code",
      at: expect.any(String),
    })
  })

  it("overrides adapter/harness/model/access for a cross-harness handoff and stamps the swap onto handoff", async () => {
    const prev = makePrev()
    const newDesc = { id: "sess_new", harness: "opencode", adapterSlug: "opencode" } as SessionDescriptor
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: newDesc,
    })

    const result = await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      {
        baseDir: "/tmp/checkpoints",
        harness: "opencode",
        adapter: "opencode",
        model: "gpt-5-nano",
        access: { profileRef: "opencode-wallet" },
      },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.adapter).toBe("opencode")
    expect(input.harness).toBe("opencode")
    expect(input.model).toBe("gpt-5-nano")
    expect(input.access).toEqual({ profileRef: "opencode-wallet" })
    // prev's route ({gateway: "anthropic"}) was resolved for the OLD adapter
    // and must NOT ride along into a different one — carrying it forward
    // would also silently skip spawnAgentSession's adapter-capability guard
    // (it only runs when route.gateway is undefined).
    expect(input.route).toBeUndefined()
    // The prompt (checkpoint handoff text) is unaffected by the axis overrides.
    expect(input.prompt).toContain("[continued session")

    expect(result.descriptor.handoff).toEqual({
      fromHarness: "claude-code",
      toHarness: "opencode",
      at: expect.any(String),
    })
  })

  it("leaves adapter/harness/model/access unset when no override is passed (same-harness default)", async () => {
    const prev = makePrev()
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      prev,
      { baseDir: "/tmp/checkpoints" },
    )

    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.adapter).toBe("claude-code")
    expect(input.harness).toBe("claude-code")
    expect(input.model).toBe("claude-sonnet-5")
    expect(input.access).toEqual({ profileRef: "anthropic-main" })
  })

  it("throws when spawn fails", async () => {
    const prev = makePrev()
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: false,
      code: "agent_spawn_failed",
      message: "adapter died",
    })

    await expect(
      continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        prev,
      ),
    ).rejects.toThrow("agent_spawn_failed")
  })

  it("continues a source at most once: a sequential duplicate gets the first result and does not spawn again", async () => {
    const prev = makePrev()
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    const deps = { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }

    const first = await continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints" })
    const second = await continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints" })

    expect(spawnAgentSession).toHaveBeenCalledOnce()
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(second.checkpoint.checkpointId).toBe(first.checkpoint.checkpointId)
  })

  it("continues a source at most once: concurrent calls share one spawn", async () => {
    const prev = makePrev()
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    vi.mocked(spawnAgentSession).mockImplementation(async () => {
      await gate
      return { ok: true, descriptor: { id: "sess_new" } as SessionDescriptor }
    })
    const deps = { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }

    const a = continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints" })
    const b = continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints" })
    release()
    const [ra, rb] = await Promise.all([a, b])

    expect(spawnAgentSession).toHaveBeenCalledOnce()
    expect(rb.descriptor.id).toBe(ra.descriptor.id)
    expect(rb.checkpoint.checkpointId).toBe(ra.checkpoint.checkpointId)
  })

  it("allows a retry after a failed continuation", async () => {
    const prev = makePrev()
    const deps = { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }
    vi.mocked(spawnAgentSession).mockResolvedValueOnce({
      ok: false,
      code: "agent_spawn_failed",
      message: "adapter died",
    })
    await expect(continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints" })).rejects.toThrow(
      "agent_spawn_failed",
    )

    vi.mocked(spawnAgentSession).mockResolvedValueOnce({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    const retry = await continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints" })

    expect(retry.descriptor.id).toBe("sess_new")
    expect(spawnAgentSession).toHaveBeenCalledTimes(2)
  })

  it("refuses a second continuation with different options instead of returning the first successor", async () => {
    const prev = makePrev()
    vi.mocked(spawnAgentSession).mockResolvedValueOnce({
      ok: true,
      descriptor: { id: "sess_codex" } as SessionDescriptor,
    })
    const deps = { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }

    const first = await continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints", harness: "codex" })
    await expect(
      continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints", harness: "antigravity" }),
    ).rejects.toMatchObject({
      code: "already_continued",
      details: { continuedFrom: prev.id, continuedTo: "sess_codex" },
    })

    expect(spawnAgentSession).toHaveBeenCalledOnce()
    expect(first.descriptor.id).toBe("sess_codex")
  })

  it("continues distinct source ids independently", async () => {
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })
    const deps = { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }

    await continueAgentSessionFresh(deps, makePrev(), { baseDir: "/tmp/checkpoints" })
    await continueAgentSessionFresh(deps, makePrev(), { baseDir: "/tmp/checkpoints" })

    expect(spawnAgentSession).toHaveBeenCalledTimes(2)
  })

  it("evicts only the oldest settled entry, never an in-flight continuation", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let pendingStarted!: () => void
    const started = new Promise<void>(resolve => {
      pendingStarted = resolve
    })
    let spawns = 0
    vi.mocked(spawnAgentSession).mockImplementation(async () => {
      spawns += 1
      if (spawns === CONTINUED_SOURCES_MAX + 1) {
        pendingStarted()
        await gate
      }
      return { ok: true, descriptor: { id: `sess_new_${spawns}` } as SessionDescriptor }
    })
    const deps = { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter }

    const sources: SessionDescriptor[] = []
    for (let i = 0; i < CONTINUED_SOURCES_MAX; i += 1) {
      const prev = makePrev()
      sources.push(prev)
      await continueAgentSessionFresh(deps, prev, { baseDir: "/tmp/checkpoints" })
    }
    expect(spawns).toBe(CONTINUED_SOURCES_MAX)

    const pendingPrev = makePrev()
    const a = continueAgentSessionFresh(deps, pendingPrev, { baseDir: "/tmp/checkpoints" })
    const b = continueAgentSessionFresh(deps, pendingPrev, { baseDir: "/tmp/checkpoints" })
    await started
    expect(spawns).toBe(CONTINUED_SOURCES_MAX + 1)
    release()
    const [ra, rb] = await Promise.all([a, b])
    expect(rb.descriptor.id).toBe(ra.descriptor.id)
    expect(spawns).toBe(CONTINUED_SOURCES_MAX + 1)

    // The in-flight continuation displaced the oldest SETTLED entry.
    const oldest = sources[0]!
    await continueAgentSessionFresh(deps, oldest, { baseDir: "/tmp/checkpoints" })
    expect(spawns).toBe(CONTINUED_SOURCES_MAX + 2)

    // The newest settled entry is still memoised.
    const newest = sources[CONTINUED_SOURCES_MAX - 1]!
    await continueAgentSessionFresh(deps, newest, { baseDir: "/tmp/checkpoints" })
    expect(spawns).toBe(CONTINUED_SOURCES_MAX + 2)
  })

  it("throws when no adapter resolver is configured", async () => {
    const prev = makePrev()
    await expect(
      continueAgentSessionFresh(
        { registry: fakeRegistry } as unknown as SpawnAgentSessionDeps,
        prev,
      ),
    ).rejects.toThrow("no adapter resolver")
  })
})

describe("continueAgentSessionFresh: duplicate guards", () => {
  beforeEach(() => {
    resetContinueFreshMemoForTests()
    vi.mocked(spawnAgentSession).mockReset()
    vi.mocked(fakeResolveAdapter).mockReset()
    fakeRegistry.get = vi.fn()
    fakeRegistry.setPromptPolicy = vi.fn()
    fakeRegistry.setOperator = vi.fn()
    fakeRegistry.setToolDenyGrants = vi.fn()
    fakeRegistry.setExposedToolOptIn = vi.fn()
    fakeRegistry.setPinned = vi.fn(() => ({ id: "sess_new" }) as SessionDescriptor)
    wireMarkRetired()
  })

  it("rejects when source already has a live continuedTo successor (durable guard)", async () => {
    const prev = { ...makePrev(), continuedTo: "sess_existing" } as SessionDescriptor
    fakeRegistry.get = vi.fn((id: string) =>
      id === "sess_existing" ? ({ id: "sess_existing", status: "running" } as SessionDescriptor) : undefined,
    )
    vi.mocked(spawnAgentSession).mockResolvedValue({
      ok: true,
      descriptor: { id: "sess_new" } as SessionDescriptor,
    })

    await expect(
      continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        prev,
        { baseDir: "/tmp/checkpoints" },
      ),
    ).rejects.toMatchObject({
      code: "already_continued",
      details: { continuedFrom: prev.id, continuedTo: "sess_existing" },
    })
    expect(spawnAgentSession).not.toHaveBeenCalled()
  })
})

describe("continueAgentSessionFresh: account slots", () => {
  beforeEach(() => {
    resetContinueFreshMemoForTests()
    vi.mocked(spawnAgentSession).mockReset()
    vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: { id: "sess_new" } as SessionDescriptor })
    fakeRegistry.get = vi.fn()
    fakeRegistry.setPinned = vi.fn(() => ({ id: "sess_new" }) as SessionDescriptor)
    wireMarkRetired()
  })

  it("session_continue_fresh accepts a slot access override (handed to the spawn, which resolves it)", async () => {
    await continueAgentSessionFresh(
      { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
      makePrev(),
      { baseDir: "/tmp/checkpoints", access: { profileRef: "slot:claude-secondary" } },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.access).toEqual({ profileRef: "slot:claude-secondary" })
  })

  it("carries a still-valid accessSlot as the slot ref, and the real profile once the slot moved", async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { addAuthProfile } = await import("@agentproto/auth")
    const prevHome = process.env.HOME
    const home = await mkdtemp(join(tmpdir(), "agp-continue-slot-"))
    process.env.HOME = home
    try {
      await addAuthProfile({ id: "anthropic-main", endpoint: "anthropic", method: "oauth-bearer" })
      await mkdir(join(home, ".agentproto"), { recursive: true })
      const writeSlots = (slots: Record<string, string>) =>
        writeFile(join(home, ".agentproto", "config.json"), JSON.stringify({ accountSlots: slots }))
      await writeSlots({ "claude-primary": "anthropic-main" })
      await continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        { ...makePrev(), accessSlot: "claude-primary" },
        { baseDir: "/tmp/checkpoints" },
      )
      expect(vi.mocked(spawnAgentSession).mock.calls[0]![1].access).toEqual({ profileRef: "slot:claude-primary" })

      await writeSlots({ "claude-primary": "someone-else" })
      await continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        { ...makePrev(), accessSlot: "claude-primary" },
        { baseDir: "/tmp/checkpoints" },
      )
      expect(vi.mocked(spawnAgentSession).mock.calls[1]![1].access).toEqual({ profileRef: "anthropic-main" })
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      await rm(home, { recursive: true, force: true })
    }
  })

  // The 2026-11-18 Vibe loop: each fresh continuation filled its window on
  // its first turn (eager MCP tool schemas), was continued again ~90 s later
  // and replayed the original task, 11 hops in a row.
  describe("chain cap (rapid continuations)", () => {
    const linkAt = (id: string, ageMs: number, lifetimeMs: number, continuedFrom?: string): SessionDescriptor => {
      const startedMs = Date.now() - ageMs
      return {
        ...makePrev(),
        id,
        startedAt: new Date(startedMs).toISOString(),
        ...(lifetimeMs >= 0 ? { endedAt: new Date(startedMs + lifetimeMs).toISOString() } : {}),
        ...(continuedFrom ? { continuedFrom } : {}),
      } as SessionDescriptor
    }
    const wire = (rows: SessionDescriptor[]): void => {
      fakeRegistry.get = vi.fn((id: string) => rows.find(r => r.id === id))
    }

    it("refuses another continuation after MAX consecutive rapid links, spawns nothing, code continuation_cap", async () => {
      const links: SessionDescriptor[] = []
      let parent: string | undefined
      // Oldest first: each lived 90 s, like the Vibe daughters.
      for (let i = 0; i < MAX_RAPID_CONTINUATIONS; i++) {
        links.push(linkAt(`loop_${i}`, (MAX_RAPID_CONTINUATIONS - i) * 100_000, 90_000, parent))
        parent = `loop_${i}`
      }
      const prev = linkAt("loop_head", 30_000, -1, parent) // still running, 30 s old
      links.push(prev)
      wire(links)

      const err = await continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        prev,
        { baseDir: "/tmp/checkpoints" },
      ).catch(e => e)

      expect(err).toBeInstanceOf(ContinueFreshSpawnError)
      expect(err.code).toBe("continuation_cap")
      expect(err.details).toMatchObject({ cap: MAX_RAPID_CONTINUATIONS })
      expect(spawnAgentSession).not.toHaveBeenCalled()
    })

    it("still continues when the chain is shorter than the cap", async () => {
      const a = linkAt("short_a", 200_000, 90_000)
      const prev = linkAt("short_b", 30_000, -1, "short_a")
      wire([a, prev])
      vi.mocked(spawnAgentSession).mockResolvedValue({
        ok: true,
        descriptor: { id: "sess_new" } as SessionDescriptor,
      })
      await continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        prev,
        { baseDir: "/tmp/checkpoints" },
      )
      expect(spawnAgentSession).toHaveBeenCalledOnce()
    })

    it("a long-lived ancestor breaks the chain: a brain that runs for hours keeps continuing", async () => {
      const links = [
        linkAt("hours_0", 10 * RAPID_CONTINUATION_WINDOW_MS, 4 * RAPID_CONTINUATION_WINDOW_MS),
        linkAt("hours_1", 5 * RAPID_CONTINUATION_WINDOW_MS, 90_000, "hours_0"),
      ]
      const prev = linkAt("hours_2", 30_000, -1, "hours_1")
      wire([...links, prev])
      vi.mocked(spawnAgentSession).mockResolvedValue({
        ok: true,
        descriptor: { id: "sess_new" } as SessionDescriptor,
      })
      await continueAgentSessionFresh(
        { registry: fakeRegistry, resolveAgentAdapter: fakeResolveAdapter },
        prev,
        { baseDir: "/tmp/checkpoints" },
      )
      expect(spawnAgentSession).toHaveBeenCalledOnce()
    })
  })
})
