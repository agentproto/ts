import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ApprovalCard, ApprovalPage, type ApprovalDecision, type ApprovalItem, type DecideResult } from "../index.js"
import { item } from "./fixtures.js"

afterEach(cleanup)

const deferred = () => {
  let resolve!: (r: DecideResult) => void
  const promise = new Promise<DecideResult>(r => (resolve = r))
  return { promise, resolve }
}
const flush = () => act(async () => {})

describe("one decision, once", () => {
  it("a double click sends one decision", async () => {
    const d = deferred()
    const onDecide = vi.fn(() => d.promise)
    render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    const approve = screen.getByRole("button", { name: "Approve once" })
    // Both clicks land before React re-renders: only the lock stops the second.
    act(() => {
      approve.click()
      approve.click()
    })
    expect(onDecide).toHaveBeenCalledTimes(1)
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "appr_1" }), "approve")
    d.resolve({ ok: true })
    await flush()
    // Even after the answer, with the request still pending on screen, nothing is sent twice.
    expect(screen.getByText("Your answer was sent.")).toBeTruthy()
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide).toHaveBeenCalledTimes(1)
  })

  it("approve then deny in the same tick sends only the first", () => {
    const onDecide = vi.fn((_a: ApprovalItem, _d: ApprovalDecision) => new Promise<DecideResult>(() => {}))
    render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    act(() => {
      screen.getByRole("button", { name: "Approve once" }).click()
      screen.getByRole("button", { name: "Deny" }).click()
    })
    expect(onDecide).toHaveBeenCalledTimes(1)
    expect(onDecide.mock.calls[0]![1]).toBe("approve")
  })

  it("disables both buttons and announces while sending", () => {
    render(<ApprovalCard approval={item()} onDecide={() => new Promise<DecideResult>(() => {})} />)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect((screen.getByRole("button", { name: "Approve once" }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole("status").textContent).toContain("Sending")
    expect(document.querySelector("article")?.getAttribute("aria-busy")).toBe("true")
  })
})

describe("a decision that fails", () => {
  it("a thrown error says to try again and unlocks the buttons", async () => {
    const onDecide = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ ok: true })
    render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    await flush()
    expect(screen.getByRole("alert").textContent).toBe("Could not send your answer. Try again.")
    expect(document.body.textContent).not.toContain("boom")
    const approve = screen.getByRole("button", { name: "Approve once" }) as HTMLButtonElement
    expect(approve.disabled).toBe(false)
    fireEvent.click(approve)
    await flush()
    expect(onDecide).toHaveBeenCalledTimes(2)
    expect(screen.getByText("Your answer was sent.")).toBeTruthy()
  })

  it("a `retry` result unlocks too", async () => {
    const onDecide = vi.fn(async (): Promise<DecideResult> => ({ ok: false, reason: "retry" }))
    render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    await flush()
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(false)
  })

  it("a refusal is one generic message, and the buttons stay off", async () => {
    const onDecide = vi.fn(async (): Promise<DecideResult> => ({ ok: false, reason: "forbidden" }))
    render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    await flush()
    expect(screen.getByRole("alert").textContent).toBe("You cannot decide this request.")
    expect((screen.getByRole("button", { name: "Approve once" }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    expect(onDecide).toHaveBeenCalledTimes(1)
  })

  it("`not-found` says so and stays locked", async () => {
    render(<ApprovalCard approval={item()} onDecide={async () => ({ ok: false, reason: "not-found" })} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    await flush()
    expect(screen.getByRole("alert").textContent).toBe("This request is not available any more.")
  })

  it("`elsewhere` asks the app to refresh once, never retries", async () => {
    const onDecide = vi.fn(async (): Promise<DecideResult> => ({ ok: false, reason: "elsewhere" }))
    const onRefresh = vi.fn()
    render(<ApprovalCard approval={item()} onDecide={onDecide} onRefresh={onRefresh} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    await flush()
    expect(screen.getByRole("alert").textContent).toBe("This request was already decided elsewhere.")
    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(onDecide).toHaveBeenCalledTimes(1)
  })

  it("a refresh that throws is swallowed; the message stays", async () => {
    const onRefresh = vi.fn().mockRejectedValue(new Error("down"))
    render(<ApprovalCard approval={item()} onDecide={async () => ({ ok: false, reason: "elsewhere" })} onRefresh={onRefresh} />)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    await flush()
    expect(screen.getByRole("alert")).toBeTruthy()
  })

  it("an unexpected reason reads as `retry`", async () => {
    const onDecide = vi.fn(async () => ({ ok: false, reason: "from-the-future" }) as unknown as DecideResult)
    render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    await flush()
    expect(screen.getByRole("alert").textContent).toContain("Try again")
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(false)
  })

  it("an answer that lands after the card left the screen does not throw", async () => {
    const d = deferred()
    const { unmount } = render(<ApprovalCard approval={item()} onDecide={() => d.promise} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    unmount()
    d.resolve({ ok: true })
    await flush()
  })
})

describe("a button only for an action the app gave", () => {
  it("no onDecide: no approve, no deny", () => {
    render(<ApprovalCard approval={item()} />)
    expect(screen.queryByRole("button")).toBeNull()
  })
  it("no 'always for this agent' unless the app passes it", () => {
    render(<ApprovalCard approval={item()} onDecide={async () => ({ ok: true })} />)
    expect(screen.queryByRole("button", { name: /always/i })).toBeNull()
    expect(screen.getAllByRole("button").length).toBe(2)
  })
  it("an app action gets its button and runs with the request; it is also guarded", async () => {
    const run = vi.fn()
    render(<ApprovalCard approval={item()} extraActions={[{ id: "rule", label: "Always for this agent", run }]} />)
    const btn = screen.getByRole("button", { name: "Always for this agent" })
    act(() => {
      btn.click()
      btn.click()
    })
    await flush()
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ id: "appr_1" }))
  })
  it("no View button unless onOpen is given; it opens this request", () => {
    const onOpen = vi.fn()
    const { rerender } = render(<ApprovalCard approval={item()} />)
    expect(screen.queryByRole("button", { name: /View/ })).toBeNull()
    rerender(<ApprovalCard approval={item()} onOpen={onOpen} />)
    fireEvent.click(screen.getByRole("button", { name: /View/ }))
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "appr_1" }))
  })
})

describe("only a pending request can be decided", () => {
  it.each(["granted", "delivered", "resumed", "transmitted", "not_applied", "consumed", "denied", "expired", "cancelled", "unknown", "teleported"])(
    "state %s has no decision button",
    state => {
      render(<ApprovalCard approval={item({ state })} onDecide={async () => ({ ok: true })} />)
      expect(screen.queryByRole("button", { name: /approve|deny/i })).toBeNull()
    },
  )
  it("a request that is decided while the card is open loses its buttons", () => {
    const { rerender } = render(<ApprovalCard approval={item()} onDecide={async () => ({ ok: true })} />)
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
    rerender(<ApprovalCard approval={item({ state: "denied", status: "denied" })} onDecide={async () => ({ ok: true })} />)
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull()
  })
  it("another request in the same place starts unlocked", async () => {
    const onDecide = vi.fn(async (): Promise<DecideResult> => ({ ok: true }))
    const { rerender } = render(<ApprovalCard approval={item()} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    await flush()
    rerender(<ApprovalCard approval={item({ id: "appr_2" })} onDecide={onDecide} />)
    expect((screen.getByRole("button", { name: "Approve once" }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    await flush()
    expect(onDecide).toHaveBeenCalledTimes(2)
  })
})

describe("keyboard", () => {
  it("every control is a native, focusable button or select; none has a positive tabindex", () => {
    render(<ApprovalPage approval={item()} onDecide={async () => ({ ok: true })} onClose={() => {}} />)
    const controls = [...document.querySelectorAll("button, a, select, input, [tabindex]")]
    expect(controls.length).toBeGreaterThanOrEqual(3)
    for (const c of controls) {
      expect(Number(c.getAttribute("tabindex") ?? 0)).toBeLessThanOrEqual(0)
      const name = c.getAttribute("aria-label") ?? c.textContent
      expect((name ?? "").trim().length).toBeGreaterThan(0)
    }
    const approve = screen.getByRole("button", { name: "Approve once" })
    approve.focus()
    expect(document.activeElement).toBe(approve)
  })

  it("Escape closes the page, only when the app gave a close", () => {
    const onClose = vi.fn()
    const { rerender } = render(<ApprovalPage approval={item()} onClose={onClose} />)
    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), { key: "Enter" })
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(<ApprovalPage approval={item()} />)
    fireEvent.keyDown(document.querySelector("article")!, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("Escape on a card does nothing", () => {
    const onClose = vi.fn()
    render(<ApprovalCard approval={item()} onClose={onClose} />)
    fireEvent.keyDown(document.querySelector("article")!, { key: "Escape" })
    expect(onClose).not.toHaveBeenCalled()
  })

  it("a disabled button is out of the tab order while a decision is in flight", () => {
    render(<ApprovalCard approval={item()} onDecide={() => new Promise<DecideResult>(() => {})} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    expect(screen.getByRole("button", { name: "Approve once" }).hasAttribute("disabled")).toBe(true)
  })

  it("focus is styled, and never removed without a replacement", () => {
    // happy-dom does not compute :focus-visible; the rule is checked in the stylesheet.
    const css = readFileSync(join(__dirname, "..", "styles.css"), "utf8")
    expect(css).toMatch(/:focus-visible\s*\{\s*outline:\s*3px/)
    expect(css).not.toMatch(/outline:\s*none/)
  })
})

describe("an answer that lands late belongs to the request it was sent for", () => {
  const settle = {
    ok: { ok: true } as DecideResult,
    retry: { ok: false, reason: "retry" } as DecideResult,
    elsewhere: { ok: false, reason: "elsewhere" } as DecideResult,
    forbidden: { ok: false, reason: "forbidden" } as DecideResult,
  }
  it.each(Object.entries(settle))("A's %s result leaves B idle and decidable", async (_name, result) => {
    const d = deferred()
    const onRefresh = vi.fn()
    const onDecide = vi.fn((a: ApprovalItem, _d: ApprovalDecision) => (a.id === "A" ? d.promise : Promise.resolve<DecideResult>({ ok: true })))
    const { rerender } = render(<ApprovalCard approval={item({ id: "A" })} onDecide={onDecide} onRefresh={onRefresh} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    rerender(<ApprovalCard approval={item({ id: "B", title: "Request B" })} onDecide={onDecide} onRefresh={onRefresh} />)
    // B starts clean.
    expect((screen.getByRole("button", { name: "Approve once" }) as HTMLButtonElement).disabled).toBe(false)
    d.resolve(result)
    await flush()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByText("Your answer was sent.")).toBeNull()
    expect(onRefresh).not.toHaveBeenCalled()
    const approve = screen.getByRole("button", { name: "Approve once" }) as HTMLButtonElement
    expect(approve.disabled).toBe(false)
    fireEvent.click(approve)
    await flush()
    expect(onDecide).toHaveBeenCalledTimes(2)
    expect(onDecide.mock.calls[1]![0].id).toBe("B")
  })

  it("A's late result does not unlock a decision already running on B", async () => {
    const a = deferred()
    const b = deferred()
    const onDecide = vi.fn((x: ApprovalItem, _d: ApprovalDecision) => (x.id === "A" ? a.promise : b.promise))
    const { rerender } = render(<ApprovalCard approval={item({ id: "A" })} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    rerender(<ApprovalCard approval={item({ id: "B" })} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }))
    a.resolve({ ok: false, reason: "retry" })
    await flush()
    // B is still in flight: still locked, still announced.
    expect((screen.getByRole("button", { name: "Approve once" }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole("status").textContent).toContain("Sending")
    act(() => {
      screen.getByRole("button", { name: "Deny" }).click()
    })
    expect(onDecide).toHaveBeenCalledTimes(2)
    b.resolve({ ok: true })
    await flush()
    expect(screen.getByText("Your answer was sent.")).toBeTruthy()
  })
})
