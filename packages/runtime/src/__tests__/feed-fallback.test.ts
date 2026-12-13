/**
 * The feeds' shared fallback poller, end to end on the push harness
 * (AIP-60 feeds, plan §E7): T5 (10 sessions, one repo, a silent push while
 * the feed is degraded — at most one snapshot per minute for ALL of them),
 * the healthy hour (no fallback poll at all), and the fallback side of T3
 * (≤ 1/min even when the runtime is ticked faster, and the poll stops when
 * the feed is healthy again).
 */

import { afterEach, describe, expect, it } from "vitest"
import {
  createFeedRegistry,
  createSentinelRuntime,
  createSentinelStore,
  deliveryPreferenceFor,
  LOCAL_GH_SLUG,
  localGhSentinelProvider,
  singleMatch,
  type Sentinel,
  type SentinelSpec,
} from "@agentproto/sentinel"

import { createPushHarness, type PushHarness } from "./support/push-harness.js"
import { classifyGhArgs } from "../git/buckets.js"
import { EgressMeter } from "../egress-meter.js"

let h: PushHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const REPO = "o/r"
const FEED = `github:${REPO}`
const MIN = 60_000

/** A PR as the repo-scope GraphQL snapshot reports it (one PR, mutable check verdict). */
let prChecks: Array<{ name: string; conclusion: string | null }> = []
function installRepoSnapshot(harness: PushHarness): void {
  harness.github.graphql = () => ({
    data: {
      repository: {
        pullRequests: {
          nodes: [
            {
              number: 12,
              title: "t",
              url: `https://github.com/${REPO}/pull/12`,
              isDraft: false,
              state: "OPEN",
              createdAt: "2020-01-01T00:00:00Z",
              headRefOid: "sha12",
              headRefName: "pm/12",
              author: { login: "alice" },
              reviews: { nodes: [] },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: prChecks.map(c => ({
                            __typename: "CheckRun",
                            name: c.name,
                            status: c.conclusion === null ? "IN_PROGRESS" : "COMPLETED",
                            conclusion: c.conclusion === null ? null : c.conclusion.toUpperCase(),
                          })),
                        },
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    },
  })
}

/** A webhook sentinel of its own session (10 sessions = 10 sentinels in T5). */
async function subscribeSession(harness: PushHarness, sessionId: string, subject: string): Promise<Sentinel> {
  const d = harness.daemon
  const spec: SentinelSpec = {
    match: singleMatch(subject),
    until: { kind: "never" },
    target: { kind: "session", sessionId, urgency: "next-turn" },
    provider: "webhook",
  }
  const handle = await d.provider.create(spec, deliveryPreferenceFor(d.provider, 15_000))
  return d.store.create({ spec, provider: "webhook", handle })
}

const degrade = (harness: PushHarness): void => {
  const feeds = harness.daemon.hooks.feeds
  const feed = feeds.get(FEED)
  if (!feed) throw new Error(`no feed ${FEED}`)
  feeds.put({ ...feed, state: "degraded", stateSince: new Date(harness.clock.now()).toISOString() })
}

/** A `local-gh` sentinel of its own session — the poll-only watcher. */
async function subscribeLocalGh(harness: PushHarness, sessionId: string, subject: string): Promise<Sentinel> {
  const d = harness.daemon
  const spec: SentinelSpec = {
    match: singleMatch(subject),
    until: { kind: "never" },
    target: { kind: "session", sessionId, urgency: "next-turn" },
    provider: LOCAL_GH_SLUG,
  }
  const handle = await d.localGh!.create(spec, deliveryPreferenceFor(d.localGh!, 15_000))
  return d.store.create({ spec, provider: LOCAL_GH_SLUG, handle })
}

describe("feed fallback poller (push harness)", () => {
  it("T5 — 10 sentinels of 10 sessions, feed degraded 10 min: at most 10 gh calls for all of them", async () => {
    h = await createPushHarness({ fallback: true })
    for (let i = 1; i <= 10; i++) await subscribeSession(h, `sess_${i}`, `github:${REPO}#12`)
    installRepoSnapshot(h)
    degrade(h)

    const before = { ...h.github.calls }
    for (let m = 0; m < 10; m++) {
      h.clock.advance(MIN)
      await h.daemon.runtime.pollOnce()
    }
    // One snapshot poll per minute for the WHOLE feed — not ten.
    expect(h.github.calls.total - before.total).toBeLessThanOrEqual(10)
    expect(h.github.calls.graphql - before.graphql).toBe(10)
    expect(h.session.inbox).toHaveLength(0) // baseline only: nothing changed yet

    // The check completes: ONE snapshot later, every session got the verdict.
    prChecks = [{ name: "lint", conclusion: "success" }]
    h.clock.advance(MIN)
    await h.daemon.runtime.pollOnce()
    expect(h.github.calls.graphql - before.graphql).toBe(11)
    expect(h.session.inbox).toHaveLength(10)
    expect(h.session.messages.every(m => (m.data as { replayed?: boolean } | undefined)?.replayed === true)).toBe(true)
  })

  it("a feed that is healthy for one hour: zero fallback polls, only the 12 delivery listings", async () => {
    h = await createPushHarness({ fallback: true, supervision: true })
    await h.subscribe(`github:${REPO}*`)
    installRepoSnapshot(h)
    const feeds = h.daemon.hooks.feeds
    feeds.put({ ...feeds.get(FEED)!, state: "healthy", stateSince: new Date(h.clock.now()).toISOString() })

    const before = { ...h.github.calls }
    for (let m = 0; m < 12; m++) {
      h.clock.advance(5 * MIN)
      await h.daemon.supervision.supervisor.tick()
      await h.daemon.runtime.pollOnce()
    }
    expect(h.github.calls.listings - before.listings).toBe(12)
    expect(h.github.calls.graphql - before.graphql).toBe(0)
    expect(h.daemon.runtime.feedPoller?.stats().lastHourBySource.github ?? 0).toBe(0)
  })

  it("T3 (fallback) — ticked twice per minute the feed still polls at most once per minute, and stops once healthy", async () => {
    h = await createPushHarness({ fallback: true })
    await h.subscribe(`github:${REPO}#12`)
    installRepoSnapshot(h)
    degrade(h)

    const before = { ...h.github.calls }
    for (let m = 0; m < 20; m++) {
      h.clock.advance(MIN / 2)
      await h.daemon.runtime.pollOnce()
    }
    // 20 ticks over 10 min: the floor holds, ≤ 10 snapshots.
    expect(h.github.calls.graphql - before.graphql).toBeLessThanOrEqual(10)

    // Back to healthy: the fallback stops, whatever the tick rate.
    const feeds = h.daemon.hooks.feeds
    feeds.put({ ...feeds.get(FEED)!, state: "healthy", stateSince: new Date(h.clock.now()).toISOString() })
    const atHealthy = h.github.calls.graphql
    for (let m = 0; m < 6; m++) {
      h.clock.advance(MIN / 2)
      await h.daemon.runtime.pollOnce()
    }
    expect(h.github.calls.graphql).toBe(atHealthy)
    expect(h.daemon.runtime.feedPoller?.stats().lastHourByFeed[FEED] ?? 0).toBeLessThanOrEqual(10)
  })

  it("a pure local-gh sentinel is served by the poller even with no feed record and a healthy webhook feed", async () => {
    h = await createPushHarness({ fallback: true })
    installRepoSnapshot(h)

    // Case 1 — no feed record at all (nothing was ever delivered): the
    // poller still polls, the sentinel is not starved behind a chicken-and-egg.
    await subscribeLocalGh(h, "sess_poller", `github:${REPO}`)
    const before0 = h.github.calls.graphql
    await h.daemon.runtime.pollOnce()
    expect(h.github.calls.graphql - before0).toBe(1)

    // Case 2 — the repo also has a healthy webhook feed with a subscription:
    // the push serves the webhook sentinels, but the poll-only local-gh
    // watcher can only ever be served by a poll, so the feed is
    // fallback-active for it.
    await h.subscribe(`github:${REPO}*`)
    const feeds = h.daemon.hooks.feeds
    feeds.put({ ...feeds.get(FEED)!, state: "healthy", stateSince: new Date(h.clock.now()).toISOString() })
    await subscribeLocalGh(h, "sess_poller2", `github:${REPO}#12`)
    h.clock.advance(MIN)
    const before = h.github.calls.graphql
    await h.daemon.runtime.pollOnce()
    // ONE shared snapshot for the feed this tick — not one per sentinel.
    expect(h.github.calls.graphql - before).toBe(1)
  })

  it("the fallback poller's gh calls are charged to the EgressMeter (E1: caller sentinel:fallback)", async () => {
    const meter = new EgressMeter()
    let ghCalls = 0
    const gh = async (args: readonly string[]): Promise<string> => {
      const { command, bucket } = classifyGhArgs(args)
      meter.record({ source: "github", caller: "sentinel:fallback", bucket, command, status: "ok" })
      ghCalls++
      if (args[0] === "api" && args[1] === "graphql")
        return JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } })
      return "{}"
    }
    const feeds = createFeedRegistry({ persist: false })
    feeds.put({
      key: FEED,
      source: "github",
      scope: REPO,
      state: "degraded",
      stateSince: new Date().toISOString(),
      subscribers: [],
      seenNatural: {},
      createdAt: new Date().toISOString(),
    })
    const provider = localGhSentinelProvider({ gh, minPollIntervalMs: 0 })
    const store = createSentinelStore({ persist: false })
    const handle = await provider.create(
      { match: singleMatch(`github:${REPO}`), until: { kind: "never" }, target: { kind: "session", sessionId: "sess_1", urgency: "next-turn" }, provider: LOCAL_GH_SLUG },
      deliveryPreferenceFor(provider, 15_000),
    )
    store.create({ provider: LOCAL_GH_SLUG, handle, spec: { match: singleMatch(`github:${REPO}`), until: { kind: "never" }, target: { kind: "session", sessionId: "sess_1", urgency: "next-turn" }, provider: LOCAL_GH_SLUG } })
    const runtime = createSentinelRuntime({
      store,
      registry: { async sendMessage() { return { messageId: "m", delivered: { via: "turn" }, queued: false, urgencyApplied: "next-turn" } } },
      resolveProvider: async slug => (slug === LOCAL_GH_SLUG ? provider : null),
      isSessionAlive: () => true,
      restartSession: async id => id,
      feeds,
      feedPoller: { snapshotProviderSlug: LOCAL_GH_SLUG },
    })
    for (let m = 0; m < 3; m++) {
      await runtime.pollOnce()
      await new Promise(r => setTimeout(r, 5))
    }
    expect(ghCalls).toBe(1) // the floor holds whatever the tick rate
    expect(meter.count("github", 3_600_000)).toBe(ghCalls)
  })
})
