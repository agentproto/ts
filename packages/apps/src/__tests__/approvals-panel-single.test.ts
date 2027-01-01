import { describe, expect, it } from "vitest"
import { singleNote, renderSingle } from "../approvals/ui/render.js"
import type { SingleRequestView } from "@agentproto/approval-ui/single"

const entry = (state: string) => ({
  source: "approval",
  id: "apr_1",
  state,
  openedAt: "2027-01-01T21:49:04.000Z",
  approval: {
    id: "apr_1",
    title: "Run the emulator server",
    categoryVerified: true,
    state,
    target: "example/mcp_server_start",
    requestedAt: "2027-01-01T21:49:04.000Z",
    expiresAt: "2027-01-01T21:59:04.000Z",
  },
})

describe("the page a card's \"Voir\" opens", () => {
  it("says a waiting request is waiting, and that nothing runs before the answer", () => {
    expect(singleNote({ kind: "shown", entry: entry("pending") })).toMatch(/Waiting for an answer/)
    expect(singleNote({ kind: "shown", entry: entry("pending") })).toMatch(/Nothing runs/)
  })

  it("says a request that ran out launched nothing", () => {
    expect(singleNote({ kind: "shown", entry: entry("expired") })).toBe("Expired: nothing was launched.")
  })

  it("says a request already answered was answered, and what came of it", () => {
    expect(singleNote({ kind: "shown", entry: entry("approved") })).toMatch(/Already answered: approved/)
    expect(singleNote({ kind: "shown", entry: entry("denied") })).toMatch(/Already answered: refused/)
    expect(singleNote({ kind: "shown", entry: entry("cancelled") })).toBe("Withdrawn: nothing was launched.")
  })

  it("never reads as an empty list when the daemon does not have it, or refuses it", () => {
    expect(singleNote({ kind: "unknown" })).toMatch(/does not know this request/)
    expect(singleNote({ kind: "forbidden" })).toMatch(/may not read this request/)
    expect(singleNote({ kind: "unreadable" })).toMatch(/could not read/)
    expect(singleNote({ kind: "error", status: 500 })).toMatch(/HTTP 500/)
  })

  it("shows the one request, never a list, and no decision button", () => {
    const html = renderSingle({ kind: "shown", entry: entry("pending") })
    expect(html).toContain('data-id="apr_1"')
    expect(html).toContain("Run the emulator server")
    expect(html).not.toContain("/decision")
  })
})
