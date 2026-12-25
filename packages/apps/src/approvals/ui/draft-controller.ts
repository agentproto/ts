/**
 * Runs the Rules tab's draft: prepare, send, cancel, and follow the request. No DOM and no timers of its own: the client, the clock and the
 * scheduler are handed in, so every rule here has a test.
 *
 *   - Nothing here writes a rule. Sending asks for a confirmation elsewhere; the daemon's answer is what the page reports.
 *   - One call at a time (the client queues them); a call made while another is on its way is refused here, not queued behind it.
 *   - The request is followed every 5 seconds while it waits and the tab is in view, one read in flight. The following stops when the request has
 *     an answer, when the tab is left, and when the grant ends; on the way back to the tab it reads ONCE, and goes on only if the request still waits.
 *   - When the grant ends the draft and the request leave the screen, and the page says that a request left waiting may still be answered.
 */
import type { PanelState, RequestPage } from "./draft-read.js"
import { gestureOfForm, type FormValues } from "./draft-model.js"
import type { DraftView, Phase } from "./draft-view.js"
import type { Problem, Result, RulesClient } from "./rules-client.js"

export const FOLLOW_MS = 5000
/** The reads made after an approval that has no result yet: the engine marks a request approved just BEFORE it writes the result. */
export const OUTCOME_READS = 6
/** The problems after which the grant is over. */
export const GRANT_ENDED: readonly Problem[] = ["required", "code-used", "code-expired", "code-invalid", "code-lost", "ended", "invalid"]

const OPTIONAL = ["draft", "request", "problem", "formMessage", "leftOpen", "writing"] as const

/** Equal as data, whatever the order of the keys. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a), kb = Object.keys(b)
  return ka.length === kb.length && ka.every(k => Object.hasOwn(b, k) && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

export interface Scheduler { set(run: () => void, ms: number): unknown; clear(handle: unknown): void }

export interface DraftController {
  view(): DraftView
  /** Prepares a draft from the form. What the form can see is wrong is refused here, and nothing is sent; the daemon judges the rest. */
  prepare(form: FormValues): Promise<void>
  send(): Promise<void>
  cancel(): Promise<void>
  /** Reads where the draft and the request stand (on opening the tab). */
  refresh(): Promise<void>
  /** The tab is in view (true) or is not (false). */
  seen(inView: boolean): void
  /** The grant ended elsewhere (the page's own timer). */
  grantEnded(): void
  stop(): void
}

type Client = Pick<RulesClient, "draftState" | "prepare" | "send" | "cancel">

export function createDraftController(client: Client, schedule: Scheduler, onChange: (v: DraftView) => void): DraftController {
  let state: DraftView = { phase: "idle" }
  let busy = false
  let inView = true
  let timer: unknown
  let reading = false
  let stopped = false
  let outcomeReads = 0

  /** Shows `next` only when it differs from what is shown: a read that finds nothing new repaints nothing (a selection, a scroll and the focus stay). */
  const commit = (next: DraftView): void => {
    if (same(next, state)) return
    state = next
    onChange(state)
  }
  const set = (patch: Partial<DraftView> & { phase?: Phase }): void => {
    // A key given as undefined is taken out, so that a stale draft, request or message never lingers.
    const next: DraftView = { ...state, ...patch, phase: patch.phase ?? state.phase }
    for (const k of OPTIONAL) if (Object.hasOwn(patch, k) && patch[k] === undefined) delete next[k]
    commit(next)
  }
  const phaseOf = (draft: DraftView["draft"], request: RequestPage | undefined): Phase =>
    request?.status === "pending" ? "sent" : request !== undefined && draft === undefined ? "ended" : draft !== undefined ? "ready" : "idle"

  /** Followed while the request waits, and for a few reads after an approval that has no result yet. */
  const following = (): boolean => state.request?.status === "pending" || state.writing === true

  /** After the request changed: a result still missing from an approval is waited for a few reads, then said as it is. */
  function settle(): void {
    const r = state.request
    if (r?.status === "approved" && r.outcome === undefined) {
      if (outcomeReads < OUTCOME_READS) { outcomeReads++; set({ writing: true }); return }
      set({ writing: undefined })
      return
    }
    outcomeReads = 0
    set({ writing: undefined })
  }

  function clearTimer(): void { if (timer !== undefined) { schedule.clear(timer); timer = undefined } }
  function arm(): void {
    clearTimer()
    if (stopped || !inView || !following()) return
    timer = schedule.set(() => { timer = undefined; void follow() }, FOLLOW_MS)
  }

  /** The grant is over: nothing shown stays, and a request left waiting is said so. */
  function over(problem: Problem): void {
    clearTimer()
    const open = state.request?.status === "pending" ? state.request.id : undefined
    commit({ phase: "ended", problem: { problem }, ...(open !== undefined ? { leftOpen: open } : {}) })
  }

  /** Applies what a call came back with. Returns false when it failed (the view says why). */
  function failed<T>(r: Result<T>): r is Extract<Result<T>, { ok: false }> {
    if (r.ok) return false
    if (GRANT_ENDED.includes(r.problem)) { over(r.problem); return true }
    set({ problem: { problem: r.problem, ...(r.code !== undefined ? { code: r.code } : {}), ...(r.message !== undefined ? { message: r.message } : {}) } })
    return true
  }

  function absorb(s: PanelState): void {
    const { draft, request } = s
    set({ draft, request, problem: undefined, formMessage: undefined, leftOpen: undefined, phase: phaseOf(draft, request) })
    settle()
  }

  async function follow(): Promise<void> {
    if (reading || stopped || !inView || !following()) return
    reading = true
    try {
      const r = await client.draftState()
      if (stopped) return
      if (failed(r)) { if (state.phase !== "ended") arm(); return }
      absorb(r.page)
    } finally { reading = false }
    arm()
  }

  return {
    view: () => state,
    async prepare(form) {
      if (busy) return
      const g = gestureOfForm(form)
      if (!g.ok) { set({ formMessage: g.message, problem: undefined }); return }
      busy = true
      set({ phase: "preparing", formMessage: undefined, problem: undefined, leftOpen: undefined })
      try {
        const r = await client.prepare(g.gesture)
        if (failed(r)) { if (state.phase === "preparing") set({ phase: phaseOf(state.draft, state.request) }); return }
        set({ draft: r.page, problem: undefined, phase: phaseOf(r.page, state.request) })
      } finally { busy = false }
    },
    async send() {
      if (busy || state.draft === undefined) return
      busy = true
      set({ phase: "sending", problem: undefined })
      try {
        const r = await client.send()
        if (failed(r)) { if (state.phase === "sending") set({ phase: phaseOf(state.draft, state.request) }); return }
        set({ request: r.page, problem: undefined, phase: phaseOf(state.draft, r.page) })
        settle()
        arm()
      } finally { busy = false }
    },
    async cancel() {
      if (busy || state.request?.status !== "pending") return
      busy = true
      set({ phase: "cancelling", problem: undefined })
      try {
        const r = await client.cancel()
        if (failed(r)) { if (state.phase === "cancelling") set({ phase: phaseOf(state.draft, state.request) }); return }
        clearTimer()
        set({ request: r.page, problem: undefined, phase: phaseOf(state.draft, r.page) })
      } finally { busy = false }
    },
    async refresh() {
      if (busy) return
      busy = true
      try {
        const r = await client.draftState()
        if (failed(r)) return
        absorb(r.page)
        arm()
      } finally { busy = false }
    },
    seen(v) {
      const was = inView
      inView = v
      if (!v) { clearTimer(); return }
      if (!was && following()) void follow()
    },
    grantEnded() { if (state.draft !== undefined || state.request !== undefined) over("ended") },
    stop() { stopped = true; clearTimer() },
  }
}
