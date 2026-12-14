import { describe, expect, it } from "vitest"
import {
  agentPromptQuestionKind,
  applyRelayedBoxLine,
  asAgentPromptQuestion,
  classifyBlockedOn,
  isAbortError,
  isBackgroundToolCallArguments,
  isTurnOutputEvent,
  NO_OUTPUT_STALL_TURN_ERROR,
  normalizeAgentPromptOptions,
  normalizePermissionOptions,
  selectPermissionOptionId,
} from "../sessions/stream-event.js"
import * as sessions from "../sessions/sessions.js"

describe("session-stream-event", () => {
  it("is re-exported from sessions.ts unchanged", () => {
    expect(sessions.NO_OUTPUT_STALL_TURN_ERROR).toBe(NO_OUTPUT_STALL_TURN_ERROR)
    expect(NO_OUTPUT_STALL_TURN_ERROR).toBe("no output since prompt — provider retrying?")
  })

  it("isBackgroundToolCallArguments only accepts run_in_background: true", () => {
    expect(isBackgroundToolCallArguments({ run_in_background: true })).toBe(true)
    expect(isBackgroundToolCallArguments({ run_in_background: "true" })).toBe(false)
    expect(isBackgroundToolCallArguments({})).toBe(false)
    expect(isBackgroundToolCallArguments(null)).toBe(false)
    expect(isBackgroundToolCallArguments("run_in_background")).toBe(false)
  })

  it("isTurnOutputEvent counts real output and ignores control-plane events", () => {
    expect(isTurnOutputEvent({ kind: "text-delta", text: "hi" })).toBe(true)
    expect(isTurnOutputEvent({ kind: "text-delta", text: "   " })).toBe(false)
    expect(isTurnOutputEvent({ kind: "text-delta" })).toBe(false)
    for (const kind of ["thought", "tool-call", "tool-result", "plan", "usage_update", "background-task", "agent-prompt"]) {
      expect(isTurnOutputEvent({ kind })).toBe(true)
    }
    expect(isTurnOutputEvent({ kind: "available-commands" })).toBe(false)
    expect(isTurnOutputEvent({ kind: "turn-end" })).toBe(false)
  })

  describe("applyRelayedBoxLine", () => {
    it("tracks a relayed tool line until its result", () => {
      const rt: { activeToolCalls?: Map<string, string>; relayToolSeq?: number } = {}
      applyRelayedBoxLine(rt, "\x1b[36m[tool] Bash npm test\x1b[0m")
      expect(rt.relayToolSeq).toBe(1)
      expect([...rt.activeToolCalls!.entries()]).toEqual([["relay:1", "Bash"]])
      applyRelayedBoxLine(rt, "\x1b[36m[tool] Read file\x1b[0m")
      expect([...rt.activeToolCalls!.keys()]).toEqual(["relay:1", "relay:2"])
      applyRelayedBoxLine(rt, "\x1b[2m[tool-result] ok\x1b[0m")
      expect([...rt.activeToolCalls!.keys()]).toEqual(["relay:1"])
      applyRelayedBoxLine(rt, "\x1b[31m[tool-error] boom\x1b[0m")
      expect(rt.activeToolCalls!.size).toBe(0)
    })

    it("names an empty tool line 'unknown'", () => {
      const rt: { activeToolCalls?: Map<string, string>; relayToolSeq?: number } = {}
      applyRelayedBoxLine(rt, "\x1b[36m[tool]  \x1b[0m")
      expect(rt.activeToolCalls!.get("relay:1")).toBe("unknown")
    })

    it("a result with no open calls is a no-op", () => {
      const rt: { activeToolCalls?: Map<string, string>; relayToolSeq?: number } = {}
      applyRelayedBoxLine(rt, "\x1b[2m[tool-result] ok\x1b[0m")
      expect(rt.activeToolCalls).toBeUndefined()
    })

    it("plain assistant text or a thought closes open calls; other bracketed lines don't", () => {
      const rt = { activeToolCalls: new Map([["relay:1", "Bash"]]), relayToolSeq: 1 }
      applyRelayedBoxLine(rt, "[tool] not an ANSI line")
      expect(rt.activeToolCalls.size).toBe(1)
      applyRelayedBoxLine(rt, "\x1b[33msomething coloured\x1b[0m")
      expect(rt.activeToolCalls.size).toBe(1)
      applyRelayedBoxLine(rt, "Here is the answer")
      expect(rt.activeToolCalls.size).toBe(0)
      rt.activeToolCalls.set("relay:2", "Read")
      applyRelayedBoxLine(rt, "\x1b[2m[thought] hmm\x1b[0m")
      expect(rt.activeToolCalls.size).toBe(0)
    })
  })

  it("normalizeAgentPromptOptions narrows strings and labelled objects", () => {
    expect(normalizeAgentPromptOptions("x")).toBeUndefined()
    expect(normalizeAgentPromptOptions([])).toBeUndefined()
    expect(normalizeAgentPromptOptions([1, null, {}])).toBeUndefined()
    expect(
      normalizeAgentPromptOptions([
        "Yes",
        { label: "L", name: "N" },
        { name: "N" },
        { id: "I" },
        { optionId: "O" },
        { label: 3 },
      ]),
    ).toEqual(["Yes", "L", "N", "I", "O"])
  })

  it("normalizePermissionOptions keeps only entries with a string optionId", () => {
    expect(normalizePermissionOptions(undefined)).toEqual([])
    expect(
      normalizePermissionOptions([
        { optionId: "a", name: "Allow", kind: "allow_once" },
        { optionId: "b", name: 1, kind: null },
        { name: "no id" },
        null,
        "str",
      ]),
    ).toEqual([{ optionId: "a", name: "Allow", kind: "allow_once" }, { optionId: "b" }])
  })

  it("agentPromptQuestionKind classifies on structured fields", () => {
    expect(agentPromptQuestionKind({ kind: "agent-prompt", request: "question", toolName: "Bash" })).toBe("harness")
    expect(agentPromptQuestionKind({ kind: "agent-prompt", toolName: "Bash" })).toBe("permission")
    expect(agentPromptQuestionKind({ kind: "agent-prompt", request: "tool-permission" })).toBe("permission")
    expect(agentPromptQuestionKind({ kind: "agent-prompt", request: "plan-approval" })).toBe("permission")
    expect(
      agentPromptQuestionKind({ kind: "agent-prompt", options: [{ optionId: "x", kind: "reject_once" }] }),
    ).toBe("permission")
    expect(agentPromptQuestionKind({ kind: "agent-prompt", options: [{ optionId: "x", kind: "other" }] })).toBe(
      "harness",
    )
    expect(agentPromptQuestionKind({ kind: "agent-prompt" })).toBe("harness")
  })

  it("asAgentPromptQuestion requires a string prompt and drops non-array fields", () => {
    expect(asAgentPromptQuestion(null)).toBeUndefined()
    expect(asAgentPromptQuestion({})).toBeUndefined()
    expect(asAgentPromptQuestion({ prompt: 1 })).toBeUndefined()
    const q = { prompt: "Pick", fields: [] }
    expect(asAgentPromptQuestion(q)).toBe(q)
    expect(asAgentPromptQuestion({ prompt: "Pick", fields: "bad", extra: 1 })).toEqual({ prompt: "Pick", extra: 1 })
  })

  describe("selectPermissionOptionId", () => {
    const opts = [
      { optionId: "once", kind: "allow_once" },
      { optionId: "always", kind: "allow_always" },
      { optionId: "no", kind: "reject_once" },
    ]
    it("honours an explicit offered optionId and rejects an unknown one", () => {
      expect(selectPermissionOptionId(opts, { decision: "deny", optionId: "always" })).toEqual({ optionId: "always" })
      expect(selectPermissionOptionId(opts, { decision: "approve", optionId: "nope" })).toBeNull()
    })
    it("approve picks allow_once, or allow_always for scope always", () => {
      expect(selectPermissionOptionId(opts, { decision: "approve" })).toEqual({ optionId: "once" })
      expect(selectPermissionOptionId(opts, { decision: "approve", scope: "always" })).toEqual({ optionId: "always" })
    })
    it("approve falls back to any allow-ish, then any non-reject option, else null", () => {
      expect(selectPermissionOptionId([{ optionId: "a", kind: "allow_x" }], { decision: "approve" })).toEqual({
        optionId: "a",
      })
      expect(
        selectPermissionOptionId([{ optionId: "r", kind: "reject_once" }, { optionId: "p" }], { decision: "approve" }),
      ).toEqual({ optionId: "p" })
      expect(selectPermissionOptionId([{ optionId: "r", kind: "reject_once" }], { decision: "approve" })).toBeNull()
    })
    it("deny picks a reject or deny option, else cancels", () => {
      expect(selectPermissionOptionId(opts, { decision: "deny" })).toEqual({ optionId: "no" })
      expect(selectPermissionOptionId([{ optionId: "r2", kind: "reject_always" }], { decision: "deny" })).toEqual({
        optionId: "r2",
      })
      expect(selectPermissionOptionId([{ optionId: "d", kind: "deny" }], { decision: "deny" })).toEqual({
        optionId: "d",
      })
      expect(selectPermissionOptionId([{ optionId: "once", kind: "allow_once" }], { decision: "deny" })).toEqual({
        cancelled: true,
      })
    })
  })

  it("classifyBlockedOn recognises subagent, inbox and command tools", () => {
    expect(classifyBlockedOn(undefined)).toBeUndefined()
    expect(classifyBlockedOn("agent_start")).toBe("subagent")
    expect(classifyBlockedOn("inbox_wait")).toBe("inbox")
    expect(classifyBlockedOn("mcp__agentproto__inbox_wait")).toBe("inbox")
    expect(classifyBlockedOn("Bash")).toBe("command")
    expect(classifyBlockedOn("command_execute")).toBe("command")
    expect(classifyBlockedOn("terminal_start")).toBe("command")
    expect(classifyBlockedOn("Read")).toBeUndefined()
  })

  it("isAbortError matches AbortError by name or ABORT_ERR by code", () => {
    const named = new Error("x")
    named.name = "AbortError"
    expect(isAbortError(named)).toBe(true)
    expect(isAbortError({ code: "ABORT_ERR" })).toBe(true)
    expect(isAbortError(new Error("x"))).toBe(false)
    expect(isAbortError(null)).toBe(false)
    expect(isAbortError("AbortError")).toBe(false)
  })
})
