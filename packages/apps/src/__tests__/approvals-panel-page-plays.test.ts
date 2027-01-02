/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @vitest-environment jsdom
/**
 * The approval page itself (`main.ts`), played: what a reader sees, and what the page sends. The unit tests of its parts cannot
 * see a name it never imported, or an address emptied before it was read.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

const html = readFileSync(join(import.meta.dirname, "../approvals/ui/index.html"), "utf8")
const body = html.slice(html.indexOf("<body"), html.lastIndexOf("</body>")).replace(/<body[^>]*>/, "").replace(/<script[\s\S]*?<\/script>/g, "")
const record = (status = "pending") => ({
  id: "apr_1", title: "T", kind: "send", status, channels: ["telegram"], payloadHash: "hash-A", preview: { summary: "THE-ACT" },
  requestedAt: "2027-01-01T21:49:04.000Z", expiresAt: "2027-01-01T21:59:04.000Z",
})
const PHONE = "&k=0123456789abcdef#tgWebAppData=" + encodeURIComponent("user=x&hash=aa") + "&tgWebAppVersion=8.0"

async function play(address: string, answers: { read: [unknown, number]; exchange?: [unknown, number] }) {
  vi.resetModules()
  document.body.innerHTML = body
  history.replaceState(null, "", `/apps/@agentproto%2Fsession-chat/ui/?approval=apr_1${address}`)
  const sent: Array<{ path: string; body: Record<string, unknown> }> = []
  vi.stubGlobal("fetch", async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST") sent.push({ path, body: JSON.parse(init.body!) as Record<string, unknown> })
    const [json, status] = path.endsWith("/link-auth") ? answers.exchange! : path.includes("/decision/") ? [record("approved"), 200] as const : answers.read
    return new Response(JSON.stringify(json), { status })
  })
  await import("../approvals/ui/main.js")
  const list = document.getElementById("list")!
  await vi.waitFor(() => expect(list.textContent).not.toContain("Loading"))
  return { list, sent, button: () => list.querySelector<HTMLElement>('[data-decide-answer="approve"]') }
}

describe("the approval page, played", () => {
  it("opened in a browser, shows the request, asks nothing and offers nothing", async () => {
    const page = await play("", { read: [record(), 200] })
    expect(page.list.textContent).toContain("THE-ACT")
    expect(page.button()).toBeNull()
    expect(page.sent).toEqual([])
  })

  it("with the setting off, reads from a phone exactly what a browser reads", async () => {
    const browser = (await play("", { read: [record(), 200] })).list.innerHTML
    expect((await play(PHONE, { read: [record(), 200], exchange: [{ ok: false }, 400] })).list.innerHTML).toBe(browser)
  })

  it("through the tunnel, shows the act, decides it, and says what was recorded", async () => {
    const page = await play(PHONE, { read: [{}, 401], exchange: [{ ok: true, token: "t", act: { payloadHash: "hash-A", record: record() } }, 200] })
    expect(page.sent[0]?.body).toEqual({ approvalId: "apr_1", initData: "user=x&hash=aa", pageKey: "0123456789abcdef" })
    expect(window.location.hash).toBe("")
    expect(page.list.textContent).toContain("THE-ACT")
    page.button()!.click()
    await vi.waitFor(() => expect(page.list.textContent).toContain("Approved."))
    expect(page.sent[1]?.body).toEqual({ decision: "approve", viewedPayloadHash: "hash-A" })
    expect(page.list.textContent).toContain("Already answered: approved")
  })

  it.each([
    ["no request handed back", { payloadHash: "hash-A" }],
    ["another act than the session's", { payloadHash: "hash-B", record: record() }],
    ["another request", { payloadHash: "hash-A", record: { ...record(), id: "apr_2" } }],
  ])("offers no button: %s", async (_name, act) => {
    const page = await play(PHONE, { read: [{}, 401], exchange: [{ ok: true, token: "t", act }, 200] })
    expect(page.button()).toBeNull()
  })

  it("offers the two answers only while the request it shows is waiting", async () => {
    const page = await play(PHONE, { read: [{}, 401], exchange: [{ ok: true, token: "t", act: { payloadHash: "hash-A", record: record() } }, 200] })
    expect([...page.list.querySelectorAll("[data-decide-answer]")].map(b => b.getAttribute("data-decide-answer"))).toEqual(["approve", "deny"])
    expect(page.list.textContent).toContain("Waiting for your answer")
  })

  it.each([
    ["approved", "Already answered: approved."],
    ["denied", "Already answered: refused."],
    ["expired", "Expired: nothing was launched."],
    ["cancelled", "Withdrawn: nothing was launched."],
  ])("offers no answer on a request that is already %s: it says what it became", async (state, sentence) => {
    // Opened from Telegram, and the exchange hands back a request that is over: two buttons here would answer nothing, and the
    // reader would learn from a refusal what the page already knew.
    const page = await play(PHONE, { read: [{}, 401], exchange: [{ ok: true, token: "t", act: { payloadHash: "hash-A", record: record(state) } }, 200] })
    expect(page.list.querySelectorAll("[data-decide-answer]")).toHaveLength(0)
    expect(page.list.textContent).toContain(sentence)
    expect(page.list.textContent).toContain("THE-ACT")
  })

  it("repeats the daemon's refusal, and only that: no guess of its own beside it", async () => {
    const page = await play(PHONE, { read: [{}, 401], exchange: [{ message: "Too many attempts. Try again in a moment." }, 429] })
    expect(page.list.textContent).toContain("Too many attempts")
    // The page could not read the request itself (401): that is the tunnel working as intended, not a second thing to report. One
    // sentence on screen, the daemon's.
    expect(page.list.textContent).not.toContain("may not read this request")
    expect(page.list.querySelectorAll("[data-single-note]")).toHaveLength(1)
    expect(page.list.querySelectorAll("[data-decide-state]")).toHaveLength(0)
  })
})
