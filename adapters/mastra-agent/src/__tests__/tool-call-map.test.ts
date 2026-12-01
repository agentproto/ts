import type { AgentControllerEvent } from "@mastra/core/agent-controller"
import { describe, expect, it } from "vitest"
import { createEventMapper, toolCallTitle, toolKindFor } from "../tool-call-map.js"

type StartedMessage = Extract<AgentControllerEvent, { type: "message_start" }>["message"]

/** A minimal `MastraDBMessage` for `message_start` events. */
function message(id: string, parts: unknown[], role = "assistant"): StartedMessage {
  return {
    id,
    role,
    createdAt: new Date(0),
    content: { format: 2, parts },
  } as StartedMessage
}

const start = (id: string, parts: unknown[] = [], role = "assistant"): AgentControllerEvent => ({
  type: "message_start",
  message: message(id, parts, role),
})

const textDelta = (id: string, delta: string): AgentControllerEvent => ({
  type: "message_update",
  id,
  event: { type: "text-delta", delta },
})

describe("toolKindFor", () => {
  it("maps the workspace toolset to ACP kinds", () => {
    expect(toolKindFor("read_file")).toBe("read")
    expect(toolKindFor("list_dir")).toBe("read")
    expect(toolKindFor("write_file")).toBe("edit")
    expect(toolKindFor("edit_file")).toBe("edit")
    expect(toolKindFor("run_command")).toBe("execute")
  })
  it("falls back to 'other' for unknown tools", () => {
    expect(toolKindFor("search_web")).toBe("other")
  })
})

describe("toolCallTitle", () => {
  it("appends a command hint", () => {
    expect(toolCallTitle("run_command", { command: "ls -la" })).toBe(
      "run_command: ls -la",
    )
  })
  it("appends a path hint", () => {
    expect(toolCallTitle("read_file", { path: "src/index.ts" })).toBe(
      "read_file: src/index.ts",
    )
  })
  it("returns the bare name when no hint is present", () => {
    expect(toolCallTitle("list_dir", {})).toBe("list_dir")
    expect(toolCallTitle("list_dir", undefined)).toBe("list_dir")
  })
})

describe("createEventMapper: message text deltas (@mastra/core 1.86 id-addressed protocol)", () => {
  const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })

  it("relays each text-delta of an assistant message as an agent_message_chunk", () => {
    const map = createEventMapper()
    expect(map(start("m1", [{ type: "text", text: "" }]))).toBeNull()
    expect(map(textDelta("m1", "hel"))).toEqual(chunk("hel"))
    expect(map(textDelta("m1", "lo"))).toEqual(chunk("lo"))
    expect(map({ type: "message_end", id: "m1" })).toBeNull()
  })

  it("relays text an assistant message already carries at message_start", () => {
    const map = createEventMapper()
    expect(map(start("m1", [{ type: "text", text: "already" }]))).toEqual(chunk("already"))
  })

  it("drops an empty delta, a reasoning delta and a re-sent part (it would duplicate the text)", () => {
    const map = createEventMapper()
    map(start("m1"))
    expect(map(textDelta("m1", ""))).toBeNull()
    expect(map({ type: "message_update", id: "m1", event: { type: "reasoning-delta", index: 0, delta: "hmm" } })).toBeNull()
    expect(
      map({
        type: "message_update",
        id: "m1",
        event: { type: "part", index: 0, part: { type: "text", text: "hello" } } as never,
      }),
    ).toBeNull()
  })

  it("tracks each message id independently", () => {
    const map = createEventMapper()
    map(start("m1"))
    map(start("m2"))
    expect(map(textDelta("m1", "one"))).toEqual(chunk("one"))
    expect(map(textDelta("m2", "two"))).toEqual(chunk("two"))
  })

  it("ignores deltas of non-assistant or unknown messages", () => {
    const map = createEventMapper()
    expect(map(start("u1", [{ type: "text", text: "user text" }], "user"))).toBeNull()
    expect(map(textDelta("u1", "user text"))).toBeNull()
    expect(map(textDelta("never-started", "x"))).toBeNull()
  })
})

describe("createEventMapper — tool events", () => {
  it("maps tool_start to a tool_call with kind/title/status/rawInput", () => {
    const map = createEventMapper()
    expect(
      map({
        type: "tool_start",
        toolCallId: "tc1",
        toolName: "run_command",
        args: { command: "echo hi" },
      }),
    ).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "tc1",
      title: "run_command: echo hi",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "echo hi" },
    })
  })

  it("maps a successful tool_end to a completed tool_call_update", () => {
    const map = createEventMapper()
    expect(
      map({
        type: "tool_end",
        toolCallId: "tc1",
        result: { stdout: "hi" },
        isError: false,
      }),
    ).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      status: "completed",
      rawOutput: { stdout: "hi" },
    })
  })

  it("maps a failed tool_end to a failed tool_call_update carrying the error message", () => {
    const map = createEventMapper()
    expect(
      map({
        type: "tool_end",
        toolCallId: "tc1",
        result: new Error("tool 'command_execute' is declared in AGENT.md but not wired"),
        isError: true,
      }),
    ).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      status: "failed",
      rawOutput: { error: "tool 'command_execute' is declared in AGENT.md but not wired" },
    })
  })

  it("stringifies a non-Error failed tool_end result", () => {
    const map = createEventMapper()
    expect(
      map({ type: "tool_end", toolCallId: "tc1", result: "plain string error", isError: true }),
    ).toMatchObject({ rawOutput: { error: "plain string error" } })
    expect(
      map({ type: "tool_end", toolCallId: "tc1", result: { code: "ENOENT" }, isError: true }),
    ).toMatchObject({ rawOutput: { error: '{"code":"ENOENT"}' } })
  })

  it("drops tool events missing a toolCallId", () => {
    const map = createEventMapper()
    expect(
      map({ type: "tool_start", toolCallId: "", toolName: "x", args: {} }),
    ).toBeNull()
    expect(
      map({ type: "tool_end", toolCallId: "", result: null, isError: false }),
    ).toBeNull()
  })
})

describe("createEventMapper — events with no ACP surface", () => {
  it("returns null for lifecycle/progress events", () => {
    const map = createEventMapper()
    const ignored: AgentControllerEvent[] = [
      { type: "agent_start" },
      { type: "agent_end", reason: "complete" },
      start("m1"),
      { type: "message_end", id: "m1" },
      { type: "tool_update", toolCallId: "tc1", partialResult: "..." },
      { type: "tool_input_delta", toolCallId: "tc1", argsTextDelta: "{" },
      { type: "usage_update", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
      { type: "info", message: "hello" },
      { type: "error", error: new Error("boom") },
    ]
    for (const event of ignored) expect(map(event)).toBeNull()
  })
})
