/**
 * Push ingress end to end on the shared harness (support/push-harness.ts):
 * T1 nominal path and T6 (journal half) — a transient internal 500 leaves its
 * cause in the journal.
 */

import { afterEach, describe, expect, it } from "vitest"

import { createPushHarness, prMergedPayload, type PushHarness } from "./support/push-harness.js"

let h: PushHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

describe("push e2e harness", () => {
  it("refuses a harness without daemons", async () => {
    await expect(createPushHarness({ daemons: 0 })).rejects.toThrow(/daemons/)
  })

  it("T1 — a merged PR reaches the subscriber synchronously on the push path with zero polling", async () => {
    h = await createPushHarness()
    const sentinel = await h.subscribe("github:o/r#12")
    const graphqlBefore = h.github.calls.graphql

    const delivery = await h.github.emit("o/r", "pull_request", prMergedPayload("o/r", 12))

    expect(delivery.status_code).toBe(200)
    expect(h.session.inbox).toHaveLength(1)
    expect(h.session.inbox[0]).toContain("merged by alice")
    expect(h.github.calls.graphql - graphqlBefore).toBe(0)
    expect(h.github.calls.rateLimit).toBe(0)
    expect(h.edge.hits).toEqual([1])
    expect(h.daemon.store.get(sentinel.id)?.eventCount).toBe(1)
  })

  it("a redelivery of the same delivery id is acknowledged but not delivered twice", async () => {
    h = await createPushHarness()
    await h.subscribe("github:o/r#12")
    const first = await h.github.emit("o/r", "pull_request", prMergedPayload("o/r", 12))
    const again = await h.github.redeliver(first.guid)
    expect(again.redelivery).toBe(true)
    expect(again.status_code).toBe(200)
    expect(h.session.inbox).toHaveLength(1)
  })

  it("T6 (journal) — a transient 500 is journaled with its cause and origin, and the redelivery succeeds", async () => {
    h = await createPushHarness()
    await h.subscribe("github:o/r#12")
    h.session.failNext(1)

    const failed = await h.github.emit("o/r", "pull_request", prMergedPayload("o/r", 12))
    expect(failed.status_code).toBe(500)
    expect(h.session.inbox).toHaveLength(0)

    const entry = h.daemon.journal.list().find(e => e.id === failed.guid)
    expect(entry).toMatchObject({ status: 500, cause: "delivery_failed", origin: "daemon" })

    // The journal publishes it over the real route, classified `seen`.
    const res = (await (await fetch(h.daemon.journalUrl(`id=${failed.guid}`))).json()) as { delivery: { class: string } }
    expect(res.delivery.class).toBe("seen")

    // Not marked seen on failure, so GitHub's redelivery gets through.
    const retry = await h.github.redeliver(failed.guid)
    expect(retry.status_code).toBe(200)
    expect(h.session.inbox).toHaveLength(1)
    const statuses = h.daemon.journal.list().filter(e => e.id === failed.guid).map(e => e.status)
    expect(statuses).toEqual([500, 200])
  })

  it("fake edge: splits one address between targets and drops deliveries when cut", async () => {
    h = await createPushHarness({ daemons: 2 })
    await h.subscribe("github:o/r#12", 0)
    const a = await h.github.emit("o/r", "ping", { zen: "z" })
    const b = await h.github.emit("o/r", "ping", { zen: "z" })
    expect(h.edge.hits).toEqual([1, 1])
    expect([a.status_code, b.status_code]).toEqual([200, 404]) // daemon 1 doesn't own the hook key

    h.edge.cut()
    const cut = await h.github.emit("o/r", "ping", { zen: "z" })
    expect(cut.status_code).toBe(0)
    expect(h.github.deliveries("o/r")[0]!.status_code).toBe(0)
  })

  it("fake github: lists deliveries, redelivers through the API, serves rate_limit", async () => {
    h = await createPushHarness()
    await h.subscribe("github:o/r#12")
    const hook = h.hookFor("o/r")!
    await h.github.emit("o/r", "pull_request", prMergedPayload("o/r", 12))

    const list = JSON.parse(await h.github.gh(["api", `repos/o/r/hooks/${hook.hookId}/deliveries`])) as { id: number; status_code: number }[]
    expect(list).toHaveLength(1)
    await h.github.gh(["api", "-X", "POST", `repos/o/r/hooks/${hook.hookId}/deliveries/${list[0]!.id}/attempts`])
    expect(h.github.deliveries("o/r")).toHaveLength(2)
    await h.github.gh(["api", "-X", "POST", `repos/o/r/hooks/${hook.hookId}/pings`])
    expect(h.github.deliveries("o/r")[0]!.event).toBe("ping")

    const rl = JSON.parse(await h.github.gh(["api", "rate_limit"])) as { resources: { core: { remaining: number }; graphql: { remaining: number } } }
    expect(rl.resources.graphql.remaining).toBe(5000)
    expect(rl.resources.core.remaining).toBeLessThan(5000) // REST calls above spent core, not graphql
    await h.github.gh(["api", "graphql", "-f", "query=q"])
    expect(h.github.rateLimit.graphql.remaining).toBe(4999)
  })

  it("driven clock advances the time seen by the daemon journal", async () => {
    h = await createPushHarness()
    await h.subscribe("github:o/r#12")
    const t0 = h.clock.now()
    h.clock.advance(60_000)
    const d = await h.github.emit("o/r", "ping", { zen: "z" })
    const entry = h.daemon.journal.list().find(e => e.id === d.guid)!
    expect(entry.ts - t0).toBeGreaterThanOrEqual(60_000)
  })
})
