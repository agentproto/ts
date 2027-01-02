import { describe, expect, it } from "vitest"

import { plainJson, plainText } from "../plain-text.js"

const MARK = "@\u200b"

describe("plainText", () => {
  it.each([
    ["start of text", ""],
    ["space", "x "],
    ["line break", "x\n"],
    ["parenthesis", "("],
    ["double quote", '"'],
    ["single quote", "'"],
    ["backtick", "`"],
    ["colon", "see:"],
    ["JSON string", '{"k":"'],
    ["data tag", "<data>"],
    ["control character", "x\u0001"],
    ["hyphen", "a-"],
    ["full stop", "end."],
    ["percent", "a%"],
    ["plus", "a+"],
  ])("marks an at-sign after %s", (_name, before) => {
    expect(plainText(`${before}@some/file`)).toBe(`${before}${MARK}some/file`)
  })

  it.each(["jean.dupont@example.com", "a1@example.com", "a_@example.com"])("keeps %s byte for byte", text => {
    expect(plainText(text)).toBe(text)
  })

  it("marks once", () => {
    expect(plainText(plainText("(@a @b"))).toBe(`(${MARK}a ${MARK}b`)
  })

  it("marks keys and values of structured data", () => {
    expect(plainJson({ "@k": ["x\n@v"] })).toBe(JSON.stringify({ [`${MARK}k`]: [`x\n${MARK}v`] }))
  })
})
