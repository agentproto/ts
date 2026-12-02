/**
 * Feed continuity controller on in-memory fakes (AIP-60 feeds): global
 * re-point once per evaluation, and a gap that does not invent a retention.
 */

import { describe, expect, it, vi } from "vitest"

import { createFeedContinuity, type FeedGap } from "../feed-continuity.js"
import { createFeedRegistry } from "../sentinel-feeds.js"

const NOW = Date.parse("2026-01-01T12:00:00.000Z")

function feedsWith(...keys: string[]) {
  const feeds = createFeedRegistry({ persist: false, nowMs: () => NOW })
  for (const key of keys) {
    feeds.put({
      ...feeds.ensure(key),
      state: "degraded",
      subscribers: ["sen_1"],
      subscription: { routeKey: `k-${key}`, hookId: 1, secret: "s", origin: "https://hooks.example.com" },
      lastHealthyAt: "2026-01-01T11:00:00.000Z",
    })
  }
  return feeds
}

describe("feed continuity", () => {
  it("re-points and resumes attach once per evaluation however many feeds recover", async () => {
    const feeds = feedsWith("github:o/a", "github:o/b", "github:o/c")
    const repoint = vi.fn(async () => undefined)
    const resumeAttach = vi.fn(async () => undefined)
    const check = vi.fn(async (feedKey: string) => ({ feedKey, outcome: "checked" as const }))
    const continuity = createFeedContinuity({
      feeds,
      supervisor: { check, degradeNow: () => {} },
      adapter: () => ({ deliveryHealth: async () => ({ deliveries: [] }) }),
      hasAddress: () => true,
      repoint,
      resumeAttach,
      nowMs: () => NOW,
    })
    const results = await continuity.evaluate()
    expect(results.map(r => r.action)).toEqual(["caught-up", "caught-up", "caught-up"])
    expect(repoint).toHaveBeenCalledTimes(1)
    expect(resumeAttach).toHaveBeenCalledTimes(1)
    expect(check).toHaveBeenCalledTimes(3)
  })

  it("reports a gap without a retention when the source states none", async () => {
    const feeds = feedsWith("github:o/a")
    const gaps: FeedGap[] = []
    const continuity = createFeedContinuity({
      feeds,
      supervisor: { check: async feedKey => ({ feedKey, outcome: "checked" as const }), degradeNow: () => {} },
      adapter: () => ({ catchUp: async () => ({ events: [], cursor: "c2", gap: true }) }),
      hasAddress: () => true,
      notifyGap: (_f, g) => {
        gaps.push(g)
      },
      nowMs: () => NOW,
    })
    await continuity.evaluate()
    expect(gaps).toHaveLength(1)
    expect("retentionMs" in gaps[0]!).toBe(false)
    expect(feeds.get("github:o/a")?.cursor).toBe("c2")
  })
})
