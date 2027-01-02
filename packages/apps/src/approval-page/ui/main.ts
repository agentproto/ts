/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * The approval PAGE app: the one request a card's button names, and its two answers.
 *
 * This page is public — it is opened from a chat, so anyone holding the address loads it — and it has nothing of its own to serve.
 * Every fact it shows comes back from ONE exchange: the signed proof of the person looking, traded for a session bound to that
 * act. Without that session it shows no request at all: no list, no rules, no settings, and no direct read of the request (that
 * read is the one a tunnel refuses, and it would hand a stranger the act before any identity).
 */
import "../../approvals/ui/style.css"
import { approvalIdFromSearch, singleRequestView, type SingleRequestView } from "@agentproto/approval-ui/read"
import { answersTheShownAct, appIdOfPath, cardKeyOfSearch, createDecider, proofOf } from "../../approvals/ui/decide.js"
import { renderSingle, type DecisionPanel } from "../../approvals/ui/render.js"

/** The one request this page was opened for (`?approval=<id>`) — never a list. */
const APPROVAL = approvalIdFromSearch(window.location.search)
/** The signed proof Telegram put in the fragment, read before the fragment is erased below. */
const LAUNCH_HASH = window.location.hash

/** Said whenever this page has nothing it may show: it is not a list, and it names the only door there is. */
const OPEN_FROM_CARD = "Open this page from the card in your chat: it shows one request, and only someone the card was sent to can answer it."
/** Said after an answer this page could not take: the session is spent, and a fresh one comes from the card. */
const ASK_AGAIN = "This page can no longer answer it: open it again from the card."

function el(id: string): HTMLElement {
  const found = document.getElementById(id)
  if (found === null) throw new Error(`approval page: missing #${id}`)
  return found
}

async function postJson(path: string, body: unknown, token?: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    cache: "no-store",
  })
  return { status: res.status, body: await res.json().catch(() => undefined) }
}

/** The act a record belongs to, when it carries one: what the page may answer, and nothing else. */
function hashOf(record: unknown): string | undefined {
  const hash = record !== null && typeof record === "object" ? (record as Record<string, unknown>).payloadHash : undefined
  return typeof hash === "string" && hash !== "" ? hash : undefined
}

function boot(): void {
  const listEl = el("list")
  const noteEl = el("note")
  // The proof has been read: the fragment carrying it goes now, so it is never in the address bar, in the history entry, or in
  // anything the page later reaches for. What stays is the request's id and the card's own value — neither proves anybody.
  if (LAUNCH_HASH !== "") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  // The app this page is served by is the one in its address; the proof is Telegram's, and the card's own value names the request.
  const appId = appIdOfPath(window.location.pathname)
  const proof = proofOf(window as unknown, LAUNCH_HASH)
  const cardKey = cardKeyOfSearch(window.location.search)
  if (APPROVAL === undefined || appId === undefined || proof === undefined || cardKey === undefined) {
    noteEl.textContent = OPEN_FROM_CARD
    return
  }
  const decider = createDecider({
    approvalId: APPROVAL,
    initData: proof,
    pageKey: cardKey,
    exchange: body => postJson(`/apps/${encodeURIComponent(appId)}/link-auth`, body),
    decide: (body, token) => postJson(`/approvals/${encodeURIComponent(APPROVAL)}/decision/telegram`, body, token),
  })
  let panel: DecisionPanel = { kind: "none" }
  let shown: SingleRequestView | undefined
  const show = (): void => {
    listEl.innerHTML = shown === undefined ? "" : renderSingle(shown, panel)
  }
  // While the exchange is on its way, the page says it is loading: never "nothing to show".
  listEl.innerHTML = `<div class="empty">Loading…</div>`
  void (async () => {
    const out = await decider.exchange()
    const held = out.kind === "ready" ? out.record : undefined
    // Only an act the session was bound to may be answered. Anything else — a record the daemon did not bind, an act that moved —
    // shows, and offers nothing.
    panel =
      held !== undefined && answersTheShownAct(out, hashOf(held))
        ? { kind: "ask" }
        : { kind: "none", ...(out.kind === "refused" ? { note: out.message } : {}) }
    shown = held === undefined ? undefined : singleRequestView(200, held)
    if (shown === undefined) {
      noteEl.textContent = out.kind === "refused" ? out.message : OPEN_FROM_CARD
      show()
      return
    }
    noteEl.textContent = ""
    show()
  })()
  listEl.addEventListener("click", ev => {
    const button = (ev.target as Element | null)?.closest?.("[data-decide-answer]") as HTMLElement | null
    if (button === null) return
    const answer = button.getAttribute("data-decide-answer") === "deny" ? "deny" : "approve"
    for (const other of listEl.querySelectorAll<HTMLButtonElement>("[data-decide-answer]")) other.disabled = true
    void (async () => {
      const out = await decider.decide(answer)
      if (out.kind === "decided") {
        // What the daemon holds now comes back with the decision itself: a phone cannot read the request again, and this page reads nothing.
        const after = singleRequestView(200, out.record)
        shown = after.kind === "shown" ? after : shown
        panel = { kind: "state", text: out.text }
      } else if (out.kind === "refused") {
        panel = { kind: "state", text: out.message }
      } else {
        panel = { kind: "none", note: ASK_AGAIN }
      }
      show()
    })()
  })
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot)
else boot()
