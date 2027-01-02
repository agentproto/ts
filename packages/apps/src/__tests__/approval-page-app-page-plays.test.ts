/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @vitest-environment jsdom
/**
 * The approval page app itself, played on the page this app actually serves.
 *
 * Two things matter here and neither is visible to a unit test of its parts: this page asks the daemon for nothing except the one
 * exchange and the one answer (no list, no rules, no direct read of the request), and it shows nothing at all until that exchange
 * has handed it the act — a page anyone with the address can load must not leak one.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

const html = readFileSync(join(import.meta.dirname, "../approval-page/ui/index.html"), "utf8")
const body = html.slice(html.indexOf("<body"), html.lastIndexOf("</body>")).replace(/<body[^>]*>/, "").replace(/<script[\s\S]*?<\/script>/g, "")
const record = (overrides: Record<string, unknown> = {}) => ({
  id: "apr_1",
  title: "T",
  kind: "send",
  status: "pending",
  channels: ["telegram"],
  payloadHash: "hash-A",
  preview: { summary: "THE-ACT" },
  requestedAt: "2027-01-01T21:49:04.000Z",
  expiresAt: "2027-01-01T21:59:04.000Z",
  ...overrides,
})
const PROOF = "#tgWebAppData=" + encodeURIComponent("user=x&hash=aa") + "&tgWebAppVersion=8.0"
/** The address a card's button carries: the page app, the request, the card's own value, and Telegram's proof Telegram appends. */
const CARD = "/apps/@agentproto%2Fapproval-page/ui/?approval=apr_1&k=0123456789abcdef"
/** The same page, as the tunnel hands it to a phone: the device route in front of the app path. */
const THROUGH_THE_TUNNEL = "/d/route-9" + CARD
const OPENED = CARD + PROOF

interface Sent {
  path: string
  body: Record<string, unknown>
}

/** Play the page at `address`, with `exchange` answering the one door this page may knock on. */
async function play(address: string, exchange: (() => [unknown, number]) | undefined) {
  vi.resetModules()
  document.body.innerHTML = body
  history.replaceState(null, "", address)
  const sent: Sent[] = []
  /** Every request this page made that is NOT the exchange or the answer: there must be none. */
  const others: string[] = []
  vi.stubGlobal("fetch", async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST" && path.endsWith("/link-auth")) {
      sent.push({ path, body: JSON.parse(init.body!) as Record<string, unknown> })
      const [json, status] = (exchange ?? (() => [{ ok: false }, 400] as [unknown, number]))()
      return new Response(JSON.stringify(json), { status })
    }
    if (init?.method === "POST" && path.includes("/decision/")) {
      sent.push({ path, body: JSON.parse(init.body!) as Record<string, unknown> })
      return new Response(JSON.stringify(record({ status: "approved" })), { status: 200 })
    }
    others.push(`${init?.method ?? "GET"} ${path}`)
    return new Response("{}", { status: 404 })
  })
  await import("../approval-page/ui/main.js")
  const list = document.getElementById("list")!
  const note = document.getElementById("note")!
  await vi.waitFor(() => expect(list.textContent).not.toContain("Loading"))
  return { list, note, sent, others, button: () => list.querySelector<HTMLElement>('[data-decide-answer="approve"]') }
}

describe("the approval page app, played", () => {
  it("asks for nothing and shows nothing without the card's proof: no list, no rules, no read", async () => {
    const page = await play("/apps/@agentproto%2Fapproval-page/ui/?approval=apr_1", () => [{ ok: true, token: "t", act: { payloadHash: "hash-A", record: record() } }, 200])
    expect(page.list.textContent).toBe("")
    expect(page.note.textContent).toContain("Open this page from the card")
    expect(page.sent).toEqual([])
    expect(page.others).toEqual([])
  })

  it("opened from the card through the tunnel's own route, asks only for the exchange, shows the act and offers its answers", async () => {
    const page = await play(THROUGH_THE_TUNNEL + PROOF, () => [{ ok: true, token: "t", exp: 1, act: { payloadHash: "hash-A", record: record() } }, 200])
    expect(page.sent.map(s => s.path)).toEqual(["/apps/%40agentproto%2Fapproval-page/link-auth"])
    expect(page.sent[0]?.body).toEqual({ approvalId: "apr_1", initData: "user=x&hash=aa", pageKey: "0123456789abcdef" })
    // The proof is out of the address as soon as it has been read.
    expect(window.location.hash).toBe("")
    expect(page.others).toEqual([])
    expect(page.list.textContent).toContain("THE-ACT")
    expect(page.button()).not.toBeNull()
    page.button()!.click()
    await vi.waitFor(() => expect(page.list.textContent).toContain("Approved."))
    expect(page.sent[1]).toEqual({ path: "/approvals/apr_1/decision/telegram", body: { decision: "approve", viewedPayloadHash: "hash-A" } })
    expect(page.others).toEqual([])
  })

  it("refuses to answer, and offers no button, on another act than the session's", async () => {
    const page = await play(OPENED, () => [{ ok: true, token: "t", act: { payloadHash: "hash-A", record: record({ payloadHash: "hash-B" }) } }, 200])
    expect(page.button()).toBeNull()
  })

  it("shows nothing and invents nothing when the daemon refuses the exchange", async () => {
    const page = await play(OPENED, () => [{ message: "Too many attempts. Try again in a moment." }, 429])
    expect(page.list.textContent).toBe("")
    expect(page.note.textContent).toBe("Too many attempts. Try again in a moment.")
    expect(page.others).toEqual([])
  })

  it("shows nothing when the daemon accepts the proof but hands back no act", async () => {
    const page = await play(OPENED, () => [{ ok: true, token: "t", act: { payloadHash: "hash-A" } }, 200])
    expect(page.list.textContent).toBe("")
    expect(page.button()).toBeNull()
  })
})
