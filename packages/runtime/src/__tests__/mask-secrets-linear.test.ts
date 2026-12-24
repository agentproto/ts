/**
 * Masking runs in linear time and hides what it always hid: the three-part token is now found without backtracking, and
 * must give the same output as the expression it replaces. All values are invented.
 */
import { describe, expect, it } from "vitest"

import { maskSecrets } from "../approvals/mask-secrets.js"
import { REDACTED } from "../approvals/masked-preview.js"
import { oneLine } from "../approvals/readable-card.js"

/** The shapes as they were before the three-part token was found by hand, in their original order. */
const OLD_SHAPES: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{12,}/gi,
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:api[-_ ]?key|token|secret|passw(?:or)?d|credential)s?\s*[:=]\s*\S{6,}/gi,
]
const oldMask = (text: string): string => OLD_SHAPES.reduce((t, re) => t.replace(re, REDACTED), text)

describe("the three-part token", () => {
  const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl"
  it.each([
    [JWT, REDACTED],
    [`x-${JWT}`, `x-${REDACTED}`],
    [`a.${JWT}`, `a.${REDACTED}`],
    [`${JWT}.${JWT}`, oldMask(`${JWT}.${JWT}`)],
    [`${JWT}-${JWT}`, oldMask(`${JWT}-${JWT}`)],
    [`one ${JWT} two`, `one ${REDACTED} two`],
    [`_${JWT}`, `_${JWT}`],
    ["eyJshort.aaaaaaaa.bbbb", "eyJshort.aaaaaaaa.bbbb"],
  ])("%s", (input, expected) => {
    expect(maskSecrets(input)).toBe(expected)
    expect(maskSecrets(input)).toBe(oldMask(input))
  })

  it("gives the same output as the expression it replaces, on generated texts", () => {
    let seed = 12345
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const parts = ["eyJ", "eyJaaaaaaaa", "a", "aaaaaaaa", "bbbb", ".", "-", "_", " ", "x", "token=", "Bearer ", "sk-", "\n"]
    for (let i = 0; i < 20_000; i++) {
      let text = ""
      for (let n = next(14); n > 0; n--) text += parts[next(parts.length)]
      expect(maskSecrets(text), JSON.stringify(text)).toBe(oldMask(text))
    }
  })
})

describe("masking runs in linear time", () => {
  // A very wide bound, not a measurement: text of this size takes a few milliseconds when the work is linear.
  const SIZE = 256 * 1024
  const rep = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE)
  const forms: Record<string, string> = {
    "token parts joined by dashes": rep("eyJaaaaaaaa-"),
    "token starts": rep("-eyJ"),
    "token starts and dots": rep("eyJ."),
    "first parts only": rep("eyJaaaaaaaa."),
    "two parts only": rep("eyJaaaaaaaa.aaaaaaaa."),
    "bearer": rep("Bearer a "),
    "word and spaces": `token${" ".repeat(SIZE)}`,
    "key marker": rep("-----BEGIN "),
    "key words": rep("api key "),
    "control characters": rep("a\n\t b\u200b"),
  }
  it.each(Object.entries(forms))("%s", (_name, text) => {
    const started = Date.now()
    maskSecrets(oneLine(text, Number.POSITIVE_INFINITY))
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})
