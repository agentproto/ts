/**
 * Telegram card text: pure functions, no bridge or runtime needed.
 * The bridge end-to-end tests live in the runtime package's suite
 * (`reach-telegram-approval-bridge.test.ts`), which depends on this package,
 * so neither package type-checks the other's source by relative path.
 */

import { describe, expect, it } from "vitest"

import { describeApproval, describeApprovalFull, htmlToPlain, splitCardMessages } from "../approval-card-text.js"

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

describe("who asked, on the card", () => {
  it("a page of an app holding a device key is named as such, never as the operator", () => {
    const text = plain(describeApproval({
      id: "apr_d", title: "t", kind: "app_device_grant", channels: ["web_click"], status: "pending", preview: { summary: "S" },
      requestedBy: { appDevice: { appId: "@acme/notes", deviceId: "ab".repeat(32) } },
    } as never))
    expect(text).toContain("Requested by a page of the app @acme/notes (key abababababab), not by the operator")
    expect(text).not.toContain("Requested by the operator")
  })
})

describe("a device-grant request, as the daemon writes it", () => {
  const record = {
    id: "apd_card", title: "Let one browser act for the app @acme/notes", kind: "app_device_grant", channels: ["telegram"], status: "pending",
    preview: {
      summary: "A page of the app @acme/notes asks that one browser may act for this app for 12 hours. Key fingerprint: abababababab.",
      sections: [
        { title: "App", text: "@acme/notes" },
        { title: "Key fingerprint", text: "abababababab" },
        { title: "Duration", text: "12 hours" },
        { title: "Name given by the page (not verified)", text: "My laptop" },
      ],
    },
    requestedBy: { appDevice: { appId: "@acme/notes", deviceId: "ab".repeat(32) } },
  }

  it.each([["the card", describeApproval], ["the full text", describeApprovalFull]] as const)("%s shows each part in words, the label as not verified, and no raw JSON", (_n, describe_) => {
    const text = plain(describe_(record as never))
    for (const part of ["@acme/notes", "abababababab", "12 hours", "Name given by the page (not verified)", "My laptop"]) expect(text).toContain(part)
    expect(text).not.toMatch(/[{}]|"text"|"title"|"verified"/)
  })
})
