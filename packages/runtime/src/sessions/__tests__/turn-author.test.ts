import { describe, expect, it } from "vitest"
import { isHumanMessage, isHumanPromptSource, isHumanQueuedPrompt, turnAuthorOf } from "../turn-author.js"

describe("isHumanPromptSource", () => {
  it("treats a source-less prompt, the operator surfaces and the person channels as human", () => {
    for (const source of [undefined, "user", "http:chat", "telegram", "whatsapp", "slack"]) {
      expect(isHumanPromptSource(source)).toBe(true)
    }
  })

  it("refuses every session, child and daemon source", () => {
    for (const source of ["agent:sess_1", "child:sess_1", "tool-job:j1", "cron", "session-follow", "sentinel", "daemon:x", "runtime:auto-compact"]) {
      expect(isHumanPromptSource(source)).toBe(false)
    }
  })

  it("does not read an unknown source as a person", () => {
    expect(isHumanPromptSource("some-webhook")).toBe(false)
  })
})

describe("isHumanQueuedPrompt", () => {
  it("reads a typed envelope by its sender relation", () => {
    expect(isHumanQueuedPrompt({ envelope: { from: { relation: "human" } } })).toBe(true)
    expect(isHumanQueuedPrompt({ envelope: { from: { relation: "child" } } })).toBe(false)
    expect(isHumanQueuedPrompt({ envelope: { from: { relation: "system" } } })).toBe(false)
  })

  it("reads a plain prompt by its source (and its sender envelope when it has one)", () => {
    expect(isHumanQueuedPrompt({})).toBe(true)
    expect(isHumanQueuedPrompt({ source: "user" })).toBe(true)
    expect(isHumanQueuedPrompt({ source: "agent:boss" })).toBe(false)
    expect(isHumanQueuedPrompt({ source: "child:sess_kid" })).toBe(false)
    expect(isHumanQueuedPrompt({ promptEnvelope: { from: { relation: "human" } } })).toBe(true)
    expect(isHumanQueuedPrompt({ promptEnvelope: { from: { relation: "parent" } }, source: "agent:boss" })).toBe(false)
  })
})

describe("turnAuthorOf", () => {
  it("a source-less, message-free turn is the human's", () => {
    expect(turnAuthorOf(undefined, false, false)).toBe("human")
    expect(turnAuthorOf({}, false, false)).toBe("human")
    expect(turnAuthorOf({ promptSource: "user" }, false, false)).toBe("human")
    expect(turnAuthorOf({ promptSource: "telegram" }, false, false)).toBe("human")
  })

  it("a turn opened by a session, a child or the daemon is not the human's", () => {
    expect(turnAuthorOf({ promptSource: "agent:boss" }, false, false)).toBe("other")
    expect(turnAuthorOf({ promptSource: "child:sess_kid" }, false, false)).toBe("other")
    expect(turnAuthorOf({ promptSource: "cron" }, false, false)).toBe("other")
  })

  it("a typed-message turn is the human's only when a human sent one of its messages", () => {
    expect(turnAuthorOf({ messages: [{ from: { relation: "human" } }], promptSource: "agent:x" }, true, false)).toBe("human")
    expect(turnAuthorOf({ messages: [{ from: { relation: "child" } }] }, true, false)).toBe("other")
    expect(turnAuthorOf({ messages: [{ from: { relation: "system" } }] }, true, false)).toBe("other")
  })

  it("a queue batch follows its human flag and any human message in it", () => {
    expect(turnAuthorOf({ queueBatch: { human: true, envelopes: [] } }, false, false)).toBe("human")
    expect(turnAuthorOf({ queueBatch: { human: false, envelopes: [] }, promptSource: "agent:boss" }, false, false)).toBe("other")
    expect(
      turnAuthorOf({ queueBatch: { human: false, envelopes: [{ from: { relation: "human" } }] } }, true, false),
    ).toBe("human")
  })

  it("a re-attached sandbox turn is never classified as the human's", () => {
    expect(turnAuthorOf({ reattach: true }, false, true)).toBe("other")
  })
})

describe("isHumanMessage", () => {
  it("is true for the human relation only", () => {
    expect(isHumanMessage({ from: { relation: "human" } })).toBe(true)
    for (const relation of ["child", "parent", "sibling", "granted", "system", "unknown"]) {
      expect(isHumanMessage({ from: { relation } })).toBe(false)
    }
  })
})
