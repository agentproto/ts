import { describe, expect, it } from "vitest"
import { approvalIdFromSearch, singleRequestView } from "../single.js"

const stored = {
  id: "apr_1",
  title: "Run the emulator server",
  status: "pending",
  kind: "tool:example/mcp_server_start",
  requestedAt: "2027-01-01T21:49:04.000Z",
  expiresAt: "2027-01-01T21:59:04.000Z",
  requestedBy: { sessionId: "sess_x" },
}

describe("the approval a page was opened for", () => {
  it("reads the id the link carries", () => {
    expect(approvalIdFromSearch("?approval=apr_1")).toBe("apr_1")
    expect(approvalIdFromSearch("approval=apr_1&x=2")).toBe("apr_1")
  })

  it("never guesses an id: an empty, malformed or oversized value is not one", () => {
    expect(approvalIdFromSearch("")).toBeUndefined()
    expect(approvalIdFromSearch("?other=apr_1")).toBeUndefined()
    expect(approvalIdFromSearch("?approval=")).toBeUndefined()
    expect(approvalIdFromSearch("?approval=%20")).toBeUndefined()
    expect(approvalIdFromSearch("?approval=../approvals/inbox")).toBeUndefined()
    expect(approvalIdFromSearch(`?approval=${"a".repeat(200)}`)).toBeUndefined()
  })
})

describe("one request read from GET /approvals/:id", () => {
  it("shows the request itself, with the state the daemon stored", () => {
    const view = singleRequestView(200, stored)
    expect(view.kind).toBe("shown")
    if (view.kind !== "shown") return
    expect(view.entry.id).toBe("apr_1")
    expect(view.entry.source).toBe("approval")
    expect(view.entry.state).toBe("pending")
    expect(view.entry.openedAt).toBe("2027-01-01T21:49:04.000Z")
    expect(view.entry.approval?.title).toBe("Run the emulator server")
    expect(view.entry.approval?.expiresAt).toBe("2027-01-01T21:59:04.000Z")
  })

  it("keeps a request that is over as a request, with its own state", () => {
    for (const status of ["expired", "approved", "denied", "cancelled"]) {
      const view = singleRequestView(200, { ...stored, status })
      expect(view.kind).toBe("shown")
      if (view.kind !== "shown") continue
      expect(view.entry.state).toBe(status)
    }
  })

  it("refuses to read an unknown body as an empty request", () => {
    expect(singleRequestView(200, {}).kind).toBe("unreadable")
    expect(singleRequestView(200, null).kind).toBe("unreadable")
  })

  it("says which of the four refusals happened, never an empty page", () => {
    expect(singleRequestView(404, { error: "approval_not_found" }).kind).toBe("unknown")
    expect(singleRequestView(403, { error: "app_isolated" }).kind).toBe("forbidden")
    expect(singleRequestView(401, {}).kind).toBe("forbidden")
    expect(singleRequestView(500, {})).toEqual({ kind: "error", status: 500 })
  })
})
