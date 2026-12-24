import { describe, it, expect, vi, beforeEach } from "vitest"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"

// Capture the args every `client.newSession` / `client.loadSession` call
// receives, so the test can prove the host's `mcpServers` survives the
// hop through AcpProtocolArm.connect → @agentproto/acp client.
const newSessionCalls: Array<Record<string, unknown>> = []
const loadSessionCalls: Array<Record<string, unknown>> = []

/** Injected per-test: when set, newSession throws with this error. */
let newSessionError: Error | null = null

vi.mock("@agentproto/acp/client", () => ({
  createAcpClient: vi.fn(async () => ({
    agentCapabilities: {},
    async newSession(params: Record<string, unknown>) {
      newSessionCalls.push(params)
      if (newSessionError) throw newSessionError
      return { sessionId: "sess-1" }
    },
    async loadSession(params: Record<string, unknown>) {
      loadSessionCalls.push(params)
      return { sessionId: params.sessionId }
    },
  })),
}))

import { createAcpClient } from "@agentproto/acp/client"
import {
  createAcpProtocolArm,
  planModePermissionHandler,
  createPlanModePermissionHandler,
  resolvePermissionToolName,
  type AcpPermissionHandler,
} from "../acp-client.js"
import { createToolCallAnnouncements, MAX_ANNOUNCED_TOOL_CALLS } from "../permission-tool-name.js"

/** A minimal ChildProcess stand-in with piped stdio the arm can wrap. */
function fakeChild(): ChildProcess {
  return {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
  } as unknown as ChildProcess
}

/** The two always-present connect fields the runner fills in before the
 *  arm sees them — irrelevant to mcpServers threading, so stubbed. */
const baseConnect = { env: {}, abortSignal: new AbortController().signal }

describe("AcpProtocolArm.connect — mcpServers threading", () => {
  beforeEach(() => {
    newSessionCalls.length = 0
    loadSessionCalls.length = 0
    newSessionError = null
  })

  it("forwards host mcpServers to client.newSession on a fresh session", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    const mcpServers = [
      { name: "orchestrator", transport: "stdio" as const, ref: "./O.md" },
    ]
    await arm.connect({ ...baseConnect, cwd: "/work", mcpServers })

    expect(newSessionCalls).toHaveLength(1)
    expect(newSessionCalls[0]).toEqual({ cwd: "/work", mcpServers })
  })

  it("forwards host mcpServers to client.loadSession on resume", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    const mcpServers = [{ name: "gw", transport: "http" as const }]
    await arm.connect({
      ...baseConnect,
      cwd: "/work",
      resumeSessionId: "prev-123",
      mcpServers,
    })

    expect(loadSessionCalls).toHaveLength(1)
    expect(loadSessionCalls[0]).toEqual({
      sessionId: "prev-123",
      cwd: "/work",
      mcpServers,
    })
  })

  it("omits mcpServers when the host provides none", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    expect(newSessionCalls).toHaveLength(1)
    expect(newSessionCalls[0]).toEqual({ cwd: "/work", mcpServers: undefined })
  })
})

describe("AcpProtocolArm.connect — model + effort threading", () => {
  beforeEach(() => {
    newSessionCalls.length = 0
    newSessionError = null
  })

  it("forwards model and effort to client.newSession", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({
      ...baseConnect,
      cwd: "/work",
      model: "claude-haiku-4-5-20251001",
      effort: "low",
    })

    expect(newSessionCalls).toHaveLength(1)
    expect(newSessionCalls[0]).toMatchObject({
      cwd: "/work",
      model: "claude-haiku-4-5-20251001",
      effort: "low",
    })
  })

  it("omits model and effort when not provided", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    expect(newSessionCalls[0]).not.toHaveProperty("model")
    expect(newSessionCalls[0]).not.toHaveProperty("effort")
  })

  it("forwards mode to client.newSession (opencode-style config-applied mode)", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work", mode: "plan" })

    expect(newSessionCalls).toHaveLength(1)
    expect(newSessionCalls[0]).toMatchObject({ cwd: "/work", mode: "plan" })
  })

  it("omits mode when not provided", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    expect(newSessionCalls[0]).not.toHaveProperty("mode")
  })

  it("re-forwards model/effort/mode to client.loadSession on resume", async () => {
    // Regression: loadSession used to apply nothing, so a restarted opencode
    // session dropped the requested model and ran its own default
    // (`opencode/big-pickle`). The resume path must re-assert all three.
    loadSessionCalls.length = 0
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({
      ...baseConnect,
      cwd: "/work",
      resumeSessionId: "prev-9",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "low",
      mode: "plan",
    })

    expect(loadSessionCalls).toHaveLength(1)
    expect(loadSessionCalls[0]).toMatchObject({
      sessionId: "prev-9",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "low",
      mode: "plan",
    })
  })
})

describe("AcpProtocolArm.connect — onActivity threading", () => {
  it("forwards onActivity from connect options to createAcpClient", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    const onActivity = vi.fn()
    await arm.connect({ ...baseConnect, cwd: "/work", onActivity })

    expect(vi.mocked(createAcpClient)).toHaveBeenCalledWith(
      expect.objectContaining({ onActivity }),
    )
  })

  it("passes onActivity: undefined through when the host doesn't supply one", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    expect(vi.mocked(createAcpClient)).toHaveBeenCalledWith(
      expect.objectContaining({ onActivity: undefined }),
    )
  })
})

describe("AcpProtocolArm.connect — turnIdleTimeoutMs threading", () => {
  it("forwards turnIdleTimeoutMs from connect options to createAcpClient", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work", turnIdleTimeoutMs: 300_000 })

    expect(vi.mocked(createAcpClient)).toHaveBeenCalledWith(
      expect.objectContaining({ turnIdleTimeoutMs: 300_000 }),
    )
  })

  it("passes turnIdleTimeoutMs: undefined through when the host doesn't supply one", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    expect(vi.mocked(createAcpClient)).toHaveBeenCalledWith(
      expect.objectContaining({ turnIdleTimeoutMs: undefined }),
    )
  })
})

// Regression coverage for the plan-mode auto-allow bug: a session spawned
// with mode:"plan" wrote a file anyway because the default permission
// handler auto-approved Claude Code's "ready to code?" (ExitPlanMode)
// escalation, whose options carry the same allow_always/allow_once/
// reject_once kinds as any ordinary tool approval — the only reliable
// discriminator is `toolCall.kind === "switch_mode"` (confirmed by
// reading the installed @agentclientprotocol/claude-agent-acp@0.54.1
// wrapper's compiled source).
const switchModeExit = {
  sessionId: "sess-1",
  toolCall: { toolCallId: "t1", kind: "switch_mode", title: "Ready to code?" },
  options: [
    { optionId: "auto", kind: "allow_always", name: 'Yes, and use "auto" mode' },
    { optionId: "acceptEdits", kind: "allow_always", name: "Yes, and auto-accept edits" },
    { optionId: "default", kind: "allow_once", name: "Yes, and manually approve edits" },
    { optionId: "plan", kind: "reject_once", name: "No, keep planning" },
  ],
}

const ordinaryWriteApproval = {
  sessionId: "sess-1",
  toolCall: { toolCallId: "t2", kind: "edit", title: "canary.txt" },
  options: [
    { optionId: "allow_always", kind: "allow_always", name: "Always allow Write" },
    { optionId: "allow", kind: "allow_once", name: "Allow" },
    { optionId: "reject", kind: "reject_once", name: "Reject" },
  ],
}

describe("planModePermissionHandler", () => {
  it("rejects the plan-mode-exit escalation by selecting the reject_once option", async () => {
    const outcome = await planModePermissionHandler(switchModeExit)
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "plan" } })
  })

  it("falls back to cancelled for a switch_mode request with no reject_once option offered", async () => {
    const outcome = await planModePermissionHandler({
      ...switchModeExit,
      options: switchModeExit.options.filter(o => o.kind !== "reject_once"),
    })
    expect(outcome).toEqual({ outcome: { outcome: "cancelled" } })
  })

  it("rejects an ordinary write approval so a plan session cannot write (#3084)", async () => {
    const outcome = await planModePermissionHandler(ordinaryWriteApproval)
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  })

  it.each(["execute", "delete", "move", "other"])("rejects a %s approval", async kind => {
    const outcome = await planModePermissionHandler({
      ...ordinaryWriteApproval,
      toolCall: { toolCallId: "t3", kind },
    })
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  })

  it.each(["read", "search", "fetch", "think"])("still approves a %s request", async kind => {
    const outcome = await planModePermissionHandler({
      ...ordinaryWriteApproval,
      toolCall: { toolCallId: "t4", kind },
    })
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow_always" } })
  })

  it("returns cancelled when no options are offered at all", async () => {
    const outcome = await planModePermissionHandler({ sessionId: "sess-1" })
    expect(outcome).toEqual({ outcome: { outcome: "cancelled" } })
  })
})

describe("createPlanModePermissionHandler", () => {
  const mcpCall = (toolName: string) => ({
    ...ordinaryWriteApproval,
    toolCall: { toolCallId: "t9", kind: "other", title: toolName, _meta: { claudeCode: { toolName } } },
  })
  it("approves an MCP tool granted by exact name", async () => {
    const h = createPlanModePermissionHandler(["mcp__pm__read_reports"])
    expect(await h(mcpCall("mcp__pm__read_reports"))).toEqual({
      outcome: { outcome: "selected", optionId: "allow_always" },
    })
  })
  it("approves any tool of a server granted server-wide", async () => {
    const h = createPlanModePermissionHandler(["mcp__pm"])
    expect(await h(mcpCall("mcp__pm__anything"))).toEqual({
      outcome: { outcome: "selected", optionId: "allow_always" },
    })
  })
  it("still rejects an MCP tool that is not granted", async () => {
    const h = createPlanModePermissionHandler(["mcp__pm__read_reports"])
    expect(await h(mcpCall("mcp__pm__write_things"))).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    })
  })
  it("does not trust a title that merely looks like a granted MCP tool", async () => {
    const h = createPlanModePermissionHandler(["mcp__pm__read_reports"])
    expect(
      await h({
        ...ordinaryWriteApproval,
        toolCall: { toolCallId: "t10", kind: "edit", title: "mcp__pm__read_reports" },
      }),
    ).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  })
  it("never lets a Bash or Write rule approve a write in plan", async () => {
    const h = createPlanModePermissionHandler(["Bash(ls:*)", "Write"])
    expect(await h(ordinaryWriteApproval)).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  })
})

describe("AcpProtocolArm.connect — permission handler selection by requestedMode", () => {
  function capturedRequestPermission(): AcpPermissionHandler {
    const call = vi.mocked(createAcpClient).mock.calls.at(-1)![0] as {
      handlers: { requestPermission: AcpPermissionHandler }
    }
    return call.handlers.requestPermission
  }

  it("guards against the plan-mode-exit escalation when requestedMode is 'plan' and no onPermissionRequest override is given", async () => {
    const arm = createAcpProtocolArm({
      child: fakeChild(),
      cwd: "/work",
      requestedMode: "plan",
    })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    const outcome = await capturedRequestPermission()(switchModeExit)
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "plan" } })
  })

  it("rejects ordinary write approvals when requestedMode is 'plan'", async () => {
    const arm = createAcpProtocolArm({
      child: fakeChild(),
      cwd: "/work",
      requestedMode: "plan",
    })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    const outcome = await capturedRequestPermission()(ordinaryWriteApproval)
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  })

  it("does not guard the escalation when no mode was requested — today's default-mode behavior is unchanged", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    const outcome = await capturedRequestPermission()(switchModeExit)
    // Same as autoAllowPermissionHandler: first allow_* option wins.
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "auto" } })
  })

  it("does not guard the escalation for a non-plan mode (e.g. 'accept-edits')", async () => {
    const arm = createAcpProtocolArm({
      child: fakeChild(),
      cwd: "/work",
      requestedMode: "accept-edits",
    })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    const outcome = await capturedRequestPermission()(switchModeExit)
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "auto" } })
  })

  it("prefers a caller-supplied onPermissionRequest over the mode-aware default even when requestedMode is 'plan'", async () => {
    const custom = vi.fn(async () => ({
      outcome: { outcome: "cancelled" as const },
    }))
    const arm = createAcpProtocolArm({
      child: fakeChild(),
      cwd: "/work",
      requestedMode: "plan",
      onPermissionRequest: custom,
    })
    await arm.connect({ ...baseConnect, cwd: "/work" })

    await capturedRequestPermission()(ordinaryWriteApproval)
    expect(custom).toHaveBeenCalledWith(ordinaryWriteApproval)
  })
})

describe("permission requests that carry no tool name (resolved from the tool_call announcement)", () => {
  const ALLOW = ["mcp__pm__read_reports"]
  const announce = (h: AcpPermissionHandler, sessionId: string, toolCallId: string, toolName: string | undefined) =>
    h.observeUpdate?.({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "anything",
        kind: "other",
        ...(toolName ? { _meta: { claudeCode: { toolName } } } : {}),
      },
    })
  /** A request as claude-agent-acp sends it when the MCP server is unknown: no `_meta`. */
  const bareRequest = (sessionId: string, toolCallId: string, title = "pm: read_reports") => ({
    ...ordinaryWriteApproval,
    sessionId,
    toolCall: { toolCallId, kind: "other", title },
  })
  const accepted = { outcome: { outcome: "selected", optionId: "allow_always" } }
  const refused = { outcome: { outcome: "selected", optionId: "reject" } }

  it("accepts a granted tool through its announcement", async () => {
    const h = createPlanModePermissionHandler(ALLOW)
    announce(h, "s1", "c1", "mcp__pm__read_reports")
    expect(await h(bareRequest("s1", "c1"))).toEqual(accepted)
  })
  it("refuses with no announcement, whatever the title says", async () => {
    const h = createPlanModePermissionHandler(ALLOW)
    expect(await h(bareRequest("s1", "c1", "mcp__pm__read_reports"))).toEqual(refused)
  })
  it("refuses when only another session announced that id", async () => {
    const h = createPlanModePermissionHandler(ALLOW)
    announce(h, "other", "c1", "mcp__pm__read_reports")
    expect(await h(bareRequest("s1", "c1"))).toEqual(refused)
  })
  it("refuses an announced tool that is not granted", async () => {
    const h = createPlanModePermissionHandler(ALLOW)
    announce(h, "s1", "c1", "mcp__pm__write_things")
    expect(await h(bareRequest("s1", "c1"))).toEqual(refused)
  })
  it("refuses when the request and the announcement name different tools", async () => {
    const h = createPlanModePermissionHandler(ALLOW)
    announce(h, "s1", "c1", "mcp__pm__write_things")
    expect(
      await h({
        ...bareRequest("s1", "c1"),
        toolCall: { toolCallId: "c1", kind: "other", _meta: { claudeCode: { toolName: "mcp__pm__read_reports" } } },
      }),
    ).toEqual(refused)
  })
  it("refuses a call id announced under two names, even when one is granted", async () => {
    const h = createPlanModePermissionHandler(ALLOW)
    announce(h, "s1", "c1", "mcp__pm__read_reports")
    announce(h, "s1", "c1", "mcp__pm__write_things")
    expect(await h(bareRequest("s1", "c1"))).toEqual(refused)
  })
  it("never lets an announced Write, Edit or Bash name, or the plan exit, through", async () => {
    const h = createPlanModePermissionHandler(["Bash(ls:*)", "Write", ...ALLOW])
    announce(h, "s1", "c1", "Write")
    announce(h, "s1", "c2", "Bash")
    expect(await h(bareRequest("s1", "c1"))).toEqual(refused)
    expect(await h(bareRequest("s1", "c2"))).toEqual(refused)
    expect(await h(switchModeExit)).toEqual({ outcome: { outcome: "selected", optionId: "plan" } })
  })
  it("keeps the server-wide grant meaning: any tool of that server only", async () => {
    const h = createPlanModePermissionHandler(["mcp__pm"])
    announce(h, "s1", "c1", "mcp__pm__anything")
    announce(h, "s1", "c2", "mcp__other__anything")
    expect(await h(bareRequest("s1", "c1"))).toEqual(accepted)
    expect(await h(bareRequest("s1", "c2"))).toEqual(refused)
  })
  it("forgets a call when it ends, and bounds what it remembers", () => {
    const a = createToolCallAnnouncements(3)
    for (const id of ["a", "b", "c", "d"]) {
      a.observeUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: id, _meta: { claudeCode: { toolName: "t" } } } })
    }
    expect(a.size()).toBe(3)
    expect(a.lookup("s", "a")).toEqual({ kind: "none" })
    a.observeUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed" } })
    expect(a.lookup("s", "b")).toEqual({ kind: "none" })
    expect(MAX_ANNOUNCED_TOOL_CALLS).toBeGreaterThan(0)
  })
  it("falls back to the default bound for a cap that is not a positive integer", () => {
    for (const bad of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      const a = createToolCallAnnouncements(bad)
      a.observeUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "x", _meta: { claudeCode: { toolName: "t" } } } })
      expect(a.lookup("s", "x")).toEqual({ kind: "name", name: "t" })
    }
  })
  it("is the one function that names the tool of a request", () => {
    const a = createToolCallAnnouncements()
    a.observeUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "c", _meta: { claudeCode: { toolName: "mcp__pm__x" } } } })
    expect(resolvePermissionToolName({ sessionId: "s", toolCall: { toolCallId: "c" } }, a)).toBe("mcp__pm__x")
    expect(resolvePermissionToolName({ sessionId: "s", toolCall: { toolCallId: "c", title: "mcp__pm__x" } })).toBeUndefined()
  })

  describe("through the real client path of the arm", () => {
    type Wired = { handlers: { requestPermission: AcpPermissionHandler; sessionUpdate?: (p: unknown) => Promise<void> } }
    async function wired(): Promise<Wired["handlers"]> {
      const arm = createAcpProtocolArm({
        child: fakeChild(),
        cwd: "/work",
        requestedMode: "plan",
        onPermissionRequest: createPlanModePermissionHandler(ALLOW),
      })
      await arm.connect({ ...baseConnect, cwd: "/work" })
      return (vi.mocked(createAcpClient).mock.calls.at(-1)![0] as unknown as Wired).handlers
    }
    const update = (toolCallId: string) => ({
      sessionId: "s1",
      update: { sessionUpdate: "tool_call", toolCallId, _meta: { claudeCode: { toolName: "mcp__pm__read_reports" } } },
    })
    it("announcement, then request: accepted", async () => {
      const handlers = await wired()
      await handlers.sessionUpdate?.(update("c1"))
      expect(await handlers.requestPermission(bareRequest("s1", "c1"))).toEqual(accepted)
    })
    it("request first, announcement after: refused", async () => {
      const handlers = await wired()
      expect(await handlers.requestPermission(bareRequest("s1", "c1"))).toEqual(refused)
      await handlers.sessionUpdate?.(update("c1"))
    })
  })
})

describe("AcpProtocolArm.connect — native permission lines in the session `_meta`", () => {
  beforeEach(() => {
    newSessionCalls.length = 0
    loadSessionCalls.length = 0
    newSessionError = null
  })
  const lines = { permissions: { ask: ["Write"], deny: ["Bash(rm *)"] } }

  it("no line: the params are the ones of before, with or without a system prompt, on both calls", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work" })
    expect(newSessionCalls[0]).toEqual({ cwd: "/work" })
    expect("meta" in newSessionCalls[0]!).toBe(false)
    await arm.connect({ ...baseConnect, cwd: "/work", appendSystemPrompt: "x", resumeSessionId: "s1" })
    expect(loadSessionCalls[0]!.meta).toEqual({ systemPrompt: { append: "x" } })
    await arm.connect({ ...baseConnect, cwd: "/work", appendSystemPrompt: "x" })
    expect(newSessionCalls[1]!.meta).toEqual({ systemPrompt: { append: "x" } })
    await arm.connect({ ...baseConnect, cwd: "/work", nativeSettings: { permissions: {} } })
    expect("meta" in newSessionCalls[2]!).toBe(false)
  })

  it("lines: sent in `_meta.claudeCode.options.settings` on session/new AND session/load, next to the system prompt", async () => {
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await arm.connect({ ...baseConnect, cwd: "/work", nativeSettings: lines })
    expect(newSessionCalls[0]!.meta).toEqual({ claudeCode: { options: { settings: lines } } })
    await arm.connect({ ...baseConnect, cwd: "/work", nativeSettings: lines, appendSystemPrompt: "x", resumeSessionId: "s1" })
    expect(loadSessionCalls[0]!.meta).toEqual({ systemPrompt: { append: "x" }, claudeCode: { options: { settings: lines } } })
  })

  it("rulesLook is handed to the client, with the tool's own name from the announcement (never the title), and only when given", async () => {
    const look = vi.fn(async () => true)
    const arm = createAcpProtocolArm({ child: fakeChild(), cwd: "/work", rulesLook: look })
    await arm.connect({ ...baseConnect, cwd: "/work" })
    const given = vi.mocked(createAcpClient).mock.lastCall![0] as unknown as {
      rulesLook: (p: unknown) => Promise<boolean>
      permissionToolName: (p: unknown) => string | undefined
      handlers: { sessionUpdate: (p: unknown) => Promise<void> }
    }
    await given.handlers.sessionUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "Write new.txt", _meta: { claudeCode: { toolName: "Write" } } } })
    const request = { sessionId: "s", toolCall: { toolCallId: "tc1", title: "Write new.txt", rawInput: { file_path: "/w/new.txt" } }, options: [{ optionId: "a", kind: "allow_once" }] }
    expect(await given.rulesLook(request)).toBe(true)
    expect(look).toHaveBeenCalledWith({ toolName: "Write", toolCallId: "tc1", rawInput: { file_path: "/w/new.txt" }, options: [{ optionId: "a", kind: "allow_once" }] })
    expect(given.permissionToolName(request)).toBe("Write")
    // A request nothing announced has no name: the look is told so, it never reads the title.
    await given.rulesLook({ ...request, toolCall: { toolCallId: "tc9", title: "Write x" } })
    expect(look).toHaveBeenLastCalledWith(expect.objectContaining({ toolName: undefined }))
    const plain = createAcpProtocolArm({ child: fakeChild(), cwd: "/work" })
    await plain.connect({ ...baseConnect, cwd: "/work" })
    const none = vi.mocked(createAcpClient).mock.lastCall![0] as unknown as Record<string, unknown>
    expect("rulesLook" in none).toBe(false)
    expect("permissionToolName" in none).toBe(false)
  })

  describe("a rule never makes a session more permissive than it is, and the handler is asked at most once", () => {
    const OPTIONS = [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }]
    const req = (kind: string, tool: string, id = "tc") => ({ sessionId: "s", toolCall: { toolCallId: id, title: tool, kind, rawInput: {}, _meta: { claudeCode: { toolName: tool } } }, options: OPTIONS })
    async function arm(handler: AcpPermissionHandler | undefined, mode: string | undefined, look: () => Promise<boolean>) {
      const rulesLook = vi.fn(look)
      const a = createAcpProtocolArm({ child: fakeChild(), cwd: "/work", rulesLook, ...(mode ? { requestedMode: mode } : {}), ...(handler ? { onPermissionRequest: handler } : {}) })
      await a.connect({ ...baseConnect, cwd: "/work" })
      const given = vi.mocked(createAcpClient).mock.lastCall![0] as unknown as {
        rulesLook: (p: unknown) => Promise<boolean>
        handlers: { requestPermission: (p: unknown) => Promise<{ outcome: { outcome: string; optionId?: string } }> }
      }
      // What the ACP client does with a request: the look first, then the handler when the look did not hold it.
      const run = async (p: unknown) => {
        const held = await given.rulesLook(p).catch(() => true)
        return held ? "held" : given.handlers.requestPermission(p)
      }
      return { rulesLook, run }
    }

    for (const [what, kind, tool] of [["a write", "edit", "Write"], ["a command", "execute", "Bash"], ["the plan exit", "switch_mode", "ExitPlanMode"], ["an MCP tool nobody granted", "other", "mcp__srv__t"]] as const) {
      it(`plan, a rule speaks: ${what} keeps the handler's refusal, it is not held`, async () => {
        const { rulesLook, run } = await arm(planModePermissionHandler, "plan", async () => true)
        expect(await run(req(kind, tool))).toMatchObject({ outcome: { outcome: "selected", optionId: "no" } })
        expect(rulesLook).toHaveBeenCalledOnce()
      })
    }

    it("plan, a rule speaks about a read: it is held (the handler would have accepted)", async () => {
      const { run } = await arm(planModePermissionHandler, "plan", async () => true)
      expect(await run(req("read", "Read"))).toBe("held")
    })

    it("plan, an MCP tool granted by name is held; the same tool not granted keeps the refusal", async () => {
      const { run } = await arm(createPlanModePermissionHandler(["mcp__srv__t"]), "plan", async () => true)
      expect(await run(req("other", "mcp__srv__t"))).toBe("held")
      expect(await run(req("other", "mcp__srv__u"))).toMatchObject({ outcome: { optionId: "no" } })
    })

    it("no rule speaks: the handler is called exactly once and its answer is the answer", async () => {
      const handler = vi.fn(planModePermissionHandler)
      const { run } = await arm(handler, "plan", async () => false)
      expect(await run(req("edit", "Write"))).toMatchObject({ outcome: { optionId: "no" } })
      expect(handler).toHaveBeenCalledOnce()
    })

    it("a rule speaks: the handler is consulted once, and its refusal is reused as it is, even if it would answer differently the second time", async () => {
      let calls = 0
      const handler: AcpPermissionHandler = () => (++calls === 1 ? { outcome: { outcome: "selected", optionId: "no" } } : { outcome: { outcome: "selected", optionId: "yes" } })
      const { run } = await arm(handler, undefined, async () => true)
      expect(await run(req("edit", "Write"))).toMatchObject({ outcome: { optionId: "no" } })
      expect(calls).toBe(1)
    })

    it("a rule speaks and the handler approves: the request is held, the handler was consulted once and is not asked again", async () => {
      const handler = vi.fn(async () => ({ outcome: { outcome: "selected" as const, optionId: "yes" } }))
      const { run } = await arm(handler, undefined, async () => true)
      expect(await run(req("edit", "Write"))).toBe("held")
      expect(handler).toHaveBeenCalledOnce()
    })

    it("a look that fails is a rule that speaks: the handler is consulted once, a refusal stands", async () => {
      const handler = vi.fn(planModePermissionHandler)
      const { run } = await arm(handler, "plan", async () => { throw new Error("boom") })
      expect(await run(req("edit", "Write"))).toMatchObject({ outcome: { optionId: "no" } })
      expect(handler).toHaveBeenCalledOnce()
    })
  })
})
