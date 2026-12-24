import "./style.css"
import { poll } from "@agentproto/app-client/poll"
import { inboxUnavailable, readInbox } from "@agentproto/approval-ui/read"
import { emptyText, HISTORY_NOTE, MORE_NOTE, problemText, renderEntry, unreadableText, type Tab } from "./render.js"
import { createStore, sourceOf, type Outcome, type Source } from "./state.js"

const INBOX = "/approvals/inbox"
const TABS: readonly Tab[] = ["pending", "questions", "history"]

function getEl(id: string): HTMLElement {
  const el = document.getElementById(id)
  if (!el) throw new Error(`approvals panel: missing #${id}`)
  return el
}

function boot(): void {
  const listEl = getEl("list")
  const noteEl = getEl("note")
  const statusEl = getEl("statusbar")
  const moreEl = getEl("more-btn") as HTMLButtonElement
  const store = createStore()
  let tab: Tab = "pending"

  function paint(): void {
    for (const t of TABS) getEl(`tab-${t}`).setAttribute("aria-selected", String(t === tab))
    const v = store.view(tab)
    noteEl.textContent = tab === "history" ? HISTORY_NOTE : ""
    const parts: string[] = []
    if (v.problem !== undefined) parts.push(`<div class="problem" data-problem></div>`)
    if (v.rows.length > 0) parts.push(v.rows.map(e => renderEntry(e, tab)).join(""))
    else if (v.empty) parts.push(`<div class="empty">${emptyText(tab)}</div>`)
    else if (v.more) parts.push(`<div class="empty">${MORE_NOTE}</div>`)
    if (v.unreadable > 0) parts.push(`<div class="empty">${unreadableText(v.unreadable)}</div>`)
    listEl.innerHTML = parts.join("")
    const problemEl = listEl.querySelector("[data-problem]")
    if (problemEl && v.problem !== undefined) problemEl.textContent = v.problem
    if (v.rows.length > 0 && v.more) listEl.insertAdjacentHTML("beforeend", `<div class="empty">${MORE_NOTE}</div>`)
    // The time of the source shown, never of the other one.
    statusEl.textContent = v.problem !== undefined ? "Not up to date" : v.loading && !v.loaded ? "Loading…" : v.updatedAt !== undefined ? `Updated ${v.updatedAt}` : ""
    moreEl.hidden = !v.more
    moreEl.disabled = v.moreDisabled
    moreEl.textContent = v.moreProblem !== undefined ? `Could not load more (${v.moreProblem}). Try again` : "Load more"
  }

  async function read(query: string): Promise<Outcome> {
    try {
      // The browser says `Sec-Fetch-Site: same-origin` itself; the daemon serves this one path on this origin and nothing else.
      const res = await fetch(`${INBOX}${query}`, { headers: { accept: "application/json" }, cache: "no-store" })
      if (!res.ok) return { ok: false, problem: problemText(inboxUnavailable(res.status), res.status) }
      const page = readInbox(await res.json())
      if (page.malformed) return { ok: false, problem: problemText("unreadable") }
      return { ok: true, items: page.items, ...(page.nextCursor !== undefined ? { next: page.nextCursor } : {}), ...(page.unreadable !== undefined ? { unreadable: page.unreadable } : {}) }
    } catch {
      return { ok: false, problem: problemText("error") }
    }
  }

  /** Reads one page. True when it was read (or nothing needed reading); false when the reading failed. Never rejects. */
  async function load(source: Source, more = false): Promise<boolean> {
    const began = store.start(source, more)
    if (!began) return true
    paint()
    const base = source === "history" ? "?decided=true&limit=50" : "?limit=200"
    const read1 = await read(`${base}${began.cursor ? `&cursor=${encodeURIComponent(began.cursor)}` : ""}`)
    const outcome: Outcome = read1.ok ? { ...read1, at: new Date().toLocaleTimeString() } : read1
    if (!store.finish(source, began.token, more, outcome)) return true
    paint()
    return outcome.ok
  }

  for (const t of TABS) {
    getEl(`tab-${t}`).addEventListener("click", () => {
      tab = t
      paint()
      // Opening a tab reads its first page again unless more than that was read (the pages would be lost): a request decided a moment ago shows up.
      const source = sourceOf(t)
      if (!store.view(t).loaded || store.mayAutoRefresh(source)) void load(source)
    })
  }
  getEl("refresh-btn").addEventListener("click", () => void load(sourceOf(tab)))
  moreEl.addEventListener("click", () => void load(sourceOf(tab), true))
  paint()
  void load("waiting")
  // What waits changes while the panel is open; the history only on a refresh. Nothing is polled while the panel is hidden.
  // A failed reading makes the callback fail, so `poll`'s backoff slows the next one down (the clicks above ignore the result and never reject).
  poll(async () => {
    if (!store.mayAutoRefresh("waiting")) return
    if (!(await load("waiting"))) throw new Error("the approvals list could not be read")
  }, { intervalMs: 5000, backoff: true })
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot)
else boot()
