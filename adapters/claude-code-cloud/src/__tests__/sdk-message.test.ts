import { describe, expect, it } from "vitest"

import { parseSdkMessage } from "../sdk-message.js"
import { resultEventUpdates } from "../acp-server.js"

describe("parseSdkMessage", () => {
  it("accepts an assistant message", () => {
    const msg = { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }
    expect(parseSdkMessage(msg)).not.toBeNull()
  })

  it("rejects payloads without the SDK envelope", () => {
    expect(parseSdkMessage(null)).toBeNull()
    expect(parseSdkMessage("x")).toBeNull()
    expect(parseSdkMessage({ type: "assistant" })).toBeNull()
    expect(parseSdkMessage({ type: "assistant", message: { content: 3 } })).toBeNull()
    expect(parseSdkMessage({ type: "unknown" })).toBeNull()
  })

  it("does not throw on a malformed result payload", () => {
    expect(resultEventUpdates({ usage: "bad", modelUsage: 4 })).toEqual([])
  })
})
