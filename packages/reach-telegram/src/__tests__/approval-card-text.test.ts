/**
 * Telegram card text splitting: pure functions, no bridge or runtime needed.
 * The bridge end-to-end tests live in the runtime package's suite
 * (`reach-telegram-approval-bridge.test.ts`), which depends on this package,
 * so neither package type-checks the other's source by relative path.
 */

import { describe, expect, it } from "vitest"

import { htmlToPlain, splitCardMessages } from "../approval-card-text.js"

describe("splitCardMessages", () => {
  it("splits a fenced line of pure whitespace without hanging, and keeps every character", async () => {
    const pieces = splitCardMessages(`<pre>${" ".repeat(4000)}x</pre>`)
    expect(pieces.length).toBeGreaterThan(1)
    expect(htmlToPlain(pieces.join(""))).toContain("x")
    for (const piece of pieces) {
      expect((piece.match(/<pre>/g) ?? []).length).toBe((piece.match(/<\/pre>/g) ?? []).length)
    }
  })
})
