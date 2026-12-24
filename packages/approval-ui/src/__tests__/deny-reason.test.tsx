import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ApprovalCard, ApprovalList, ApprovalPage, DENY_REASON_MAX, type ApprovalItem, type DecideResult } from "../index.js"
import { item } from "./fixtures.js"

afterEach(cleanup)

const ok = (): Promise<DecideResult> => Promise.resolve({ ok: true })
const flush = () => act(async () => {})
const field = () => screen.getByLabelText("Reason for denying (optional)") as HTMLInputElement
const type = (text: string) => fireEvent.change(field(), { target: { value: text } })

describe("without the prop", () => {
  it("shows no field and calls onDecide with two arguments", () => {
    const onDecide = vi.fn(ok)
    render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    expect(screen.queryByLabelText("Reason for denying (optional)")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide.mock.calls[0]).toHaveLength(2)
  })
})

describe("deny with a reason", () => {
  it("sends the cleaned reason", () => {
    const onDecide = vi.fn(ok)
    render(<ApprovalCard approval={item()} onDecide={onDecide} denyReason />)
    type("  too \u202Ebroad\u200b \n for   now ")
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "appr_1" }), "deny", { reason: "too broad for now" })
  })

  it("sends no third argument without a reason", () => {
    const onDecide = vi.fn(ok)
    render(<ApprovalCard approval={item()} onDecide={onDecide} denyReason />)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide.mock.calls[0]).toHaveLength(2)
  })

  it("sends no third argument for a reason made of spaces or hidden characters", () => {
    const onDecide = vi.fn(ok)
    render(<ApprovalCard approval={item()} onDecide={onDecide} denyReason />)
    type(" \n\t \u200b\u202e ")
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide.mock.calls[0]).toHaveLength(2)
  })

  it("bounds a too long reason without an ellipsis", () => {
    const onDecide = vi.fn(ok)
    render(<ApprovalCard approval={item()} onDecide={onDecide} denyReason />)
    expect(field().maxLength).toBe(DENY_REASON_MAX)
    type("a".repeat(DENY_REASON_MAX + 300))
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    const sent = (onDecide.mock.calls[0] as unknown[])[2] as { reason: string }
    expect(sent.reason).toBe("a".repeat(DENY_REASON_MAX))
  })

  it("renders the reason as text and never logs it", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}))
    render(<ApprovalCard approval={item()} onDecide={vi.fn(ok)} denyReason />)
    type("<img src=x onerror=alert(1)>")
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(document.querySelector("img")).toBeNull()
    for (const s of spies) expect(s).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })
})

describe("approve", () => {
  it("never carries a reason, even when one was typed", () => {
    const onDecide = vi.fn(ok)
    render(<ApprovalCard approval={item()} onDecide={onDecide} denyReason />)
    type("not an approval reason")
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    expect(onDecide.mock.calls[0]).toHaveLength(2)
    expect((onDecide.mock.calls[0] as unknown[])[1]).toBe("approve")
  })
})

describe("one decision, once", () => {
  it("a double click sends one deny with the right reason", () => {
    const onDecide = vi.fn((_a: ApprovalItem, _d: string, _o?: { reason?: string }) => new Promise<DecideResult>(() => {}))
    render(<ApprovalCard approval={item()} onDecide={onDecide} denyReason />)
    type("not now")
    const deny = screen.getByRole("button", { name: "Deny" })
    act(() => {
      deny.click()
      deny.click()
    })
    expect(onDecide).toHaveBeenCalledTimes(1)
    expect(onDecide).toHaveBeenCalledWith(expect.anything(), "deny", { reason: "not now" })
    expect(field().disabled).toBe(true)
  })
})

describe("the request changes", () => {
  it("clears the typed reason", () => {
    const onDecide = vi.fn(ok)
    const { rerender } = render(<ApprovalCard approval={item({ id: "appr_1" })} onDecide={onDecide} denyReason />)
    type("for the first one")
    rerender(<ApprovalCard approval={item({ id: "appr_2" })} onDecide={onDecide} denyReason />)
    expect(field().value).toBe("")
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide.mock.calls[0]).toHaveLength(2)
    expect((onDecide.mock.calls[0] as unknown[])[0]).toEqual(expect.objectContaining({ id: "appr_2" }))
  })
})

describe("a failure that can be retried", () => {
  it("keeps the reason and sends it again", async () => {
    const onDecide = vi
      .fn<(a: ApprovalItem, d: string, o?: { reason?: string }) => Promise<DecideResult>>()
      .mockResolvedValueOnce({ ok: false, reason: "retry" })
      .mockResolvedValueOnce({ ok: true })
    render(<ApprovalCard approval={item()} onDecide={onDecide} denyReason />)
    type("keep me")
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    await flush()
    expect(field().value).toBe("keep me")
    expect(field().disabled).toBe(false)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide).toHaveBeenLastCalledWith(expect.anything(), "deny", { reason: "keep me" })
  })
})

describe("the page and the keyboard", () => {
  it("Escape in the field does not close the page; Enter sends nothing", () => {
    const onClose = vi.fn()
    const onDecide = vi.fn(ok)
    render(<ApprovalPage approval={item()} onDecide={onDecide} onClose={onClose} denyReason />)
    type("draft")
    fireEvent.keyDown(field(), { key: "Escape" })
    fireEvent.keyDown(field(), { key: "Enter" })
    expect(onClose).not.toHaveBeenCalled()
    expect(onDecide).not.toHaveBeenCalled()
    expect(field().value).toBe("draft")
  })

  it("Escape elsewhere still closes the page", () => {
    const onClose = vi.fn()
    render(<ApprovalPage approval={item()} onDecide={vi.fn(ok)} onClose={onClose} denyReason />)
    fireEvent.keyDown(screen.getByRole("button", { name: "Deny" }), { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("has no field when the request is not pending or there is no onDecide", () => {
    render(<ApprovalCard approval={item({ state: "denied" })} onDecide={vi.fn(ok)} denyReason />)
    expect(screen.queryByLabelText("Reason for denying (optional)")).toBeNull()
    cleanup()
    render(<ApprovalCard approval={item()} denyReason />)
    expect(screen.queryByLabelText("Reason for denying (optional)")).toBeNull()
  })

  it("replaces the label through labels", () => {
    render(<ApprovalCard approval={item()} onDecide={vi.fn(ok)} denyReason labels={{ "decision.reasonLabel": "Why not?" }} />)
    expect(screen.getByLabelText("Why not?")).toBeTruthy()
  })
})

describe("the list", () => {
  it("passes the prop and the reason to its cards", () => {
    const onDecide = vi.fn(ok)
    render(<ApprovalList approvals={[item()]} onDecide={onDecide} denyReason />)
    type("from a list")
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide).toHaveBeenCalledWith(expect.anything(), "deny", { reason: "from a list" })
  })
})
