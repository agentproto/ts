/**
 * What the page shows under the act: the two answers, or what became of the request — never a button that cannot work, and
 * never a request that says "answer it elsewhere" while the page is offering to answer it.
 */

import { describe, expect, it } from "vitest"

import { appIdOfPath, initDataOf } from "../approvals/ui/decide.js"
import { renderDecision, renderSingle } from "../approvals/ui/render.js"

const entry = (state: string) => ({
  source: "approval",
  id: "apr_1",
  state,
  openedAt: "2027-01-01T21:49:04.000Z",
  approval: {
    id: "apr_1",
    title: "Run the emulator server",
    preview: { summary: "Starts the emulator server on port 4010." },
    categoryVerified: true,
    state,
    target: "example/mcp_server_start",
    requestedAt: "2027-01-01T21:49:04.000Z",
    expiresAt: "2027-01-01T21:59:04.000Z",
  },
})

describe("the answers under the act", () => {
  it("offers two buttons, and stops saying the answer belongs elsewhere", () => {
    const html = renderSingle({ kind: "shown", entry: entry("pending") }, { kind: "ask" })

    expect(html).toContain('data-decide-answer="approve"')
    expect(html).toContain('data-decide-answer="deny"')
    expect(html).toContain("Waiting for your answer")
    expect(html).not.toContain("where it was sent to you")
  })

  it("shows what happened instead of a button once the request is over", () => {
    const html = renderSingle({ kind: "shown", entry: entry("approved") }, { kind: "state", text: "Approved." })

    expect(html).toContain("Approved.")
    expect(html).not.toContain("data-decide-answer")
    expect(html).toContain("Already answered: approved")
  })

  it("sends the reader elsewhere when this page cannot decide, and offers nothing", () => {
    const html = renderSingle(
      { kind: "shown", entry: entry("pending") },
      { kind: "none", note: "Answer it from the card in your chat." },
    )

    expect(html).not.toContain("data-decide-answer")
    expect(html).toContain("Answer it from the card in your chat.")
  })

  it("escapes what it repeats from the daemon", () => {
    expect(renderDecision({ kind: "state", text: "<script>x</script>" })).not.toContain("<script>")
  })
})

describe("the proof the page may present", () => {
  it("is read from the Mini App's own window, and nowhere else", () => {
    expect(initDataOf({ Telegram: { WebApp: { initData: "signed" } } })).toBe("signed")
    expect(initDataOf({})).toBeUndefined()
    expect(initDataOf({ Telegram: {} })).toBeUndefined()
    expect(initDataOf({ Telegram: { WebApp: { initData: "" } } })).toBeUndefined()
    expect(initDataOf({ Telegram: { WebApp: { initData: 42 } } })).toBeUndefined()
    expect(initDataOf(undefined)).toBeUndefined()
  })

  it("names the app the page belongs to, from its own address", () => {
    expect(appIdOfPath("/apps/@agentproto%2Fsession-chat/ui/")).toBe("@agentproto/session-chat")
    expect(appIdOfPath("/d/link/apps/@agentproto%2Fsession-chat/ui")).toBe("@agentproto/session-chat")
    expect(appIdOfPath("/apps/simple/ui")).toBe("simple")
    expect(appIdOfPath("/approvals/apr_1")).toBeUndefined()
    expect(appIdOfPath("/")).toBeUndefined()
  })
})
