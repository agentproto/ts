/**
 * In `auto` mode, Claude Code raises a permission request once its own classifier
 * has refused three calls in a row. The daemon answers it "no": a yes would undo
 * the refusal. The agent side here is hand-written JSON-RPC over the child's stdio,
 * so the arm and the ACP client are both the real ones.
 */

import { describe, it, expect } from "vitest"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import type { StreamEvent } from "../../types.js"
import { createAcpProtocolArm, planModePermissionHandler, type AcpProtocolOptions } from "../acp-client.js"

const SESSION_ID = "sess-auto"

const OPTIONS = [
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "allow", name: "Allow once", kind: "allow_once" },
  // Neither first, last nor tellingly named: only `kind` identifies it.
  { optionId: "opt-3", name: "Yes", kind: "reject_once" },
  { optionId: "opt-4", name: "No", kind: "reject_always" },
]

type Frame = { id?: unknown; method?: string; result?: unknown }

async function startSession(
  modeAtStart: string | undefined,
  options: Partial<AcpProtocolOptions> = { clientInfo: { name: "claude-code" } },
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
  await arm.connect({ cwd: "/work", env: {}, abortSignal: new AbortController().signal })

  let nextId = 100
  return {
    arm,
    agentSetsMode: (currentModeId: string) =>
      send({ method: "session/update", params: { sessionId: SESSION_ID, update: { sessionUpdate: "current_mode_update", currentModeId } } }),
    /** Raises a permission request and resolves with the daemon's answer. */
    async ask(offered: ReadonlyArray<object> = OPTIONS, kind = "execute") {
      const id = nextId++
      send({
        id,
        method: "session/request_permission",
        params: { sessionId: SESSION_ID, toolCall: { toolCallId: `tc-${id}`, title: "Bash", kind }, options: offered },
      })
      for (;;) {
        const reply = received.find(f => f.id === id && f.method === undefined)
        if (reply) return reply.result
        await new Promise<void>(resolve => waiters.push(resolve))
      }
    },
  }
}

const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } })
const REFUSED = selected("opt-3")
const APPROVED = selected("allow-always")

describe("claude-code in auto mode: the daemon never says yes on its own", () => {
  it("refuses with the reject_once option in a session that asked for no mode and announces auto", async () => {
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

  it("answers cancelled when no reject_once option is offered", async () => {
    const session = await startSession("auto")
    expect(await session.ask(OPTIONS.filter(o => o.kind !== "reject_once"))).toEqual({ outcome: { outcome: "cancelled" } })
    expect(await session.ask([])).toEqual({ outcome: { outcome: "cancelled" } })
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

async function expectHeldThenApproved(session: Awaited<ReturnType<typeof startSession>>) {
  await session.arm.send("turn-1", { type: "text", text: "go" })
  const events: AsyncIterator<StreamEvent> = session.arm.events()[Symbol.asyncIterator]()
  const answer = session.ask()
  const prompt = (await events.next()).value as Extract<StreamEvent, { kind: "agent-prompt" }>
  expect(prompt.kind).toBe("agent-prompt")
  expect(session.arm.respondPermission!(prompt.toolCallId, { optionId: "allow" })).toBe(true)
  expect(await answer).toEqual(selected("allow"))
}
