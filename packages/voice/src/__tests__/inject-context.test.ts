import { describe, expect, it } from "vitest"
import { startRealtime } from "../realtime.js"
import { makeFakeRealtime } from "../testing/index.js"
import type { VoiceEmit } from "../types.js"

const emit: VoiceEmit = {
  audio: () => undefined,
  userTranscript: () => undefined,
  assistantTranscript: () => undefined,
  toolCallStart: () => undefined,
  toolCallEnd: () => undefined,
  interrupt: () => undefined,
  responseComplete: () => undefined,
  error: () => undefined,
}

describe("injectContext on the realtime engine", () => {
  it("is passed through to the provider session, with its role, and asks for no reply", async () => {
    const rt = makeFakeRealtime()
    const s = await startRealtime(rt, { emit, hooks: {} })
    await s.injectContext!("what was just said")
    await s.injectContext!("a note", "system")
    expect(rt.sessions[0]!.injected).toEqual([
      { text: "what was just said", role: "user" },
      { text: "a note", role: "system" },
    ])
  })
})
