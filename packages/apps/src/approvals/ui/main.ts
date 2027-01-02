import "./style.css"
import { poll } from "@agentproto/app-client/poll"
import { approvalIdFromSearch, inboxUnavailable, readInbox, singleRequestView, type SingleRequestView } from "@agentproto/approval-ui/read"
import { emptyText, HISTORY_NOTE, MORE_NOTE, problemText, renderEntry, renderSingle, unreadableText, type DecisionPanel, type Tab } from "./render.js"
import { answersTheShownAct, appIdOfPath, cardKeyOfSearch, createDecider, proofOf } from "./decide.js"
import { createStore, sourceOf, type Outcome, type Source } from "./state.js"
import { createRulesClient, takeCode, type Problem } from "./rules-client.js"
import { GRANT_NOTE, problemTextFor, renderPreview, renderRules } from "./rules-render.js"
import { esc } from "./render.js"
import { createDraftController } from "./draft-controller.js"
import { cardForm, DRAFT_LIFE_NOTE, EMPTY_FORM, notifyNoteFor, removalForm, SEND_NOTE, type FormValues } from "./draft-model.js"
import { realDoc } from "./draft-dom.js"
import { paintDraft } from "./draft-view.js"
import type { Verdict } from "./draft-read.js"

const INBOX = "/approvals/inbox"
type Shown = Tab | "rules"
const TABS: readonly Shown[] = ["pending", "questions", "history", "rules"]

/** The one request a card's link names (`?approval=<id>`), if any: that page shows it instead of the list. */
const SINGLE = approvalIdFromSearch(window.location.search)

/** The signed proof Telegram put in the fragment: read before the next line erases it, and kept in this page's memory only. */
const LAUNCH_HASH = window.location.hash

// The one-time code of the address is taken, and the fragment erased, before anything else runs: it never stays in the address bar or the history.
const CODE = takeCode(window.location, window.history)
/** The problems after which the grant is over: the rules and the preview shown are removed. */
const GRANT_OVER: readonly Problem[] = ["required", "code-used", "code-expired", "code-invalid", "code-lost", "ended", "invalid"]
type Panel = { kind: "idle" } | { kind: "loading" } | { kind: "html"; html: string } | { kind: "problem"; problem: Problem; message?: string }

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
  // A card's "Voir" names ONE request: that page shows it and what became of it, never the list (and never a blank page).
  if (SINGLE !== undefined) {
    showSingle(listEl, noteEl, statusEl, moreEl, SINGLE)
    return
  }
  const store = createStore()
  let tab: Shown = CODE !== undefined ? "rules" : "pending"
  const rulesEl = getEl("rules")
  const rulesOut = getEl("rules-out")
  const previewOut = getEl("preview-out")
  getEl("rules-note").textContent = GRANT_NOTE
  // The token lives in this closure only: no storage, no cookie, no address. A reload loses it.
  const client = createRulesClient((path, init) => fetch(path, init), CODE)
  const draftOut = getEl("draft-out")
  getEl("draft-note").textContent = `${SEND_NOTE} ${DRAFT_LIFE_NOTE}`
  const dom = realDoc(document, draftOut)
  const draft = createDraftController(client, { set: (run, ms) => setTimeout(run, ms), clear: h => clearTimeout(h as ReturnType<typeof setTimeout>) },
    v => paintDraft(dom.doc, dom.host, v, { send: () => void draft.send(), cancel: () => void draft.cancel() }))
  const field = (id: string): HTMLInputElement => getEl(id) as HTMLInputElement
  const formValues = (): FormValues => ({
    kind: field("draft-kind").value === "remove" ? "remove" : "set",
    layerKind: field("draft-layer-kind").value === "group" ? "group" : field("draft-layer-kind").value === "agent" ? "agent" : field("draft-layer-kind").value === "defaults" ? "defaults" : "",
    layerName: field("draft-layer-name").value, target: field("draft-target").value,
    verdict: (["allow", "notify", "deny"].includes(field("draft-verdict").value) ? field("draft-verdict").value : "ask") as Verdict,
    responders: field("draft-responders").value, exception: field("draft-exception").value,
    previewAgent: field("draft-preview-agent").value, previewTarget: field("draft-preview-target").value,
  })
  const noteNotify = (): void => {
    const note = getEl("draft-notify-note")
    note.textContent = notifyNoteFor(field("draft-verdict").value)
    note.hidden = note.textContent === ""
  }
  field("draft-verdict").addEventListener("change", noteNotify)
  /** Fills the form (values only, never sent) so the operator reads it and prepares the draft. */
  function fillForm(f: FormValues): void {
    field("draft-kind").value = f.kind; field("draft-layer-kind").value = f.layerKind; field("draft-layer-name").value = f.layerName
    field("draft-target").value = f.target; field("draft-verdict").value = f.verdict; field("draft-responders").value = f.responders
    field("draft-exception").value = f.exception; field("draft-preview-agent").value = f.previewAgent; field("draft-preview-target").value = f.previewTarget
    noteNotify()
  }
  fillForm(EMPTY_FORM)
  getEl("draft-form").addEventListener("submit", ev => { ev.preventDefault(); void draft.prepare(formValues()) })
  // A rule's "Prepare the removal" button: it fills the form for a removal, and prepares nothing by itself.
  rulesOut.addEventListener("click", ev => {
    const b = (ev.target as Element).closest?.(".prepare-removal") as HTMLElement | null
    if (!b) return
    const f = removalForm({ layerKind: b.dataset.layerKind ?? "", layer: b.dataset.layer ?? "", target: b.dataset.target ?? "" })
    if (f) { fillForm(f); getEl("draft-target").focus() }
  })
  let rulesPanel: Panel = { kind: "idle" }
  let previewPanel: Panel = { kind: "idle" }

  const panelHtml = (p: Panel, idle: string): string =>
    p.kind === "html" ? p.html : p.kind === "loading" ? `<div class="empty">Loading…</div>` : p.kind === "problem" ? `<div class="problem">${esc(problemTextFor(p.problem, p.message))}</div>` : idle
  function paintRules(): void {
    rulesOut.innerHTML = panelHtml(rulesPanel, "")
    previewOut.innerHTML = panelHtml(previewPanel, "")
  }
  async function loadRules(): Promise<void> {
    rulesPanel = { kind: "loading" }
    paintRules()
    const r = await client.rules()
    if (r.ok) rulesPanel = { kind: "html", html: renderRules(r.page) }
    else {
      rulesPanel = { kind: "problem", problem: r.problem }
      if (GRANT_OVER.includes(r.problem)) previewPanel = { kind: "idle" }
    }
    paintRules()
  }
  getEl("preview-form").addEventListener("submit", ev => {
    ev.preventDefault()
    const value = (id: string): string => (getEl(id) as HTMLInputElement).value.trim()
    const agent = value("preview-agent"), target = value("preview-target"), category = value("preview-category")
    if (agent === "" || target === "") return
    previewPanel = { kind: "loading" }
    paintRules()
    void client.preview({ agent, target, ...(category !== "" ? { category } : {}) }).then(r => {
      if (r.ok) previewPanel = { kind: "html", html: renderPreview(r.page) }
      else {
        previewPanel = { kind: "problem", problem: r.problem, ...(r.message !== undefined ? { message: r.message } : {}) }
        // A refused grant removes the rules too: they are not left on screen after the read ended.
        if (GRANT_OVER.includes(r.problem)) { rulesPanel = { kind: "problem", problem: r.problem }; previewPanel = { kind: "problem", problem: r.problem } }
      }
      paintRules()
    })
  })
  // A read that ran out while the page stayed open: the rules go from the screen when the 15 minutes end.
  setInterval(() => {
    if (!client.granted()) draft.grantEnded()
    if ((rulesPanel.kind === "html" || previewPanel.kind === "html") && !client.granted()) {
      rulesPanel = { kind: "problem", problem: "ended" }
      previewPanel = { kind: "idle" }
      paintRules()
    }
  }, 15_000)

  function paint(): void {
    const current = tab
    for (const t of TABS) getEl(`tab-${t}`).setAttribute("aria-selected", String(t === current))
    rulesEl.hidden = current !== "rules"
    draft.seen(current === "rules" && !document.hidden)
    listEl.hidden = current === "rules"
    noteEl.hidden = current === "rules"
    if (current === "rules") {
      moreEl.hidden = true
      statusEl.textContent = ""
      paintRules()
      return
    }
    // `tab` is reassigned by the clicks, so it does not narrow inside the callbacks below: `shown` is the one tab this paint is about.
    const shown: Tab = current
    const v = store.view(shown)
    noteEl.textContent = shown === "history" ? HISTORY_NOTE : ""
    const parts: string[] = []
    if (v.problem !== undefined) parts.push(`<div class="problem" data-problem></div>`)
    if (v.rows.length > 0) parts.push(v.rows.map(e => renderEntry(e, shown)).join(""))
    else if (v.empty) parts.push(`<div class="empty">${emptyText(shown)}</div>`)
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
      if (t === "rules") { void loadRules().then(() => draft.refresh()); return }
      // Opening a tab reads its first page again unless more than that was read (the pages would be lost): a request decided a moment ago shows up.
      const source = sourceOf(t)
      if (!store.view(t).loaded || store.mayAutoRefresh(source)) void load(source)
    })
  }
  document.addEventListener("visibilitychange", () => draft.seen(tab === "rules" && !document.hidden))
  // A card's "Prepare: …" button opens the Rules tab with the form filled in. It sends nothing.
  listEl.addEventListener("click", ev => {
    const b = (ev.target as Element).closest?.(".prepare-rule") as HTMLElement | null
    if (!b) return
    fillForm(cardForm((b.dataset.verdict ?? "ask") as Verdict, b.dataset.target ?? "", b.dataset.agent))
    tab = "rules"
    paint()
    void loadRules().then(() => draft.refresh())
  })
  getEl("refresh-btn").addEventListener("click", () => { const t = tab; if (t === "rules") void loadRules().then(() => draft.refresh()); else void load(sourceOf(t)) })
  moreEl.addEventListener("click", () => { const t = tab; if (t !== "rules") void load(sourceOf(t), true) })
  paint()
  // Opened with a code: the rules are read first, at once, while it lasts.
  if (CODE !== undefined) void loadRules().then(() => draft.refresh())
  void load("waiting")
  // What waits changes while the panel is open; the history only on a refresh. Nothing is polled while the panel is hidden.
  // A failed reading makes the callback fail, so `poll`'s backoff slows the next one down (the clicks above ignore the result and never reject).
  poll(async () => {
    if (!store.mayAutoRefresh("waiting")) return
    if (!(await load("waiting"))) throw new Error("the approvals list could not be read")
  }, { intervalMs: 5000, backoff: true })
}

/**
 * The page of one request: what a card's "Voir" opens, and what the card's own button opens inside Telegram. Opened from a card,
 * it exchanges the signed proof once, shows the request the daemon handed back with the act, and offers the two answers — a
 * refusal, a missing request and an unreadable answer each get their own sentence, never an empty list. Opened without a proof
 * (on this machine, from the link), it only reads and says where the request is answered.
 */
/** Where the answer belongs when this page cannot take it: the chat the card was sent to, or the window that asked. */
const ANSWER_ELSEWHERE = "Answer it from the card in your chat, or in the window that asked for it: nothing runs before you answer."

async function postJson(path: string, body: unknown, token?: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    cache: "no-store",
  })
  return { status: res.status, body: await res.json().catch(() => undefined) }
}

function showSingle(listEl: HTMLElement, noteEl: HTMLElement, statusEl: HTMLElement, moreEl: HTMLButtonElement, id: string): void {
  getEl("toolbar").hidden = true
  noteEl.textContent = ""
  statusEl.textContent = ""
  moreEl.hidden = true
  // The proof lives in the Mini App's own window; the app this page belongs to is the one in its address. Either one missing
  // and the page reads only, which is what it did before.
  const appId = appIdOfPath(window.location.pathname)
  const proof = proofOf(window as unknown, LAUNCH_HASH)
  const cardKey = cardKeyOfSearch(window.location.search)
  const decider =
    appId !== undefined && proof !== undefined && cardKey !== undefined
      ? createDecider({
          approvalId: id,
          initData: proof,
          pageKey: cardKey,
          exchange: body => postJson(`/apps/${encodeURIComponent(appId)}/link-auth`, body),
          decide: (body, token) => postJson(`/approvals/${encodeURIComponent(id)}/decision/telegram`, body, token),
        })
      : undefined
  let panel: DecisionPanel = { kind: "none" }
  // What the exchange handed back: a phone cannot read the request again, so this stays on screen after the answer.
  let heldView: SingleRequestView | undefined
  // The view, and the hash of the act it was built from: the page may only answer the act it is showing, so both travel together.
  const read = async (): Promise<{ view: SingleRequestView; payloadHash: string | undefined }> => {
    try {
      const res = await fetch(`/approvals/${encodeURIComponent(id)}`, { headers: { accept: "application/json" }, cache: "no-store" })
      const body = res.ok ? ((await res.json()) as unknown) : undefined
      const act = body !== null && typeof body === "object" ? (body as Record<string, unknown>).payloadHash : undefined
      return { view: singleRequestView(res.status, body), payloadHash: typeof act === "string" && act !== "" ? act : undefined }
    } catch {
      return { view: { kind: "error" }, payloadHash: undefined }
    }
  }
  const show = (view: SingleRequestView): void => { listEl.innerHTML = renderSingle(view, panel) }
  // While the answer is on its way, the page says it is loading: never "could not be read, try again".
  listEl.innerHTML = `<div class="empty">Loading…</div>`
  void (async () => {
    // A page opened inside Telegram shows what the exchange handed back and asks the daemon for nothing else: the direct read
    // here is the one the tunnel refuses, and it is kept for the reader who has no proof — on this machine.
    const shown = await read()
    if (decider === undefined) {
      show(shown.view)
      return
    }
    const out = await decider.exchange()
    const held = out.kind === "ready" ? out.record : undefined
    // No request handed back, no button: a page that cannot show the act cannot answer it. Where the page also read the request
    // itself, the two acts must agree — a page whose request moved while it was opening shows the act in force, and offers nothing.
    const agreed = shown.payloadHash === undefined || answersTheShownAct(out, shown.payloadHash)
    panel = held !== undefined && agreed ? { kind: "ask" } : { kind: "none", ...(out.kind === "refused" ? { note: out.message } : {}) }
    heldView = held === undefined ? undefined : singleRequestView(200, held)
    show(heldView ?? shown.view)
  })()
  listEl.addEventListener("click", ev => {
    const button = (ev.target as Element | null)?.closest?.("[data-decide-answer]") as HTMLElement | null
    if (!button || decider === undefined) return
    const answer = button.getAttribute("data-decide-answer") === "deny" ? "deny" : "approve"
    for (const other of listEl.querySelectorAll<HTMLButtonElement>("[data-decide-answer]")) other.disabled = true
    void (async () => {
      const out = await decider.decide(answer)
      panel = out.kind === "decided" || out.kind === "refused" ? { kind: "state", text: out.kind === "decided" ? out.text : out.message } : { kind: "none", note: ANSWER_ELSEWHERE }
      // What the daemon holds now: its own answer to the decision, else a fresh read, else (through the tunnel) the act on screen.
      const after = out.kind === "decided" ? singleRequestView(200, out.record) : undefined
      const fresh = after?.kind === "shown" ? after : (await read()).view
      show(fresh.kind === "shown" ? fresh : heldView ?? fresh)
    })()
  })
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot)
else boot()
