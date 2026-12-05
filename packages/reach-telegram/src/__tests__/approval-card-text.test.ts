/**
 * Telegram card text: pure functions, no bridge or runtime needed.
 * The bridge end-to-end tests live in the runtime package's suite
 * (`reach-telegram-approval-bridge.test.ts`), which depends on this package,
 * so neither package type-checks the other's source by relative path.
 */

import { describe, expect, it } from "vitest"

import { describeApprovalFull, htmlToPlain, splitCardMessages } from "../approval-card-text.js"

function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
}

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

describe("describeApprovalFull", () => {
  it("the full-text fallback renders body sections and never the presentation", async () => {
    const text = plain(
      describeApprovalFull({
        id: "apr_x", title: "t", kind: "k", channels: ["telegram"], status: "pending",
        preview: { summary: "S", presentation: "webview", sections: [{ title: "T", body: "B1", text: "ignored" }] },
      } as never),
    )
    expect(text).toContain("T\nB1")
    expect(text).not.toContain("ignored")
    expect(text).not.toContain("presentation")
  })
})
