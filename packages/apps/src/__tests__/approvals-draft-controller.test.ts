/** The draft's run: prepare, send, cancel, follow. A fake client and a fake clock: no network, no timer. Every value is invented. */
import { describe, expect, it } from "vitest"

import { readDraft, readRequest, type DraftPage, type PanelState, type RequestPage } from "../approvals/ui/draft-read.js"
import { EMPTY_FORM } from "../approvals/ui/draft-model.js"
import { FOLLOW_MS, OUTCOME_READS, createDraftController, type Scheduler } from "../approvals/ui/draft-controller.js"
import type { Problem, Result } from "../approvals/ui/rules-client.js"
import type { DraftView } from "../approvals/ui/draft-view.js"
import { REQ_ID, draftOf, requestOf } from "./approvals-draft-fixtures.js"

const D = readDraft(draftOf())!
const R = (over: Record<string, unknown> = {}): RequestPage => readRequest(requestOf(over))!
const ok = <T>(page: T): Result<T> => ({ ok: true, page })
const no = (problem: Problem, code?: string, message?: string): Result<never> => ({ ok: false, problem, ...(code ? { code } : {}), ...(message ? { message } : {}) })

function rig(script: { state?: Array<Result<PanelState>>; prepare?: Array<Result<DraftPage>>; send?: Array<Result<RequestPage>>; cancel?: Array<Result<RequestPage>> } = {}) {
  const calls: string[] = []
  const next = <T>(name: string, list: Array<Result<T>> | undefined, dflt: Result<T>): Result<T> => { calls.push(name); return list?.shift() ?? dflt }
  const client = {
    draftState: async () => next("state", script.state, ok<PanelState>({})),
    prepare: async (g: unknown) => { void g; return next("prepare", script.prepare, ok(D)) },
    send: async () => next("send", script.send, ok(R())),
    cancel: async () => next("cancel", script.cancel, ok(R({ status: "cancelled" }))),
  }
  const timers = new Map<number, () => void>()
  let id = 0
  const schedule: Scheduler = { set: run => { timers.set(++id, run); return id }, clear: h => void timers.delete(h as number) }
  const seen: DraftView[] = []
  const c = createDraftController(client, schedule, v => seen.push(v))
  const fire = async (): Promise<void> => { const [h, run] = [...timers][0] ?? []; if (h === undefined) return; timers.delete(h); run!(); await Promise.resolve(); await new Promise(r => setTimeout(r, 0)) }
  return { c, calls, timers, seen, fire }
}
const form = { ...EMPTY_FORM, layerKind: "defaults" as const, target: "app:crm/send_mail" }

describe("preparing", () => {
  it("refuses a form the daemon would refuse, without a call", async () => {
    const t = rig()
    await t.c.prepare({ ...form, target: "" })
    expect(t.calls).toEqual([])
    expect(t.c.view().formMessage).toMatch(/Name the tool/)
  })
  it("shows the draft it prepared, ready to send, and writes nothing", async () => {
    const t = rig()
    await t.c.prepare(form)
    expect(t.calls).toEqual(["prepare"])
    expect(t.c.view()).toMatchObject({ phase: "ready", draft: { id: "drf_1" } })
    expect(t.seen.map(v => v.phase)).toContain("preparing")
  })
  it("says why a refusal was one, keeps the draft it had, and does not end the grant", async () => {
    const t = rig({ prepare: [ok(D), no("refused", "no_change", "this changes nothing")] })
    await t.c.prepare(form)
    await t.c.prepare(form)
    expect(t.c.view()).toMatchObject({ phase: "ready", draft: { id: "drf_1" }, problem: { problem: "refused", code: "no_change" } })
  })
})

describe("sending", () => {
  it("sends the draft that is shown, and only that", async () => {
    const t = rig()
    await t.c.send()
    expect(t.calls).toEqual([])
    await t.c.prepare(form)
    await t.c.send()
    expect(t.calls).toEqual(["prepare", "send"])
    expect(t.c.view()).toMatchObject({ phase: "sent", request: { id: REQ_ID, status: "pending" } })
  })
  it("a refusal says why and leaves the draft", async () => {
    const t = rig({ send: [no("refused", "panel_request_open", "a request from the panel is still waiting")] })
    await t.c.prepare(form)
    await t.c.send()
    expect(t.c.view()).toMatchObject({ phase: "ready", draft: { id: "drf_1" }, problem: { code: "panel_request_open" } })
  })
  it("makes one call at a time: a second press while one is on its way does nothing", async () => {
    const t = rig()
    await t.c.prepare(form)
    await Promise.all([t.c.send(), t.c.send()])
    expect(t.calls.filter(x => x === "send")).toHaveLength(1)
  })
})

describe("following the request", () => {
  async function sent() {
    const t = rig()
    await t.c.prepare(form)
    await t.c.send()
    return t
  }
  it("reads every five seconds while the request waits, one read at a time, and stops at an answer", async () => {
    const t = await sent()
    expect(t.timers.size).toBe(1)
    expect(FOLLOW_MS).toBe(5000)
    const t2 = rig({ state: [ok({ draft: D, request: R() }), ok({ draft: D, request: R({ status: "approved", outcome: { applied: true } }) })] })
    await t2.c.prepare(form); await t2.c.send()
    await t2.fire()
    expect(t2.c.view().request?.status).toBe("pending")
    expect(t2.timers.size).toBe(1)
    await t2.fire()
    expect(t2.c.view().request?.status).toBe("approved")
    expect(t2.timers.size).toBe(0)
    expect(t2.calls.filter(x => x === "state")).toHaveLength(2)
  })
  it("stops when the tab is left and reads once on the way back, then goes on only if it still waits", async () => {
    const t = rig({ state: [ok({ draft: D, request: R() }), ok({ draft: D, request: R() })] })
    await t.c.prepare(form); await t.c.send()
    t.c.seen(false)
    expect(t.timers.size).toBe(0)
    t.c.seen(true)
    await new Promise(r => setTimeout(r, 0))
    expect(t.calls.filter(x => x === "state")).toHaveLength(1)
    expect(t.timers.size).toBe(1)
    const t2 = rig({ state: [ok({ draft: D, request: R({ status: "denied" }) })] })
    await t2.c.prepare(form); await t2.c.send()
    t2.c.seen(false); t2.c.seen(true)
    await new Promise(r => setTimeout(r, 0))
    expect(t2.timers.size).toBe(0)
    expect(t2.c.view().request?.status).toBe("denied")
  })
  it("does not follow a request that has no wait left, nor read when nothing was sent", async () => {
    const t = rig()
    t.c.seen(false); t.c.seen(true)
    await new Promise(r => setTimeout(r, 0))
    expect(t.calls).toEqual([])
  })
  it("when the grant ends, shows neither draft nor request, and says the request may still be answered", async () => {
    const t = rig({ state: [no("ended")] })
    await t.c.prepare(form); await t.c.send()
    await t.fire()
    expect(t.c.view()).toMatchObject({ phase: "ended", problem: { problem: "ended" }, leftOpen: REQ_ID })
    expect(t.c.view().draft).toBeUndefined()
    expect(t.c.view().request).toBeUndefined()
    expect(t.timers.size).toBe(0)
  })
  it("ends the same way when the page's own timer says the grant is over", async () => {
    const t = await sent()
    t.c.grantEnded()
    expect(t.c.view()).toMatchObject({ phase: "ended", leftOpen: REQ_ID })
  })
  it("a failed read keeps what is shown and tries again", async () => {
    const t = rig({ state: [no("error")] })
    await t.c.prepare(form); await t.c.send()
    await t.fire()
    expect(t.c.view().request?.status).toBe("pending")
    expect(t.timers.size).toBe(1)
  })
})

describe("cancelling", () => {
  it("cancels the request that waits, stops the following, and says the daemon's status", async () => {
    const t = rig()
    await t.c.prepare(form); await t.c.send()
    await t.c.cancel()
    expect(t.calls).toContain("cancel")
    expect(t.c.view().request?.status).toBe("cancelled")
    expect(t.timers.size).toBe(0)
  })
  it("says a cancel is on its way, and comes back to the waiting request when it fails", async () => {
    const t = rig({ cancel: [no("error")] })
    await t.c.prepare(form)
    await t.c.send()
    await t.c.cancel()
    expect(t.seen.map(v => v.phase)).toContain("cancelling")
    expect(t.c.view()).toMatchObject({ phase: "sent", request: { status: "pending" }, problem: { problem: "error" } })
  })
  it("asks nothing of the daemon when no request waits", async () => {
    const t = rig()
    await t.c.cancel()
    expect(t.calls).toEqual([])
  })
})

describe("opening the tab", () => {
  it("shows what the daemon holds for this grant: a draft, and a request that was sent before", async () => {
    const t = rig({ state: [ok({ draft: D, request: R() })] })
    await t.c.refresh()
    expect(t.c.view()).toMatchObject({ phase: "sent", draft: { id: "drf_1" }, request: { id: REQ_ID } })
    expect(t.timers.size).toBe(1)
  })
  it("says so when the daemon refuses the read for good", async () => {
    const t = rig({ state: [no("required")] })
    await t.c.refresh()
    expect(t.c.view()).toMatchObject({ phase: "ended", problem: { problem: "required" } })
  })
})

describe("an approval whose result is not there yet", () => {
  const approved = (over: Record<string, unknown> = {}) => ok<PanelState>({ draft: D, request: R({ status: "approved", ...over }) })
  it("is followed a few reads more, said as waiting, and the result is shown as soon as it comes", async () => {
    const t = rig({ state: [approved(), approved(), approved({ outcome: { applied: true } })] })
    await t.c.prepare(form); await t.c.send()
    await t.fire()
    expect(t.c.view()).toMatchObject({ writing: true, request: { status: "approved" } })
    expect(t.timers.size).toBe(1)
    await t.fire()
    expect(t.c.view().writing).toBe(true)
    await t.fire()
    expect(t.c.view().writing).toBeUndefined()
    expect(t.c.view().request?.outcome).toEqual({ applied: true })
    expect(t.timers.size).toBe(0)
  })
  it("gives up after the ceiling and says the result as it is: not known", async () => {
    const t = rig({ state: Array.from({ length: 20 }, () => approved()) })
    await t.c.prepare(form); await t.c.send()
    let reads = 0
    while (t.timers.size > 0 && reads < 20) { await t.fire(); reads++ }
    expect(reads).toBe(OUTCOME_READS + 1)
    expect(t.c.view().writing).toBeUndefined()
    expect(t.c.view().request?.outcome).toBeUndefined()
    expect(t.timers.size).toBe(0)
  })
  it("does not wait for a refusal, which has no result to write", async () => {
    const t = rig({ state: [ok({ draft: D, request: R({ status: "denied" }) })] })
    await t.c.prepare(form); await t.c.send()
    await t.fire()
    expect(t.c.view().writing).toBeUndefined()
    expect(t.timers.size).toBe(0)
  })
})

describe("repainting", () => {
  it("is done only when what is shown changed: a read that finds the same state repaints nothing", async () => {
    const t = rig({ state: [ok({ draft: D, request: R() }), ok({ draft: D, request: R() }), ok({ draft: D, request: R() })] })
    await t.c.prepare(form); await t.c.send()
    const before = t.seen.length
    await t.fire(); await t.fire(); await t.fire()
    expect(t.calls.filter(x => x === "state")).toHaveLength(3)
    expect(t.seen.length).toBe(before)
    expect(t.timers.size).toBe(1)
  })
  it("is done when the request moves on", async () => {
    const t = rig({ state: [ok({ draft: D, request: R({ status: "denied" }) })] })
    await t.c.prepare(form); await t.c.send()
    const before = t.seen.length
    await t.fire()
    expect(t.seen.length).toBeGreaterThan(before)
  })
})
