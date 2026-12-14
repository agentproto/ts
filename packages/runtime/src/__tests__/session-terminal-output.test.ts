import { describe, expect, it } from "vitest"
import {
  applyBracketedPasteWrap,
  deriveHeuristicQuestion,
  hasVisiblePaint,
  scanBracketedPaste,
  shouldWrapBracketedPaste,
  stripAnsiCodes,
  wrapBracketedPaste,
} from "../sessions/terminal-output.js"
import * as sessions from "../sessions/sessions.js"

describe("session-terminal-output", () => {
  it("is re-exported from sessions.ts unchanged", () => {
    expect(sessions.scanBracketedPaste).toBe(scanBracketedPaste)
    expect(sessions.shouldWrapBracketedPaste).toBe(shouldWrapBracketedPaste)
    expect(sessions.hasVisiblePaint).toBe(hasVisiblePaint)
    expect(sessions.wrapBracketedPaste).toBe(wrapBracketedPaste)
    expect(sessions.applyBracketedPasteWrap).toBe(applyBracketedPasteWrap)
  })

  describe("scanBracketedPaste", () => {
    it("last sequence wins", () => {
      const s = scanBracketedPaste({ mode: "unknown", carry: "" }, Buffer.from("a\x1b[?2004hb\x1b[?2004lc\x1b[?2004h"))
      expect(s).toEqual({ mode: "on", carry: "" })
    })
    it("carries a split sequence across chunks", () => {
      const first = scanBracketedPaste({ mode: "off", carry: "" }, Buffer.from("text\x1b[?20"))
      expect(first).toEqual({ mode: "off", carry: "\x1b[?20" })
      expect(scanBracketedPaste(first, Buffer.from("04h"))).toEqual({ mode: "on", carry: "" })
    })
    it("drops an unrelated trailing escape", () => {
      expect(scanBracketedPaste({ mode: "on", carry: "" }, Buffer.from("x\x1b[31"))).toEqual({ mode: "on", carry: "" })
    })
  })

  it("wraps multi-line text only when mode is on", () => {
    expect(shouldWrapBracketedPaste("on", "a\nb")).toBe(true)
    expect(shouldWrapBracketedPaste("on", "a")).toBe(false)
    expect(shouldWrapBracketedPaste("off", "a\nb")).toBe(false)
    expect(shouldWrapBracketedPaste("unknown", "a\nb")).toBe(false)
    expect(wrapBracketedPaste("x")).toBe("\x1b[200~x\x1b[201~")
    const registry = { getBracketedPasteMode: (id: string) => (id === "on" ? ("on" as const) : ("off" as const)) }
    expect(applyBracketedPasteWrap(registry, "on", "a\nb")).toBe("\x1b[200~a\nb\x1b[201~")
    expect(applyBracketedPasteWrap(registry, "off", "a\nb")).toBe("a\nb")
  })

  it("hasVisiblePaint ignores escape-only chunks", () => {
    expect(hasVisiblePaint("\x1b]0;12:00\x07")).toBe(false)
    expect(hasVisiblePaint("\x1b[2J\x1b[H\x1b[?25l")).toBe(false)
    expect(hasVisiblePaint("\x1b(B\x1b=  \r\n")).toBe(false)
    expect(hasVisiblePaint("\x1b[32m✓\x1b[0m")).toBe(true)
    expect(hasVisiblePaint("x")).toBe(true)
  })

  it("stripAnsiCodes removes CSI sequences only", () => {
    expect(stripAnsiCodes("\x1b[2m[tool]\x1b[0m done\x1b[?25h")).toBe("[tool] done")
    expect(stripAnsiCodes("\x1b]0;title\x07x")).toBe("\x1b]0;title\x07x")
  })

  describe("deriveHeuristicQuestion", () => {
    it("finds a trailing question with its options", () => {
      expect(
        deriveHeuristicQuestion(["intro", "\x1b[1mProceed with the deploy?\x1b[0m", "1. yes", "2) no", "- later", ""]),
      ).toEqual({ text: "Proceed with the deploy?", options: ["yes", "no", "later"], source: "heuristic", kind: "harness" })
    })
    it("accepts a bare question and skips synthetic lines", () => {
      expect(deriveHeuristicQuestion(["Continue?", "[awaiting input]", "── turn ──"])).toEqual({
        text: "Continue?",
        source: "heuristic",
        kind: "harness",
      })
    })
    it("returns undefined without a question line", () => {
      expect(deriveHeuristicQuestion([])).toBeUndefined()
      expect(deriveHeuristicQuestion(["All done."])).toBeUndefined()
      expect(deriveHeuristicQuestion(["a) one", "b) two"])).toBeUndefined()
    })
    it("collects at most six option lines", () => {
      const lines = ["Pick?", ...Array.from({ length: 7 }, (_, i) => `${i + 1}. opt${i + 1}`)]
      expect(deriveHeuristicQuestion(lines)).toBeUndefined()
      expect(deriveHeuristicQuestion(lines.slice(0, 7))?.options).toHaveLength(6)
    })
  })
})
