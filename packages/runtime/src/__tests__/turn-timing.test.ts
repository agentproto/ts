import { expect, it } from "vitest"
import { createTurnTiming } from "../sessions/turn-timing.js"

it("pairs usage deltas with stream spans and the union of tool intervals", () => {
  const turn = createTurnTiming(0, { tokensOut: 10, reasoningTokens: 2 })
  turn.observe({ kind: "thought", text: "first" }, 5)
  turn.observe({ kind: "thought", text: "second" }, 10)
  turn.observe({ kind: "tool-call", toolCallId: "a" }, 15)
  turn.observe({ kind: "tool-call", toolCallId: "a", isUpdate: true }, 25)
  turn.observe({ kind: "tool-call", toolCallId: "b" }, 30)
  turn.observe({ kind: "tool-result", toolCallId: "a" }, 40)
  turn.observe({ kind: "text-delta", text: "first" }, 50)
  turn.observe({ kind: "text-delta", text: "second" }, 60)
  turn.observe({ kind: "turn-end" }, 65)
  expect(turn.finish(100)).toEqual({
    turnWallMs: 65, toolWallMs: 25, genWallMs: 40, reasoningWallMs: 5, textWallMs: 10,
  })
  const usage = { tokensOut: 30, reasoningTokens: 7 }
  turn.accumulate(usage, 100, true)
  expect(usage).toMatchObject({
    genWallMs: 40, genWallTokens: 20,
    reasoningWallMs: 5, reasoningWallTokens: 5,
    textWallMs: 10, textWallTokens: 15,
  })
})

it("leaves counters absent when cumulative usage is missing", () => {
  const usage = {}
  createTurnTiming(0, {}).accumulate(usage, 100)
  expect(usage).toEqual({})
})

it("ends a span when the stream switches between text and reasoning", () => {
  const turn = createTurnTiming(0, {})
  for (const [at, kind] of [[5, "text-delta"], [10, "text-delta"], [12, "thought"], [20, "thought"], [25, "text-delta"], [30, "text-delta"]] as const) {
    turn.observe({ kind, text: "chunk" }, at)
  }
  expect(turn.finish(30)).toMatchObject({ textWallMs: 10, reasoningWallMs: 8 })
})

it("tracks a tool first seen as an enrichment", () => {
  const turn = createTurnTiming(0, {})
  turn.observe({ kind: "tool-call", toolCallId: "late", isUpdate: true }, 10)
  turn.observe({ kind: "tool-result", toolCallId: "late" }, 25)
  expect(turn.finish(30)).toMatchObject({ toolWallMs: 15, genWallMs: 15 })
})
