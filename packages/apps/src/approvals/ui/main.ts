import "./style.css"
import { poll } from "@agentproto/app-client/poll"
import { inboxUnavailable, readInbox, type InboxEntry } from "@agentproto/approval-ui/read"
import { entriesOf, HISTORY_NOTE, problemText, renderList, type Tab } from "./render.js"

const INBOX = "/approvals/inbox"

function getEl(id: string): HTMLElement {
  const el = document.getElementById(id)
  if (!el) throw new Error(`approvals panel: missing #${id}`)
  return el
}

let tab: Tab = "pending"
let waiting: InboxEntry[] = []
let history: InboxEntry[] = []
let cursor: string | undefined
let problem: string | undefined

function boot(): void {
  const listEl = getEl("list")
  const noteEl = getEl("note")
  const statusEl = getEl("statusbar")
  const moreEl = getEl("more-btn")

  function paint(): void {
    for (const t of ["pending", "questions", "history"] as const) getEl(`tab-${t}`).setAttribute("aria-selected", String(t === tab))
    noteEl.textContent = tab === "history" ? HISTORY_NOTE : ""
    const shown = tab === "history" ? history : entriesOf({ items: waiting }, tab)
    listEl.innerHTML = problem !== undefined ? `<div class="problem"></div>` : renderList(shown, tab)
    if (problem !== undefined) listEl.firstElementChild!.textContent = problem
    moreEl.hidden = !(tab === "history" && cursor !== undefined && problem === undefined)
  }

  async function read(query: string): Promise<{ items: InboxEntry[]; next?: string } | undefined> {
    try {
      // The browser says `Sec-Fetch-Site: same-origin` itself; the daemon serves this one path on this origin and nothing else.
      const res = await fetch(`${INBOX}${query}`, { headers: { accept: "application/json" }, cache: "no-store" })
      if (!res.ok) { problem = problemText(inboxUnavailable(res.status), res.status); return undefined }
      const page = readInbox(await res.json())
      if (page.malformed) { problem = problemText("unreadable"); return undefined }
      problem = undefined
      return { items: page.items, ...(page.nextCursor !== undefined ? { next: page.nextCursor } : {}) }
    } catch {
      problem = problemText("error")
      return undefined
    }
  }

  async function load(more = false): Promise<void> {
    statusEl.textContent = "Loading…"
    if (tab === "history") {
      const r = await read(`?decided=true&limit=50${more && cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
      if (r) { history = more ? [...history, ...r.items] : r.items; cursor = r.next }
    } else {
      const r = await read("?limit=200")
      if (r) waiting = r.items
    }
    paint()
    statusEl.textContent = problem !== undefined ? "Not up to date" : `Updated ${new Date().toLocaleTimeString()}`
  }

  for (const t of ["pending", "questions", "history"] as const) {
    getEl(`tab-${t}`).addEventListener("click", () => { tab = t; paint(); void load() })
  }
  getEl("refresh-btn").addEventListener("click", () => void load())
  moreEl.addEventListener("click", () => void load(true))
  paint()
  void load()
  // What waits changes while the panel is open; the history only on a refresh. Nothing is polled while the panel is hidden.
  poll(() => (tab === "history" ? undefined : load()), { intervalMs: 5000, backoff: true })
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot)
else boot()
