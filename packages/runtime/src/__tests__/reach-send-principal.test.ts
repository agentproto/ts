/** `reach.tells.principal`: tells from sessions are handed to a principal agent (reach/principal-redirect.ts). */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ReachAdapter, ReachMessage, ReachReceipt } from "@agentproto/reach"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createPrincipalRedirect, createReachTeller, readTellsPrincipal } from "../reach/index.js"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reach-principal-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function setup(principal: string | undefined | { error: string }, sessions: Record<string, { operatorLabel?: string; status: string }>, sendError?: Error) {
  const sentToOwner: ReachMessage[] = []
  const adapter: ReachAdapter = {
    id: "owner",
    kind: "webhook",
    capabilities: { maxChars: 1000, actions: 0, files: false, link: true, defers: false, retracts: false, identity: false },
    async send(message) {
      sentToOwner.push(message)
      return { status: "delivered", adapterId: "owner", at: new Date().toISOString() } as ReachReceipt
    },
  }
  const delivered: { to: string; text: string }[] = []
  const registry = {
    get: (id: string) => (sessions[id] ? { id, ...sessions[id] } : undefined),
    list: () => Object.entries(sessions).map(([id, s]) => ({ id, ...s })),
    async sendMessage(msg: { to: string; text: string }) {
      if (sendError) throw sendError
      delivered.push({ to: msg.to, text: msg.text })
      return {}
    },
  } as never
  const teller = createReachTeller({
    route: () => [adapter],
    dir,
    log: () => {},
    redirect: createPrincipalRedirect({ principal: () => principal, registry }),
  })
  return { teller, sentToOwner, delivered }
}

const live = { status: "running" }
const base = { summary: "Build is green", dedupeKey: "k1" }

describe("reach tells redirected to a principal agent", () => {
  it("changes nothing when no principal is configured", async () => {
    const { teller, sentToOwner, delivered } = setup(undefined, { w1: live })
    const r = await teller.send({ ...base, source: { sessionId: "w1" } })
    expect(r).toMatchObject({ status: "delivered" })
    expect(sentToOwner).toHaveLength(1)
    expect(delivered).toHaveLength(0)
  })

  it("hands a session's tell to the principal, not to the owner", async () => {
    const { teller, sentToOwner, delivered } = setup("p1", { p1: live, w1: live })
    const r = await teller.send({ ...base, links: [{ url: "https://example.com/x", label: "Run" }], source: { sessionId: "w1", label: "Scout" } })
    expect(r).toMatchObject({ status: "redirected", redirectedTo: "p1" })
    expect(sentToOwner).toHaveLength(0)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.to).toBe("p1")
    expect(delivered[0]!.text).toContain("Build is green")
    expect(delivered[0]!.text).toContain("Scout")
    expect(delivered[0]!.text).toContain("https://example.com/x")
  })

  it("resolves a label address", async () => {
    const { teller, delivered } = setup("label:main", { p1: { ...live, operatorLabel: "main" }, w1: live })
    expect(await teller.send({ ...base, source: { sessionId: "w1" } })).toMatchObject({ status: "redirected", redirectedTo: "p1" })
    expect(delivered[0]!.to).toBe("p1")
  })

  it("still sends the principal's own tell and a host tell to the owner", async () => {
    const { teller, sentToOwner, delivered } = setup("p1", { p1: live })
    expect(await teller.send({ ...base, source: { sessionId: "p1" } })).toMatchObject({ status: "delivered" })
    expect(await teller.send({ ...base, dedupeKey: "k2", source: {} })).toMatchObject({ status: "delivered" })
    expect(sentToOwner).toHaveLength(2)
    expect(delivered).toHaveLength(0)
  })

  it("refuses with an explanation when the principal is not live, and does not fall back to the owner", async () => {
    const { teller, sentToOwner } = setup("p1", { p1: { status: "stopped" }, w1: live })
    const r = await teller.send({ ...base, source: { sessionId: "w1" } })
    expect(r).toMatchObject({ error: "reach_redirect_failed" })
    expect((r as { message: string }).message).toContain("not live")
    expect(sentToOwner).toHaveLength(0)
  })

  it("reports a delivery failure", async () => {
    const failing = setup("p1", { p1: live, w1: live }, new Error("inbox full"))
    expect(await failing.teller.send({ ...base, source: { sessionId: "w1" } })).toMatchObject({ error: "reach_redirect_failed" })
    const lines = readFileSync(join(dir, "tells.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l))
    expect(lines[0]).toMatchObject({ status: "failed", reason: "inbox full" })
    expect(JSON.stringify(lines)).not.toContain("Build is green")
  })

  it("dedupes a redirected tell by key", async () => {
    const { teller, delivered } = setup("p1", { p1: live, w1: live })
    await teller.send({ ...base, source: { sessionId: "w1" } })
    expect(await teller.send({ ...base, source: { sessionId: "w1" } })).toMatchObject({ status: "deduped" })
    expect(delivered).toHaveLength(1)
  })

  it("lets the same key be retried after a failed delivery", async () => {
    const sessions = { p1: live, w1: live }
    const failing = setup("p1", sessions, new Error("inbox full"))
    await failing.teller.send({ ...base, source: { sessionId: "w1" } })
    // A new teller over the same journal, with a working registry.
    const working = setup("p1", sessions)
    expect(await working.teller.send({ ...base, source: { sessionId: "w1" } })).toMatchObject({ status: "redirected" })
    expect(working.delivered).toHaveLength(1)
  })

  it("names the verified session id and keeps the label as display only", async () => {
    const { teller, delivered } = setup("p1", { p1: live, w1: live })
    await teller.send({ ...base, source: { sessionId: "w1", label: "Operator" } })
    expect(delivered[0]!.text).toContain("session w1")
    expect(delivered[0]!.text).toContain("self-reported label")
    expect((delivered[0] as { from?: unknown }).from).toBeUndefined()
  })

  it("refuses when a label matches several live sessions or the principal does not exist", async () => {
    const two = setup("label:main", { a: { ...live, operatorLabel: "main" }, b: { ...live, operatorLabel: "main" }, w1: live })
    expect(await two.teller.send({ ...base, source: { sessionId: "w1" } })).toMatchObject({ error: "reach_redirect_failed" })
    const none = setup("ghost", { w1: live })
    const r = await none.teller.send({ ...base, source: { sessionId: "w1" } })
    expect((r as { message: string }).message).toContain("does not exist")
    expect(none.sentToOwner).toHaveLength(0)
  })

  it("fails closed when the config cannot be trusted", async () => {
    const { teller, sentToOwner } = setup({ error: "the config file cannot be read" }, { w1: live })
    expect(await teller.send({ ...base, source: { sessionId: "w1" } })).toMatchObject({ error: "reach_redirect_failed" })
    expect(sentToOwner).toHaveLength(0)
  })
})

describe("readTellsPrincipal", () => {
  const write = (name: string, body: string) => {
    const p = join(dir, name)
    writeFileSync(p, body)
    return p
  }
  it("distinguishes unset, set, malformed and non-string", async () => {
    expect(await readTellsPrincipal(join(dir, "absent.json"))).toBeUndefined()
    expect(await readTellsPrincipal(write("a.json", "{}"))).toBeUndefined()
    expect(await readTellsPrincipal(write("b.json", '{"reach":{"tells":{"principal":" label:main "}}}'))).toBe("label:main")
    expect(await readTellsPrincipal(write("c.json", "{ broken"))).toMatchObject({ error: expect.any(String) })
    expect(await readTellsPrincipal(write("d.json", '{"reach":{"tells":{"principal":123}}}'))).toMatchObject({ error: expect.any(String) })
  })
})
