/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @vitest-environment jsdom
/**
 * The real page, loaded the way the daemon serves it: the shipped `index.html` body, in a browser, with the daemon's answers
 * stubbed. The unit tests reach the decider; this one reaches what a person actually sees, which is where a page can quietly
 * offer the wrong thing — the answers it may give belong to the act it is showing, and nothing else.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const HTML = readFileSync(join(import.meta.dirname, "../approvals/ui/index.html"), "utf8")
const BODY = HTML.slice(HTML.indexOf("<body"), HTML.lastIndexOf("</body>"))
  .replace(/<body[^>]*>/, "")
  .replace(/<script[\s\S]*?<\/script>/g, "")

const PAGE = "/apps/@agentproto%2Fsession-approvals/ui/"
const CARD_VALUE = "0123456789abcdef"

/** The stored request the daemon serves on `GET /approvals/:id`, with the hash of its act. */
const record = (payloadHash: string) => ({
  id: "apr_1",
  title: "Send the notice",
  kind: "send",
  status: "pending",
  channels: ["telegram"],
  requestedAt: "2027-01-01T21:49:04.000Z",
  expiresAt: "2027-01-01T21:59:04.000Z",
  payloadHash,
  preview: { summary: "the act" },
})

const ok = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

interface Opened {
  /** The query and fragment the page is opened with. */
  url?: string
  /** `window.Telegram.WebApp`, when the page is opened inside Telegram. */
  telegram?: unknown
  /** What the exchange answers. */
  exchange: () => Response
  /** What the request reads as, per read. */
  reads?: Array<() => Response>
}

let reads = 0

async function openPage(opened: Opened): Promise<{ html: string; errors: string[]; reads: number }> {
  vi.resetModules()
  reads = 0
  const errors: string[] = []
  document.body.innerHTML = BODY
  history.replaceState(null, "", (opened.url ?? `${PAGE}?approval=apr_1`))
  ;(window as unknown as Record<string, unknown>).Telegram = opened.telegram
  const answers = [...(opened.reads ?? [() => ok(record("act-now"))])]
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input)
    if (url.includes("link-auth")) return opened.exchange()
    reads++
    return (answers.shift() ?? answers.at(-1) ?? (() => ok(record("act-now"))))()
  }) as unknown as typeof fetch
  try {
    await import("../approvals/ui/main.js")
  } catch (error) {
    errors.push(String(error))
  }
  await new Promise(done => setTimeout(done, 40))
  return { html: document.getElementById("list")?.innerHTML ?? "", errors, reads }
}

const buttons = (html: string): number => (html.match(/data-decide-answer/g) ?? []).length

afterEach(() => {
  vi.restoreAllMocks()
})

describe("the page a card opens, as it ships", () => {
  it("shows the request and offers nothing when it was opened in a browser", async () => {
    const { html, errors } = await openPage({ exchange: () => ok({ token: "session", act: { payloadHash: "act-now" } }) })

    expect(errors).toEqual([])
    expect(html).toContain("Send the notice")
    expect(buttons(html)).toBe(0)
    // Without a proof this is not the card's chat: the page says nothing about answering somewhere else.
    expect(html).not.toContain("Answer it from the card")
  })

  it("offers the two answers when the proof was accepted and the act is the one it shows", async () => {
    const { html, errors } = await openPage({
      url: `${PAGE}?approval=apr_1`,
      telegram: { WebApp: { initData: "signed" } },
      exchange: () => ok({ ok: true, token: "session", exp: 1, act: { approvalId: "apr_1", payloadHash: "act-now" } }),
    })

    expect(errors).toEqual([])
    expect(html).toContain("Send the notice")
    expect(buttons(html)).toBe(2)
  })

  it("offers nothing when the daemon does not open the page's door at all", async () => {
    // The setting off: the exchange answers 400 and the page only reads, exactly as before.
    const { html } = await openPage({
      telegram: { WebApp: { initData: "signed" } },
      exchange: () => new Response(JSON.stringify({ ok: false, error: "body must be an object" }), { status: 400 }),
    })

    expect(html).toContain("Send the notice")
    expect(buttons(html)).toBe(0)
    expect(html).not.toContain("Answer it from the card")
  })

  it("offers nothing for an act it is not showing, and re-reads the one in force", async () => {
    const { html, reads } = await openPage({
      telegram: { WebApp: { initData: "signed" } },
      // The request moved between the page's own read and the exchange: the session answers another act than the one shown.
      exchange: () => ok({ ok: true, token: "session", exp: 1, act: { approvalId: "apr_1", payloadHash: "act-later" } }),
      reads: [() => ok(record("act-now")), () => ok(record("act-later"))],
    })

    expect(buttons(html)).toBe(0)
    // Read, exchange, then read again: what is on screen is the act in force, never the stale one with buttons under it.
    expect(reads).toBe(2)
  })

  it("answers nothing without the card's own value, even with a proof", async () => {
    // The value only travels in the button's address; a proof alone says who is looking, never which request.
    const { html } = await openPage({
      url: `${PAGE}?approval=apr_1&k=${CARD_VALUE}`,
      telegram: undefined,
      exchange: () => ok({ ok: true, token: "session", exp: 1, act: { approvalId: "apr_1", payloadHash: "act-now" } }),
    })

    expect(buttons(html)).toBe(0)
  })
})
