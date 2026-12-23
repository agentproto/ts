/**
 * Records in the shape the daemon writes (see `ApprovalRecord` and the readable card of the runtime):
 * a card of up to 20 sections, about 600 characters each, plus the keys the producers leave in the
 * preview next to `summary` and `sections`.
 */
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { ApprovalCard, ApprovalPage, readApproval, type ApprovalItem } from "../index.js"

afterEach(cleanup)

const open = () => {}
const decide = async () => ({ ok: true as const })

const section = (title: string, text: string) => ({ title, text })
const filler = (n: number) => "x".repeat(n)

/** An app tool: the daemon's own lines, the tool's declared lines, and the keys the app gate leaves. */
function appToolRecord(extraSections: Array<{ title: string; text: string }> = []) {
  return {
    id: "appr_app",
    kind: "app-tool:@acme/forge/forge.key_create",
    target: "app:@acme/forge/forge.key_create",
    title: "Create an access key",
    status: "pending",
    requestedBy: { sessionId: "sess_ab12", agentId: "forge-operator" },
    originSessionId: "sess_ab12",
    originOperator: "jeremy",
    appId: "@acme/forge",
    channels: ["web_click"],
    requestedAt: "2026-12-23T10:00:00.000Z",
    preview: {
      summary: "Create an access key",
      sections: [
        section("Type", "Keys and access"),
        section("Tool", "Forge"),
        section("Why", "Default declared by the tool"),
        section("On", "blog-demo"),
        section("Access", "2 models only: fast and precise"),
        section("Limit", "60 calls a minute"),
        section("Effect", "A new key works at once. Its secret is given once, to the session that asks."),
        section("Requested by", "Session sess_ab12"),
        section("Control", "The daemon runs the call after the answer and can stop it"),
        section("State", "Waiting for an answer"),
        ...extraSections,
      ],
      args: { consumer: "blog-demo", ratePerMinute: 60 },
      appId: "@acme/forge",
      toolId: "forge.key_create",
      approval: "policy:access-approve",
      alias: "forge.key_create",
    },
    view: {
      category: "secret",
      categoryVerified: true,
      source: { type: "app", id: "@acme/forge", verified: true },
      target: "app:@acme/forge/forge.key_create",
      control: "host",
      reason: "declared-default",
      state: "pending",
    },
  }
}

/** An imported tool: undeclared arguments listed one per line, the longest at the daemon's per-section cap. */
function importedToolRecord(sections = 20) {
  return {
    id: "appr_imp",
    kind: "imported-tool:bureau/browser_click",
    title: "Call browser_click",
    status: "pending",
    requestedBy: { sessionId: "sess_cd34" },
    originSessionId: "sess_cd34",
    channels: ["web_click"],
    requestedAt: "2026-12-23T10:00:00.000Z",
    preview: {
      summary: "Call browser_click",
      sections: Array.from({ length: sections }, (_, i) => section(`Argument ${i + 1}`.padEnd(40, "n"), filler(600))),
      args: { selector: "#go" },
      toolId: "browser_click",
      approval: "ask",
    },
    view: {
      category: "tool",
      categoryVerified: false,
      source: { type: "imported", id: "bureau", verified: true },
      control: "service",
      reason: "no-rule",
      state: "pending",
    },
  }
}

describe("a card the daemon wrote", () => {
  it("an app tool: the compact card is complete, Approve is offered, Effect and Limit are visible", () => {
    const a = readApproval(appToolRecord()) as ApprovalItem
    render(<ApprovalCard approval={a} onOpen={open} onDecide={decide} />)
    expect(screen.getByText("Effect")).toBeTruthy()
    expect(screen.getByText(/A new key works at once/)).toBeTruthy()
    expect(screen.getByText("Limit")).toBeTruthy()
    expect(screen.getByText("60 calls a minute")).toBeTruthy()
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("an imported tool at the daemon's own caps (20 sections of 600 characters): complete, Approve offered", () => {
    const a = readApproval(importedToolRecord(20)) as ApprovalItem
    render(<ApprovalCard approval={a} onOpen={open} onDecide={decide} />)
    expect(screen.getAllByText(/^Argument \d+n*$/)).toHaveLength(20)
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("one section over the cap: no Approve, the count says so", () => {
    const a = readApproval(importedToolRecord(21)) as ApprovalItem
    render(<ApprovalCard approval={a} onOpen={open} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("sections: 1")
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
  })

  it("an app tool with a 21st section: no Approve", () => {
    const extra = Array.from({ length: 11 }, (_, i) => section(`Extra ${i}`, "y"))
    render(<ApprovalCard approval={readApproval(appToolRecord(extra))!} onOpen={open} onDecide={decide} />)
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
  })

  it("the keys left in the preview are not mentioned on the compact card", () => {
    render(<ApprovalCard approval={readApproval(appToolRecord())!} onOpen={open} onDecide={decide} />)
    expect(document.body.textContent).not.toContain(DEFAULT_OTHER)
    expect(document.body.textContent).not.toContain("Open View to read everything")
  })

  it("the full page keeps the count of what it does not show, and still offers Approve", () => {
    render(<ApprovalPage approval={readApproval(appToolRecord())!} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("other details: 5")
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("a card with no page to go to counts them too, and keeps Approve", () => {
    render(<ApprovalCard approval={readApproval(appToolRecord())!} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("other details: 5")
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })
})

const DEFAULT_OTHER = "other details"

describe("who asked, on records as the daemon stores them", () => {
  const asked = () => screen.getByText("Asked by").nextElementSibling!.textContent!

  it("a session opened it: its own id in originSessionId is the requester, not a second session", () => {
    const a = readApproval(appToolRecord())!
    expect(a.forSession).toBeUndefined()
    render(<ApprovalCard approval={a} />)
    expect(asked()).toBe("Session sess_ab12 · agent forge-operator · operator jeremy")
    expect(document.body.textContent).not.toContain("not verified)")
  })

  it("an HTTP producer names a session: the operator asked, the session is shown as named", () => {
    const rec = { ...appToolRecord(), requestedBy: { operator: true }, originSessionId: "sess_zz99", originOperator: undefined, declaredOperator: "mallory" }
    const a = readApproval(rec)!
    expect(a.forSession).toBe("sess_zz99")
    render(<ApprovalCard approval={a} />)
    expect(asked()).toBe("The operator (local request) · for session sess_zz99, as named by the sender (not verified)")
    expect(document.body.textContent).not.toContain("mallory")
  })

  it("an imported tool opened by a session with no proven operator", () => {
    const a = readApproval(importedToolRecord(2))!
    expect(a.forSession).toBeUndefined()
    render(<ApprovalCard approval={a} />)
    expect(asked()).toBe("Session sess_cd34 · operator not identified")
  })
})
