import { describe, expect, it } from "vitest"
import { checkWrite, jaccard, sharesRun } from "../writes.js"
import { Write } from "../schema.js"

const text = Write.parse({ id: "w", type: "text", frame: "Here is my rule: …", required: true })

describe("write guards", () => {
  it("rejects too short, the frame alone (with or without the ellipsis), and a copy of an example", () => {
    expect(checkWrite(text, "  ok  ")).toEqual({ accepted: false, reason: "too_short" })
    expect(checkWrite(text, "Here is my rule: …")).toEqual({ accepted: false, reason: "equals_frame" })
    expect(checkWrite(text, "here is my rule ...")).toEqual({ accepted: false, reason: "equals_frame" })
    const example = "each person pays the same part of the rent"
    expect(checkWrite(text, "Each person pays the same part of the rent!", { examples: [example] })).toEqual({ accepted: false, reason: "equals_example" })
    expect(checkWrite(text, "I pay what I use and we split the rest", { examples: [example] })).toEqual({ accepted: true })
  })

  it("rejects a text that shares eight consecutive words with the agent's message (T3)", () => {
    const agent = "Maybe you could say that every person pays the same part of the bill at the end"
    expect(checkWrite(text, "I think every person pays the same part of the bill at the end", { agentMessage: agent })).toEqual({ accepted: false, reason: "copy_of_agent" })
    expect(checkWrite(text, "Everyone pays the same amount, whatever they ate", { agentMessage: agent })).toEqual({ accepted: true })
  })

  it("checks values and drawings by kind", () => {
    const values = Write.parse({
      id: "v", type: "values",
      fields: [{ key: "n", label: "N", kind: "number" }, { key: "c", label: "C", kind: "choice", options: ["a", "b"] }],
    })
    expect(checkWrite(values, { n: "3,5", c: "a" })).toEqual({ accepted: true })
    expect(checkWrite(values, { n: "x", c: "a" })).toEqual({ accepted: false, reason: "invalid_value" })
    expect(checkWrite(values, { n: 1, c: "z" })).toEqual({ accepted: false, reason: "invalid_value" })
    const drawing = Write.parse({ id: "d", type: "drawing" })
    expect(checkWrite(drawing, { declared: true, dictation: "a box" })).toEqual({ accepted: true })
    expect(checkWrite(drawing, { declared: false })).toEqual({ accepted: false, reason: "invalid_value" })
  })

  it("helpers", () => {
    expect(jaccard("a b c", "a b c")).toBe(1)
    expect(jaccard("a b", "c d")).toBe(0)
    expect(sharesRun("one two three four five six seven eight nine", "x one two three four five six seven eight", 8)).toBe(true)
  })
})
