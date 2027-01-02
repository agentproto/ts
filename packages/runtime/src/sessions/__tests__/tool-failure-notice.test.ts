import { describe, expect, it, vi } from "vitest"
import type { SessionDescriptor } from "../descriptor.js"
import type { SessionMessage } from "../../messaging/session-message.js"
import {
  classifyToolFailureError,
  createToolFailureNotice,
  toolFailureNoticeText,
  type SessionToolFailureEvent,
} from "../tool-failure-notice.js"

function makeDesc(id: string): SessionDescriptor {
  return { id, label: "t" } as unknown as SessionDescriptor
}

function makeDeps(desc?: SessionDescriptor) {
  const events: SessionToolFailureEvent[] = []
  const messages: SessionMessage[] = []
  const descriptor = desc ?? makeDesc("s1")
  return {
    deps: {
      getDescriptor: (id: string) => (id === descriptor.id ? descriptor : undefined),
      persist: vi.fn(),
      emit: (ev: SessionToolFailureEvent) => events.push(ev),
      sendMessage: vi.fn(async (message: SessionMessage) => {
        messages.push(message)
      }),
    },
    events,
    messages,
    descriptor,
  }
}

describe("classifyToolFailureError", () => {
  it("classifies common error classes", () => {
    expect(classifyToolFailureError("429 rate limit exceeded")).toBe("rate-limit")
    expect(classifyToolFailureError("request timed out")).toBe("timeout")
    expect(classifyToolFailureError("401 unauthorized")).toBe("auth")
    expect(classifyToolFailureError("EACCES permission denied")).toBe("permission")
    expect(classifyToolFailureError("ENOENT no such file")).toBe("not-found")
    expect(classifyToolFailureError("503 service unavailable")).toBe("unavailable")
    expect(classifyToolFailureError("ECONNRESET")).toBe("network")
    expect(classifyToolFailureError("400 invalid argument: name")).toBe("validation")
  })

  it("returns unknown for unclassified errors and ignores non-errors", () => {
    expect(classifyToolFailureError("something weird happened")).toBe("unknown")
    expect(classifyToolFailureError("401 unauthorized", false)).toBe("unknown")
  })
})

describe("toolFailureNoticeText", () => {
  it("includes tool name, count and class but not raw output", () => {
    const text = toolFailureNoticeText("mcp__x__do", 3, "timeout")
    expect(text).toContain('"mcp__x__do"')
    expect(text).toContain("3 times in a row")
    expect(text).toContain("(timeout)")
    expect(text).not.toContain("secret")
  })
})

describe("createToolFailureNotice", () => {
  it("emits one streak notice at threshold for the same tool and error class", async () => {
    const { deps, events, messages, descriptor } = makeDeps()
    const notice = createToolFailureNotice({ enabled: true, threshold: 3 }, deps)

    notice.noteToolCall("s1", "c1", "read_file")
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "429 rate limit" })
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "429 too many requests" })

    expect(events).toHaveLength(0)
    expect(messages).toHaveLength(0)
    expect(descriptor.toolFailureStreak?.count).toBe(2)

    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "rate limited again" })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "session:tool-failure-streak",
      sessionId: "s1",
      tool: "read_file",
      errorClass: "rate-limit",
      count: 3,
      threshold: 3,
      label: "t",
    })
    expect(messages).toHaveLength(1)
    expect(messages[0]?.text).toContain('"read_file"')
    expect(messages[0]?.text).toContain("rate-limit")
    expect(messages[0]?.text).not.toContain("rate limited again")

    // Same streak continues but no second notice.
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "429 rate limit" })
    expect(events).toHaveLength(1)
    expect(messages).toHaveLength(1)
    expect(descriptor.toolFailureStreak?.count).toBe(4)
  })

  it("clears the streak on success of the same tool", async () => {
    const { deps, events, descriptor } = makeDeps()
    const notice = createToolFailureNotice({ enabled: true, threshold: 3 }, deps)

    notice.noteToolCall("s1", "c1", "read_file")
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "timeout" })
    expect(descriptor.toolFailureStreak?.count).toBe(1)

    await notice.observeToolResult("s1", { toolCallId: "c1", isError: false, result: "ok" })
    expect(descriptor.toolFailureStreak).toBeUndefined()
    expect(events).toEqual([
      expect.objectContaining({ type: "session:tool-failure-streak-cleared", sessionId: "s1" }),
    ])
  })

  it("resets when the error class changes", async () => {
    const { deps, events, descriptor } = makeDeps()
    const notice = createToolFailureNotice({ enabled: true, threshold: 3 }, deps)

    notice.noteToolCall("s1", "c1", "read_file")
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "timeout" })
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "timeout again" })
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "401 unauthorized" })

    expect(events).toEqual([
      expect.objectContaining({ type: "session:tool-failure-streak-cleared", sessionId: "s1" }),
    ])
    expect(descriptor.toolFailureStreak).toMatchObject({
      tool: "read_file",
      errorClass: "auth",
      count: 1,
      notified: false,
    })
  })

  it("resets on a new turn and on forget", async () => {
    const { deps, descriptor } = makeDeps()
    const notice = createToolFailureNotice({ enabled: true, threshold: 2 }, deps)

    notice.noteToolCall("s1", "c1", "read_file")
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "timeout" })
    notice.beginTurn("s1")
    expect(descriptor.toolFailureStreak).toBeUndefined()

    notice.noteToolCall("s1", "c2", "read_file")
    await notice.observeToolResult("s1", { toolCallId: "c2", isError: true, result: "timeout" })
    notice.forget("s1")
    expect(descriptor.toolFailureStreak).toBeUndefined()
    expect(notice.size()).toEqual({ streaks: 0, calls: 0 })
  })

  it("does nothing when disabled", async () => {
    const { deps, events, messages, descriptor } = makeDeps()
    const notice = createToolFailureNotice({ enabled: false, threshold: 1 }, deps)

    notice.noteToolCall("s1", "c1", "read_file")
    await notice.observeToolResult("s1", { toolCallId: "c1", isError: true, result: "timeout" })

    expect(events).toHaveLength(0)
    expect(messages).toHaveLength(0)
    expect(descriptor.toolFailureStreak).toBeUndefined()
  })
})
