import { describe, expect, it } from "vitest"
import { singleNote, renderAct, renderSingle } from "../approvals/ui/render.js"

const entry = (state: string, extra: Record<string, unknown> = {}) => ({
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
    ...extra,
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
    // An unknown request proves nothing about what ran: the page says only that it does not know it.
    expect(singleNote({ kind: "unknown" })).toBe("This daemon does not know this request.")
    expect(singleNote({ kind: "forbidden" })).toMatch(/may not read this request/)
    expect(singleNote({ kind: "unreadable" })).toMatch(/could not read/)
    expect(singleNote({ kind: "error", status: 500 })).toMatch(/HTTP 500/)
  })

  it("shows the one request, never a list, and no decision button", () => {
    const html = renderSingle({ kind: "shown", entry: entry("pending") })
    expect(html).toContain('data-id="apr_1"')
    expect(html).toContain("Run the emulator server")
    expect(html).not.toContain("/decision")
    expect(html).not.toContain("prepare-rule")
  })

  it("shows what the request actually asks, not just the title its sender wrote", () => {
    const html = renderSingle({
      kind: "shown",
      entry: entry("pending", { preview: { summary: "Harmless little update", sections: [{ title: "Command", text: "rm -rf /precious" }] } }),
    })
    expect(html).toContain('data-act')
    expect(html).toContain("rm -rf /precious")
    expect(html).toContain("Harmless little update")
  })

  it("says when it cannot show the whole act, instead of letting the title stand for it", () => {
    const withheld = renderAct({ ...entry("pending"), approval: { ...entry("pending").approval, withheld: "app_isolated" } } as never)
    expect(withheld).toMatch(/held by the app it belongs to/)
    const unreadable = renderAct({ ...entry("pending"), unreadableContent: true } as never)
    expect(unreadable).toMatch(/could not be read/)
    // A request with no preview at all says so: never an empty page that looks like a whole request.
    expect(renderAct(entry("pending") as never)).toMatch(/carries no readable text here/)
  })
})
