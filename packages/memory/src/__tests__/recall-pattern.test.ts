import { describe, expect, it } from "vitest"
import { compileRecallPattern, RecallPatternError } from "../index.js"

const matches = (pattern: string, text: string) => compileRecallPattern(pattern).test(text)

/** Patterns that mean the same in a `u` RegExp, checked against it. */
const SAME_AS_REGEXP: [string, string[]][] = [
  ["abc", ["abc", "xxabcx", "ab", ""]],
  ["a.c", ["abc", "a\nc", "a\rc", "a\u2028c", "a\u{1F600}c", "ac"]],
  ["a*b+c?", ["b", "aaabbbc", "c", "ac"]],
  ["^ab$", ["ab", "xab", "abx", ""]],
  ["(ab|cd)+e", ["abcde", "e", "cdcde", "abd"]],
  ["(?:x|y)?z", ["z", "xz", "w"]],
  ["a{3}", ["aa", "aaa", "aaaa"]],
  ["^a{2,3}$", ["a", "aa", "aaa", "aaaa"]],
  ["^a{2,}$", ["a", "aa", "aaaaaaa"]],
  ["^a{0,2}b$", ["b", "aab", "aaab"]],
  ["[a-c-]x", ["ax", "-x", "dx"]],
  ["[^a-c]", ["abc", "abd", "\n"]],
  ["[-a]", ["-", "a", "b"]],
  ["[.(*]", [".", "(", "*", "a"]],
  ["\\.\\*\\+\\?\\(\\)\\[\\]\\{\\}\\|\\^\\$\\/", [".*+?()[]{}|^$/", "x"]],
  ["\\t\\n\\r", ["\t\n\r", "tnr"]],
  ["\\d+", ["42", "x", "٤"]],
  ["(a*)*b", ["aaab", "b", "aaa"]],
]

/** Dialect escapes written as their `u` RegExp equivalent. */
const EQUIVALENT: [string, RegExp, string[]][] = [
  ["\\w+", /[\p{L}\p{M}\p{N}_]+/u, ["é", "_", "-", " ", "Ⅻ"]],
  ["\\s", /\p{White_Space}/u, [" ", "\u00a0", "\u0085", "\ufeff", "x"]],
  ["^\\S\\W\\D$", /^\P{White_Space}[^\p{L}\p{M}\p{N}_][^0-9]$/u, ["a!b", "a!1", " !b", "abc"]],
  ["\\bcat\\b", /(?<![\p{L}\p{M}\p{N}_])cat(?![\p{L}\p{M}\p{N}_])/u, ["cat", "a cat.", "concat", "cats", "écat"]],
  ["\\Bcat", /(?<=[\p{L}\p{M}\p{N}_])cat/u, ["concat", "cat", "a cat"]],
  ["(?i)straße[0-9a-z]", /straße[0-9a-z]/iu, ["STRAẞEA", "straßek", "STRASSE1"]],
]

describe("recall pattern dialect", () => {
  it("answers as an equivalent u-mode RegExp does", () => {
    for (const [pattern, texts] of SAME_AS_REGEXP) {
      for (const text of texts) {
        expect([pattern, text, matches(pattern, text)]).toEqual([pattern, text, new RegExp(pattern, "u").test(text)])
      }
    }
    for (const [pattern, regexp, texts] of EQUIVALENT) {
      for (const text of texts) {
        expect([pattern, text, matches(pattern, text)]).toEqual([pattern, text, regexp.test(text)])
      }
    }
  })

  it("folds case by simple folding only, not by lowercasing", () => {
    expect(matches("(?i)k", "\u212A")).toBe(true) // Kelvin sign
    expect(matches("(?i)s", "\u017F")).toBe(true) // long s
    expect(matches("(?i)ß", "\u1E9E")).toBe(true)
    expect(matches("(?i)ß", "SS")).toBe(false)
    expect(matches("(?i)i", "\u0130")).toBe(false) // İ has no C or S mapping
    expect(matches("(?i)\u0130", "i")).toBe(false)
    expect(matches("(?i)[a-z]", "\u212A")).toBe(true)
    expect(matches("(?i)[^k]", "\u212A")).toBe(false) // exact complement of [k]
    expect(matches("k", "K")).toBe(false)
  })

  it("leaves \\w, \\s, \\d and \\b alone under (?i)", () => {
    expect(matches("(?i)\\d", "a")).toBe(false)
    expect(matches("(?i)a\\b", "a\u212A")).toBe(false)
  })

  it("compares pattern and text in NFC", () => {
    expect(matches("caf\u00e9", "cafe\u0301")).toBe(true)
    expect(matches("cafe\u0301$", "caf\u00e9")).toBe(true)
  })

  it.each([
    "", "(?i)", "a(?i)", "(?m)a", "a|", "|a", "()", "(?=a)", "(?<n>a)", "a**", "a*?", "a+{2}",
    "(ab){2}", "a{65}", "a{3,2}", "a{,2}", "a{", "}", "]", "*a", "^*", "\\b+", "[]", "[^]",
    "[\\d-z]", "[a-\\w]", "[z-a]", "[a-b-c]", "[[]", "[a", "a)", "(a", "\\1", "\\p{L}", "\\u0041", "\\",
  ])("rejects %j", (pattern) => {
    expect(() => compileRecallPattern(pattern)).toThrow(RecallPatternError)
  })

  it("bounds the length in code points, stored and after NFC", () => {
    expect(() => compileRecallPattern("\u{1F600}".repeat(256))).not.toThrow()
    expect(() => compileRecallPattern("a".repeat(257))).toThrow(RecallPatternError)
    // U+0958 decomposes under NFC: 200 stored code points become 400.
    expect(() => compileRecallPattern("\u0958".repeat(200))).toThrow(RecallPatternError)
  })

  it("keeps the automaton under 7,000 states", () => {
    for (const pattern of ["a{64}".repeat(51), "a{0,64}".repeat(36), ".{64,}".repeat(42)]) {
      expect(compileRecallPattern(pattern).size).toBeLessThan(7000)
    }
  })

  it("runs a hostile pattern in bounded time", () => {
    const text = `${"a".repeat(50_000)}!`
    const started = Date.now()
    expect(matches("(a+)+$", text)).toBe(false)
    expect(matches("(a|a)*b", text)).toBe(false)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})
