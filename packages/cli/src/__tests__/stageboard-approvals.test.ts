// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * The stage board answers a parked approval with `workflow_escalation_resolve`, which needs the run id. A refusal and a lost
 * answer are two messages, the status is read again after both, and the buttons are off while the call is in flight.
 */
import { describe, it, expect, afterEach, vi } from "vitest"

import { mountStageBoard } from "../stageboard/stageboard.js"

type Call = { name: string; args: Record<string, unknown> }

const row = { runId: "wfrun_1", approvalId: "appr_1", stepId: "review", prompt: "Look at it" }
const text = (v: unknown) => ({ content: [{ type: "text", text: JSON.stringify(v) }] })

function setup(opts: { rows?: unknown[]; resolve?: (args: Record<string, unknown>) => Promise<unknown>; status?: () => Promise<unknown> } = {}) {
  const calls: Call[] = []
  const host = document.createElement("div")
  document.body.append(host)
  // A sandboxed page without allow-modals gets null from prompt(): the board must not depend on it.
  ;(window as unknown as { prompt: () => null }).prompt = () => null
  const board = mountStageBoard(host, {
    appId: "demo-app",
    refreshMs: 0,
    callTool: async (name: string, args: Record<string, unknown> = {}) => {
      calls.push({ name, args })
      if (name === "app_tool_call") return text({ snapshot: { stages: {} }, events: [] })
      if (name === "app_status") return opts.status ? opts.status() : text({ awaitingApprovals: opts.rows ?? [row] })
      if (name === "workflow_escalation_resolve") return opts.resolve ? opts.resolve(args) : text({ ok: true })
      throw new Error("unexpected " + name)
    },
  })
  return { host, calls, board }
}
const settle = () => new Promise((r) => setTimeout(r, 0))
const resolves = (calls: Call[]) => calls.filter((c) => c.name === "workflow_escalation_resolve")
const statusReads = (calls: Call[]) => calls.filter((c) => c.name === "app_status").length

afterEach(() => {
  document.body.innerHTML = ""
})

describe("stage board approvals", () => {
  it("sends the run id with the approval id on Approve", async () => {
    const { host, calls } = setup()
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.click()
    await settle()
    expect(resolves(calls)).toHaveLength(1)
    expect(resolves(calls)[0]!.args).toEqual({ runId: "wfrun_1", approvalId: "appr_1", approved: true, who: "human" })
  })

  it("takes who from a field of the board, default human, when prompt() is blocked", async () => {
    const { host, calls } = setup()
    await settle()
    const who = host.querySelector<HTMLInputElement>(".ap-sb-who")!
    expect(who.value).toBe("human")
    who.value = "ana"
    who.dispatchEvent(new Event("input"))
    host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.click()
    await settle()
    expect(resolves(calls)[0]!.args.who).toBe("ana")
  })

  it("opens the rejection form on the right row when two runs share an approval id", async () => {
    const twin = (run: string) => ({ runId: run, approvalId: "appr_same", stepId: "review", prompt: "p" })
    const { host, calls } = setup({ rows: [twin("run_1"), twin("run_2")] })
    await settle()
    const rejects = host.querySelectorAll<HTMLButtonElement>(".ap-sb-reject")
    rejects[0]!.click()
    rejects[1]!.click()
    // the second click moves the form to the second run; it must not be read as a second click on the first
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")
    expect(box).not.toBeNull()
    box!.value = "No"
    box!.dispatchEvent(new Event("input"))
    host.querySelector<HTMLButtonElement>(".ap-sb-reject-send")!.click()
    await settle()
    expect(resolves(calls)).toHaveLength(1)
    expect(resolves(calls)[0]!.args).toMatchObject({ runId: "run_2", approvalId: "appr_same", approved: false, note: "No" })
  })

  it("keeps the note field, its focus and its caret across a refresh", async () => {
    const { host, board } = setup()
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-reject")!.click()
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    box.focus()
    box.value = "Too long"
    box.dispatchEvent(new Event("input"))
    box.setSelectionRange(3, 3)
    await board.refresh()
    await settle()
    const after = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    expect(after).toBe(box)
    expect(document.activeElement).toBe(after)
    expect(after.value).toBe("Too long")
    expect(after.selectionStart).toBe(3)
  })

  it("keeps the previous rows and says so when the status cannot be read again", async () => {
    let fail = false
    const { host, board } = setup({ status: async () => (fail ? Promise.reject(new Error("socket hang up")) : text({ awaitingApprovals: [row] })) })
    await settle()
    expect(host.querySelectorAll(".ap-sb-approval")).toHaveLength(1)
    fail = true
    await board.refresh()
    await settle()
    expect(host.querySelectorAll(".ap-sb-approval")).toHaveLength(1)
    expect(host.textContent).toContain("could not be read")
    fail = false
    await board.refresh()
    await settle()
    expect(host.textContent).not.toContain("could not be read")
  })

  const mk = (id: string) => ({ runId: "run_" + id, approvalId: "appr_" + id, stepId: "review", prompt: "p" })

  it.each([
    ["one new row in front", ["C", "B"]],
    ["two new rows in front", ["C", "D", "B"]],
  ])("sends the rejection to the approval the form was opened on, with %s", async (_name, finalIds) => {
    const opts = { rows: [mk("A"), mk("B")] as unknown[] }
    const { host, calls, board } = setup(opts)
    await settle()
    host.querySelectorAll<HTMLButtonElement>(".ap-sb-reject")[1]!.click()
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    box.focus()
    box.value = "No"
    box.dispatchEvent(new Event("input"))
    opts.rows = [mk("B")]
    await board.refresh()
    opts.rows = finalIds.map(mk)
    await board.refresh()
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-reject-send")!.click()
    await settle()
    expect(resolves(calls)).toHaveLength(1)
    expect(resolves(calls)[0]!.args).toMatchObject({ runId: "run_B", approvalId: "appr_B", approved: false, note: "No" })
  })

  it("sends nothing and says so when the approval is no longer listed", async () => {
    const opts = { rows: [mk("A"), mk("B")] as unknown[] }
    const { host, calls, board } = setup(opts)
    await settle()
    host.querySelectorAll<HTMLButtonElement>(".ap-sb-reject")[1]!.click()
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    box.value = "No"
    box.dispatchEvent(new Event("input"))
    opts.rows = [mk("A")]
    await board.refresh()
    await settle()
    expect(resolves(calls)).toHaveLength(0)
    expect(host.textContent).toContain("no longer waiting")
    expect(host.querySelector(".ap-sb-note")).toBeNull()
  })

  it("does not freeze after a refused answer whose row is gone: a new approval appears on the next refresh", async () => {
    const opts = { rows: [mk("A")] as unknown[] }
    const { host, board } = setup({
      ...opts,
      get rows() {
        return opts.rows
      },
      resolve: async () => {
        opts.rows = []
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "approval_not_pending" }) }] }
      },
    })
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-reject")!.click()
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    box.value = "No"
    box.dispatchEvent(new Event("input"))
    host.querySelector<HTMLButtonElement>(".ap-sb-reject-send")!.click()
    await settle()
    opts.rows = [mk("N")]
    await board.refresh()
    await settle()
    expect(host.textContent).toContain("appr_N")
  })

  it("after a lost rejection whose row is gone: says no answer came back, never that nothing was sent, and closes the form", async () => {
    const opts = { rows: [mk("A")] as unknown[] }
    const { host } = setup({
      get rows() {
        return opts.rows
      },
      resolve: async () => {
        opts.rows = []
        throw new Error("socket hang up")
      },
    })
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-reject")!.click()
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    box.value = "No"
    box.dispatchEvent(new Event("input"))
    host.querySelector<HTMLButtonElement>(".ap-sb-reject-send")!.click()
    await settle()
    expect(host.textContent).toContain("No answer came back")
    expect(host.textContent).not.toContain("Nothing was sent")
    expect(host.querySelector(".ap-sb-note")).toBeNull()
  })

  it("after a refused rejection whose row is gone: the refusal reason stays on screen", async () => {
    const opts = { rows: [mk("A")] as unknown[] }
    const { host } = setup({
      get rows() {
        return opts.rows
      },
      resolve: async () => {
        opts.rows = []
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "approval_not_pending", message: "already settled" }) }] }
      },
    })
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-reject")!.click()
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    box.value = "No"
    box.dispatchEvent(new Event("input"))
    host.querySelector<HTMLButtonElement>(".ap-sb-reject-send")!.click()
    await settle()
    expect(host.textContent).toContain("already settled")
    expect(host.textContent).not.toContain("Nothing was sent")
    expect(host.querySelector(".ap-sb-note")).toBeNull()
  })

  it("keeps the focus in the name field across a refresh", async () => {
    const { host, board } = setup()
    await settle()
    const who = host.querySelector<HTMLInputElement>(".ap-sb-who")!
    who.focus()
    who.value = "an"
    who.dispatchEvent(new Event("input"))
    await board.refresh()
    await settle()
    expect(host.querySelector(".ap-sb-who")).toBe(who)
    expect(document.activeElement).toBe(who)
    expect(who.value).toBe("an")
  })

  it("still means none when app_status has no awaitingApprovals", async () => {
    const { host } = setup({ status: async () => text({}) })
    await settle()
    expect(host.querySelectorAll(".ap-sb-approval")).toHaveLength(0)
    expect(host.textContent).not.toContain("could not be read")
  })

  it("sends nothing and says why when the row has no run id", async () => {
    const { host, calls } = setup({ rows: [{ approvalId: "appr_2" }] })
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.click()
    await settle()
    expect(resolves(calls)).toHaveLength(0)
    expect(host.querySelector(".ap-sb-error")!.textContent).toContain("no run id")
  })

  it("tells a refusal from a lost answer, and reads the status again after both", async () => {
    const refused = setup({ resolve: async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "approval_not_pending", message: "not pending" }) }] }) })
    await settle()
    const before = statusReads(refused.calls)
    refused.host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.click()
    await settle()
    const refusedText = refused.host.querySelector(".ap-sb-error")!.textContent!
    expect(refusedText).toContain("refused")
    expect(refusedText).toContain("not pending")
    expect(statusReads(refused.calls)).toBeGreaterThan(before)

    const lost = setup({ resolve: async () => Promise.reject(new Error("socket hang up")) })
    await settle()
    const beforeLost = statusReads(lost.calls)
    lost.host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.click()
    await settle()
    const lostText = lost.host.querySelector(".ap-sb-error")!.textContent!
    expect(lostText).toContain("No answer came back")
    expect(lostText).not.toContain("refused")
    expect(statusReads(lost.calls)).toBeGreaterThan(beforeLost)
  })

  it("blocks both buttons while the call is in flight and sends once", async () => {
    let release: (v: unknown) => void = () => undefined
    const { host, calls } = setup({ resolve: () => new Promise((r) => (release = r)) })
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.click()
    await settle()
    expect(host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>(".ap-sb-reject")!.disabled).toBe(true)
    host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.click()
    await settle()
    expect(resolves(calls)).toHaveLength(1)
    release(text({ ok: true }))
    await settle()
    expect(host.querySelector<HTMLButtonElement>(".ap-sb-approve")!.disabled).toBe(false)
  })

  it("rejects only with a note, and sends approved false with it", async () => {
    const { host, calls } = setup()
    await settle()
    host.querySelector<HTMLButtonElement>(".ap-sb-reject")!.click()
    const send = () => host.querySelector<HTMLButtonElement>(".ap-sb-reject-send")!
    expect(send().disabled).toBe(true)
    const box = host.querySelector<HTMLTextAreaElement>(".ap-sb-note")!
    box.value = "Too long"
    box.dispatchEvent(new Event("input"))
    expect(send().disabled).toBe(false)
    send().click()
    await settle()
    expect(resolves(calls)).toHaveLength(1)
    expect(resolves(calls)[0]!.args).toEqual({ runId: "wfrun_1", approvalId: "appr_1", approved: false, who: "human", note: "Too long" })
    vi.restoreAllMocks()
  })
})
