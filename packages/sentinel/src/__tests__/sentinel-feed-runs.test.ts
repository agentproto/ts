/**
 * The run listing of local-gh's shared snapshot (`gh run list`, failed workflow
 * runs outside a PR) is only paid for when a live watcher can receive it: a
 * PR-only feed costs one `gh` call per snapshot.
 */

import { describe, expect, it } from "vitest"

import { createFeedRegistry } from "../sentinel-feeds.js"
import { createSentinelRuntime } from "../sentinel-runtime.js"
import { createSentinelStore } from "../sentinel-store.js"
import { localGhSentinelProvider, LOCAL_GH_SLUG } from "../sentinel-providers/local-gh.js"
import { deliveryPreferenceFor, singleMatch, type SentinelSpec } from "../sentinel-providers/types.js"

const REPO = "o/r"
const FEED = `github:${REPO}`

/** A gh double: counts calls by kind and serves a mutable list of failed runs. */
function fakeGh() {
  const calls = { graphql: 0, runList: 0 }
  const runs: Array<{ id: number; event: string }> = [{ id: 9, event: "schedule" }]
  const gh = async (args: readonly string[]): Promise<string> => {
    if (args[0] === "run" && args[1] === "list") {
      calls.runList++
      return JSON.stringify(
        runs.map(r => ({
          databaseId: r.id,
          workflowName: "nightly",
          conclusion: "failure",
          event: r.event,
          headBranch: "main",
          headSha: "abc1234",
          url: `https://github.com/${REPO}/actions/runs/${r.id}`,
          createdAt: "2026-10-05T12:00:00Z",
          status: "completed",
        })),
      )
    }
    calls.graphql++
    return JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } })
  }
  return { gh, calls, runs }
}

async function setup(subjects: Array<{ subject: string; types?: string[] }>) {
  const { gh, calls, runs } = fakeGh()
  const provider = localGhSentinelProvider({ gh, minPollIntervalMs: 0 })
  const store = createSentinelStore({ persist: false })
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
  const delivered: Array<{ type?: string; text?: string }> = []
  const addWatch = async ({ subject, types }: { subject: string; types?: string[] }) => {
    const spec: SentinelSpec = {
      match: singleMatch(subject, types),
      until: { kind: "never" },
      target: { kind: "session", sessionId: "sess_1", urgency: "next-turn" },
      provider: LOCAL_GH_SLUG,
    }
    const handle = await provider.create(spec, deliveryPreferenceFor(provider, 15_000))
    return store.create({ provider: LOCAL_GH_SLUG, handle, spec })
  }
  for (const w of subjects) await addWatch(w)
  const runtime = createSentinelRuntime({
    store,
    registry: {
      async sendMessage(msg: unknown) {
        delivered.push(msg as { text?: string })
        return { messageId: "m", delivered: { via: "turn" }, queued: false, urgencyApplied: "next-turn" }
      },
    },
    resolveProvider: async slug => (slug === LOCAL_GH_SLUG ? provider : null),
    isSessionAlive: () => true,
    restartSession: async id => id,
    feeds,
    feedPoller: { snapshotProviderSlug: LOCAL_GH_SLUG, minIntervalMs: 0 },
  })
  return { runtime, calls, runs, delivered, store, addWatch }
}

describe("local-gh shared snapshot: the run listing is paid for only when wanted", () => {
  it("a PR-only feed costs exactly one gh call per snapshot", async () => {
    const t = await setup([{ subject: `${FEED}#12` }])
    for (let i = 0; i < 4; i++) await t.runtime.pollOnce()
    expect(t.calls.graphql).toBe(4)
    expect(t.calls.runList).toBe(0)
  })

  it("a repo watch lists runs from its second snapshot, and gets a failed run outside a PR", async () => {
    const t = await setup([{ subject: FEED }])
    await t.runtime.pollOnce() // first snapshot: baseline, one call only
    expect(t.calls).toEqual({ graphql: 1, runList: 0 })
    await t.runtime.pollOnce() // runs baseline: the old failure (9) is history
    expect(t.calls).toEqual({ graphql: 2, runList: 1 })
    expect(t.delivered).toHaveLength(0)
    t.runs.push({ id: 10, event: "schedule" }, { id: 11, event: "pull_request" })
    await t.runtime.pollOnce()
    expect(t.delivered).toHaveLength(1)
    expect(JSON.stringify(t.delivered[0])).toContain("#10")
  })

  it("a repo watch added later starts from a silent baseline, never from old failures", async () => {
    const t = await setup([{ subject: `${FEED}#12` }])
    for (let i = 0; i < 3; i++) await t.runtime.pollOnce() // PR-only: no listing, no ids kept
    expect(t.calls.runList).toBe(0)
    t.runs.push({ id: 10, event: "schedule" }) // a failure that happened before the repo watch
    await t.addWatch({ subject: FEED })
    await t.runtime.pollOnce() // baseline listing: 9 and 10 are history
    await t.runtime.pollOnce()
    expect(t.calls.runList).toBe(2)
    expect(t.delivered).toHaveLength(0)
    t.runs.push({ id: 12, event: "push" })
    await t.runtime.pollOnce()
    expect(t.delivered).toHaveLength(1)
    expect(JSON.stringify(t.delivered[0])).toContain("#12")
  })

  it("a watch that asks for other types only does not pay for the listing", async () => {
    const t = await setup([{ subject: FEED, types: ["github.pull_request.closed"] }])
    for (let i = 0; i < 3; i++) await t.runtime.pollOnce()
    expect(t.calls.runList).toBe(0)
  })
})
