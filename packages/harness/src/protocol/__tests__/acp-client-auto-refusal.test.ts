/**
 * In `auto` mode, Claude Code raises a permission request once its own classifier
 * has refused three calls in a row. The daemon answers it "no": a yes would undo
 * the refusal. The agent side here is hand-written JSON-RPC over the child's stdio,
 * so the arm and the ACP client are both the real ones.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import type { StreamEvent } from "../../types.js"
import { createAcpProtocolArm, planModePermissionHandler, type AcpProtocolOptions } from "../acp-client.js"

const SESSION_ID = "sess-auto"

const OPTIONS = [
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "allow", name: "Allow once", kind: "allow_once" },
  { optionId: "opt-3", name: "Yes", kind: "reject_once" },
  { optionId: "opt-4", name: "No", kind: "reject_always" },
]

type Frame = { id?: unknown; method?: string; result?: unknown; error?: unknown }

async function startSession(
  modeAtStart: string | undefined,
  options: Partial<AcpProtocolOptions> = { clientInfo: { name: "claude-code" } },
  /** The `ask` lines the daemon sends with the session. */
  lines?: string[],
) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const received: Frame[] = []
  const waiters: Array<() => void> = []
  const send = (frame: Record<string, unknown>) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`)
  const answers: Record<string, unknown> = {
    initialize: { protocolVersion: 1, agentCapabilities: {} },
    "session/new": {
      sessionId: SESSION_ID,
      ...(modeAtStart ? { modes: { currentModeId: modeAtStart, availableModes: [{ id: modeAtStart, name: modeAtStart }] } } : {}),
    },
    "session/set_mode": {},
  }
  let buffer = ""
  stdin.on("data", chunk => {
    buffer += String(chunk)
    const lines = buffer.split("\n")
    buffer = lines.pop()!
    for (const line of lines) {
      const frame = JSON.parse(line) as Frame
      received.push(frame)
      for (const wake of waiters.splice(0)) wake()
      const result = frame.method ? answers[frame.method] : undefined
      if (result !== undefined) send({ id: frame.id, result })
    }
  })

  const arm = createAcpProtocolArm({ child: { stdin, stdout } as unknown as ChildProcess, cwd: "/work", ...options })
  await arm.connect({
    cwd: "/work",
    env: {},
    abortSignal: new AbortController().signal,
    ...(lines ? { nativeSettings: { permissions: { ask: lines } } } : {}),
  })

  let nextId = 100
  return {
    arm,
    received,
    agentSetsMode: (currentModeId: string) =>
      send({ method: "session/update", params: { sessionId: SESSION_ID, update: { sessionUpdate: "current_mode_update", currentModeId } } }),
    /** Raises a permission request and resolves with the daemon's answer. */
    async ask(offered: ReadonlyArray<object> = OPTIONS, kind = "execute", raised: { tool?: string; reason?: string } = {}) {
      const id = nextId++
      // The adapter announces a tool call, with the tool's own name, before it asks about it.
      send({
        method: "session/update",
        params: {
          sessionId: SESSION_ID,
          update: { sessionUpdate: "tool_call", toolCallId: `tc-${id}`, title: "Bash", _meta: { claudeCode: { toolName: raised.tool ?? "Bash" } } },
        },
      })
      send({
        id,
        method: "session/request_permission",
        params: { sessionId: SESSION_ID, toolCall: { toolCallId: `tc-${id}`, title: "Bash", kind },
          options: offered,
          ...(raised.reason !== undefined
            ? { _meta: { jetbrains: { air: { version: 1, permission: { version: 1, title: "x", description: `Reason: ${raised.reason}` } } } } }
            : {}),
        },
      })
      for (;;) {
        const reply = received.find(f => f.id === id && f.method === undefined)
        if (reply) return reply.error ? { error: reply.error } : reply.result
        await new Promise<void>(resolve => waiters.push(resolve))
      }
    },
  }
}

const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } })
const REFUSED = { error: expect.objectContaining({ code: -32603, message: expect.stringContaining("Nobody was asked") }) }
const APPROVED = selected("allow-always")

describe("claude-code in auto mode: the daemon never says yes on its own", () => {
  it("refuses with an error, not with an option, in a session that asked for no mode and announces auto", async () => {
    const session = await startSession("auto")
    expect(await session.ask()).toEqual(REFUSED)
  })

  it("reads the mode when the request comes: a session that switches to auto", async () => {
    const session = await startSession("default")
    expect(await session.ask()).toEqual(APPROVED)
    session.agentSetsMode("auto")
    expect(await session.ask()).toEqual(REFUSED)
  })

  it("reads the mode when the request comes: a session that leaves auto", async () => {
    const session = await startSession("auto")
    expect(await session.ask()).toEqual(REFUSED)
    session.agentSetsMode("acceptEdits")
    expect(await session.ask()).toEqual(APPROVED)
  })

  it("follows a mode the caller sets", async () => {
    const session = await startSession("default")
    await session.arm.setSessionMode!("auto")
    expect(await session.ask()).toEqual(REFUSED)
  })

  it("counts an unknown mode as auto", async () => {
    const session = await startSession("some-future-mode")
    expect(await session.ask()).toEqual(REFUSED)
  })

  it("counts an absent mode as auto", async () => {
    const session = await startSession(undefined)
    expect(await session.ask()).toEqual(REFUSED)
  })

  it("refuses whatever options are offered", async () => {
    const session = await startSession("auto")
    expect(await session.ask([])).toEqual(REFUSED)
  })

  it("refuses a read too in a plan session that was switched to auto", async () => {
    const session = await startSession("plan", { clientInfo: { name: "claude-code" }, onPermissionRequest: planModePermissionHandler })
    expect(await session.ask(OPTIONS, "read")).toEqual(APPROVED)
    session.agentSetsMode("auto")
    expect(await session.ask(OPTIONS, "read")).toEqual(REFUSED)
  })
})

describe("what auto mode does not change", () => {
  it.each(["default", "acceptEdits", "dontAsk", "bypassPermissions"])("claude-code in %s still approves", async mode => {
    const session = await startSession(mode)
    expect(await session.ask()).toEqual(APPROVED)
  })

  it.each(["auto", "build", undefined])("another adapter in mode %s still approves", async mode => {
    const session = await startSession(mode, { clientInfo: { name: "opencode" } })
    expect(await session.ask()).toEqual(APPROVED)
  })

  it("a request a rule speaks about is held, and the rule's yes reaches the agent", async () => {
    const session = await startSession("auto", { clientInfo: { name: "claude-code" }, rulesLook: async () => true })
    await expectHeldThenApproved(session)
  })

  it("a session that holds its requests keeps holding them", async () => {
    const session = await startSession("auto", { clientInfo: { name: "claude-code" }, permissionHold: true })
    await expectHeldThenApproved(session)
  })

  it("a request no rule speaks about is refused when a rules look is installed", async () => {
    const session = await startSession("auto", { clientInfo: { name: "claude-code" }, rulesLook: async () => false })
    expect(await session.ask()).toEqual(REFUSED)
  })
})

describe("what a refusal says and records", () => {
  afterEach(() => vi.restoreAllMocks())

  it("keeps a tool name from the agent to one word of the log line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const session = await startSession("auto")
    await session.ask(OPTIONS, "execute", { tool: "Bash mode=default\nforged" })
    expect(warn.mock.calls[0]!.join(" ")).toContain(" tool=Bash_mode_default_forged session=unknown ")
  })

  const message = (answer: unknown) => (answer as { error: { message: string } }).error.message

  it.each(CLASSIFIER_REASONS)("tells the classifier's hand-over not to be worked around: %s", async reason => {
    const session = await startSession("auto")
    const text = message(await session.ask(OPTIONS, "execute", { reason }))
    expect(text).toContain("this is not a person saying no")
    expect(text).toContain("Do not look for another way")
    expect(text).toContain("report it to your parent session")
    expect(text).not.toContain("absolute paths")
  })

  it.each([UNKNOWN_REASON, undefined])("gives the strict text when the reason is %s", async reason => {
    const session = await startSession("auto")
    const text = message(await session.ask(OPTIONS, "execute", reason === undefined ? {} : { reason }))
    expect(text).toContain("Do not look for another way")
    expect(text).not.toContain("absolute paths")
  })

  it("says for any other check what to do if the action was asked for, and nothing of the check's wording", async () => {
    const session = await startSession("auto")
    const text = message(await session.ask(OPTIONS, "execute", { reason: SAFETY_REASON }))
    expect(text).toContain("this is not a person saying no")
    expect(text).toContain("If this action is the one you were asked to do, use absolute paths and one command per call")
    expect(text).toContain("otherwise report it to your parent session")
    expect(text).not.toContain(SAFETY_REASON)
    expect(text).not.toMatch(/script|redirection/)
  })

  it("logs the cause, the tool and the sessions, and nothing of the call", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const session = await startSession("auto", { clientInfo: { name: "claude-code" }, daemonSessionId: "sess_daemon" })
    await session.ask(OPTIONS, "execute", { reason: "3 actions were blocked. Latest blocked action: rm secret-file" })
    await session.ask(OPTIONS, "execute", { tool: "Write", reason: "/home/someone/secret-file is sensitive" })
    expect(warn.mock.calls.map(c => c.join(" "))).toEqual([
      `[acp] permission refused without asking: cause=classifier tool=Bash session=sess_daemon acpSession=${SESSION_ID} mode=auto`,
      `[acp] permission refused without asking: cause=unrecognised tool=Write session=sess_daemon acpSession=${SESSION_ID} mode=auto`,
    ])
  })
})

async function expectHeldThenApproved(session: Awaited<ReturnType<typeof startSession>>) {
  await session.arm.send("turn-1", { type: "text", text: "go" })
  const events: AsyncIterator<StreamEvent> = session.arm.events()[Symbol.asyncIterator]()
  const answer = session.ask()
  let event: StreamEvent
  do event = (await events.next()).value as StreamEvent
  while (event.kind !== "agent-prompt")
  const prompt = event
  expect(session.arm.respondPermission!(prompt.toolCallId, { optionId: "allow" })).toBe(true)
  expect(await answer).toEqual(selected("allow"))
}

// The reasons as claude-agent-acp 0.119.2 sends them. An `ask` rule, the daemon's or the user's, comes with none,
// or with the reason of a check.
const CLASSIFIER_REASONS = [
  "3 consecutive actions were blocked. Please review the transcript before continuing.\n\nLatest blocked action: nope",
  "20 actions were blocked this session. Please review the transcript before continuing.\n\nLatest blocked action: nope",
  "Auto mode can't check actions in this session, so this one needs your approval",
  "Auto mode's safety check didn't clear this action, so it needs your approval",
  "The conversation is too long for auto mode's check, so this needs your approval. Run /compact to shorten the conversation.",
  "An action was declined earlier, so this one needs your approval too.",
  "An earlier request got no answer, so this one needs your approval. If you allow it, later actions won't need your approval for this reason.",
]
const UNKNOWN_REASON = "A wording no version of the daemon has seen"
const SAFETY_REASON = "A nested command in this command can't be checked before it runs"

describe("claude-code in auto mode, with the daemon's `ask` lines", () => {
  const claude = { clientInfo: { name: "claude-code" }, rulesLook: async () => false }

  // A rule on a field, or on a command that cannot be spelled, asks the whole tool: the daemon made the request.
  it.each([
    ["Bash", "Bash"],
    ["*", "Bash"],
    ["mcp__*", "mcp__srv__send"],
  ])("a request with no reason, under the widened line %s, is still approved", async (line, tool) => {
    const session = await startSession("auto", claude, [line])
    expect(await session.ask(OPTIONS, "execute", { tool })).toEqual(APPROVED)
  })

  it.each([SAFETY_REASON, UNKNOWN_REASON, ""])("a request with a reason is refused even under a widened line: %j", async reason => {
    const session = await startSession("auto", claude, ["Bash"])
    expect(await session.ask(OPTIONS, "execute", { reason })).toEqual(REFUSED)
  })

  it.each(CLASSIFIER_REASONS)("the classifier is refused even under a widened line: %s", async reason => {
    const session = await startSession("auto", claude, ["Bash"])
    expect(await session.ask(OPTIONS, "execute", { reason })).toEqual(REFUSED)
  })

  it("an `ask` of the user's own on a tool no line of ours covers is refused", async () => {
    const session = await startSession("auto", claude, ["Write", "mcp__other__*"])
    expect(await session.ask()).toEqual(REFUSED)
    expect(await session.ask(OPTIONS, "execute", { tool: "mcp__srv__send" })).toEqual(REFUSED)
  })

  it("a line with a command pattern was not widened: a request outside the rule is refused", async () => {
    const session = await startSession("auto", claude, ["Bash(git push *)"])
    expect(await session.ask()).toEqual(REFUSED)
  })

  it("asks the adapter for the reason of its requests", async () => {
    const session = await startSession("auto")
    const init = session.received.find(f => f.method === "initialize") as { params?: { clientCapabilities?: { _meta?: unknown } } }
    expect(init.params?.clientCapabilities?._meta).toMatchObject({ jetbrains: { air: { version: 1 } } })
  })
})
