/**
 * Unit + integration tests for the `local-gh` sentinel provider (AIP-60 §5).
 *
 * The fake `GhRunner` mirrors exactly what `fetchPrStatus` (review-pr.ts)
 * calls: `repos/{repo}/pulls/{n}`, `.../pulls/{n}/reviews`,
 * `.../commits/{sha}/check-runs` — matched by substring on the last arg
 * (the `gh api ... <path>` invocation), same shape `review-pr.test.ts`
 * presumably already exercises for the plain snapshot fetch.
 */

import { describe, expect, it } from "vitest"
import type { GhRunner } from "../local-types.js"
import { localGhSentinelProvider, LOCAL_GH_SLUG } from "../sentinel-providers/local-gh.js"
import { singleMatch, type SentinelHandle, type SentinelSpec } from "../sentinel-providers/types.js"
import { createSentinelStore } from "../sentinel-store.js"
import { createSentinelRuntime, type SentinelRuntimeRegistry } from "../sentinel-runtime.js"
import type { SendMessageResult } from "../local-types.js"
import { SessionNotAliveError } from "./test-support.js"
import type { SessionMessage } from "../local-types.js"

// ── Fake gh ──────────────────────────────────────────────────────────

interface FakeGhState {
  number: number
  state: "open" | "closed"
  merged: boolean
  headSha: string
  reviews: Array<{ login: string; state: string; submittedAt: string }>
  checks: Array<{ name: string; conclusion: string | null; id?: number }>
}

function makeFakeGh(state: FakeGhState): GhRunner {
  return async (args: readonly string[]): Promise<string> => {
    const path = args[args.length - 1] ?? ""
    if (path.includes("/reviews")) {
      return JSON.stringify(
        state.reviews.map(r => ({ user: { login: r.login }, state: r.state, submitted_at: r.submittedAt })),
      )
    }
    if (path.includes("/check-runs")) {
      return JSON.stringify({
        check_runs: state.checks.map(c => ({ name: c.name, conclusion: c.conclusion, ...(c.id !== undefined ? { id: c.id } : {}) })),
      })
    }
    if (path.includes("/pulls/")) {
      return JSON.stringify({
        number: state.number,
        state: state.state,
        merged_at: state.merged ? "2026-01-01T00:00:00Z" : null,
        head: { sha: state.headSha },
      })
    }
    throw new Error(`fakeGh: unexpected call ${args.join(" ")}`)
  }
}

const REPO = "acme/widgets"
const SUBJECT = `github:${REPO}#42`

function watchSpec(): SentinelSpec {
  return {
    match: singleMatch(SUBJECT),
    until: { kind: "subject_terminal" },
    target: { kind: "session", sessionId: "sess_1", urgency: "next-turn" },
    provider: LOCAL_GH_SLUG,
  }
}

// ── Provider unit tests ──────────────────────────────────────────────

describe("localGhSentinelProvider", () => {
  it("rejects create() for a non-PR-shaped subject", async () => {
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh({ number: 1, state: "open", merged: false, headSha: "s", reviews: [], checks: [] }) })
    await expect(
      provider.create(
        { match: singleMatch("linear:ACME-1"), until: { kind: "never" }, target: { kind: "session", sessionId: "s1", urgency: "next-turn" } },
        { mode: "poll", intervalMs: 15_000 },
      ),
    ).rejects.toThrow(/not a "github:owner\/repo#number" PR subject or a "github:owner\/repo" repo/)
  })

  it("rejects create() with more than one match clause", async () => {
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh({ number: 1, state: "open", merged: false, headSha: "s", reviews: [], checks: [] }) })
    await expect(
      provider.create(
        {
          match: [{ subject: SUBJECT }, { subject: "github:acme/other#1" }],
          until: { kind: "never" },
          target: { kind: "session", sessionId: "s1", urgency: "next-turn" },
        },
        { mode: "poll", intervalMs: 15_000 },
      ),
    ).rejects.toThrow(/exactly one match clause/)
  })

  it("does not call gh again before the minimum poll interval, then polls", async () => {
    const state: FakeGhState = { number: 42, state: "open", merged: false, headSha: "sha1", reviews: [], checks: [] }
    let calls = 0
    const inner = makeFakeGh(state)
    let now = 1_000
    const provider = localGhSentinelProvider({
      gh: async args => {
        calls++
        return inner(args)
      },
      nowMs: () => now,
    })
    const handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const first = await provider.poll!(handle, 50)
    const afterFirst = calls
    now += 30_000
    const second = await provider.poll!({ ...handle, cursor: first.cursor } as typeof handle, 50)
    expect(calls).toBe(afterFirst)
    now += 60_000
    await provider.poll!({ ...handle, cursor: second.cursor } as typeof handle, 50)
    expect(calls).toBeGreaterThan(afterFirst)
  })

  it("waits out a GitHub rate limit for 15 minutes instead of retrying in 30 s", async () => {
    let now = 1_000
    let calls = 0
    const provider = localGhSentinelProvider({
      minPollIntervalMs: 0,
      gh: async () => {
        calls++
        throw new Error("gh: HTTP 403: API rate limit exceeded")
      },
      nowMs: () => now,
    })
    const handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const first = await provider.poll!(handle, 50)
    const afterFirst = calls
    now += 600_000
    await provider.poll!({ ...handle, cursor: first.cursor } as typeof handle, 50)
    expect(calls).toBe(afterFirst)
  })

  it("first poll establishes a baseline with zero emitted events", async () => {
    const state: FakeGhState = { number: 42, state: "open", merged: false, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    const handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })

    const result = await provider.poll!(handle, 50)
    expect(result.events).toEqual([])
    expect(result.cursor).not.toBe(handle.cursor)
  })

  it("a check already failing at the baseline poll is reported once", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [
        { name: "lint", conclusion: "failure" },
        { name: "unit", conclusion: "success" },
      ],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })

    const baseline = await provider.poll!(handle, 50)
    expect(baseline.events).toHaveLength(1)
    expect(baseline.events[0]!.type).toBe("github.check_suite.completed")
    expect(baseline.events[0]!.data.conclusion).toBe("failure")
    expect(baseline.events[0]!.summary).toContain("lint")
    handle = { ...handle, cursor: baseline.cursor }

    const again = await provider.poll!(handle, 50)
    expect(again.events).toEqual([])
  })

  it("a check-run completing produces exactly one check_suite.completed event", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [{ name: "lint", conclusion: null }],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })

    const baseline = await provider.poll!(handle, 50)
    expect(baseline.events).toEqual([])
    handle = { ...handle, cursor: baseline.cursor }

    state.checks = [{ name: "lint", conclusion: "success" }]
    const after = await provider.poll!(handle, 50)
    expect(after.events).toHaveLength(1)
    expect(after.events[0]!.type).toBe("github.check_suite.completed")
    expect(after.events[0]!.subject).toBe(SUBJECT)
    expect(after.events[0]!.terminal).toBe(false)
    expect(after.events[0]!.data.conclusion).toBe("success")
  })

  it("a cancelled check alongside a passing one yields a neutral verdict, not a CI failure event", async () => {
    // A workflow with `concurrency: cancel-in-progress` can leave one check
    // cancelled while a sibling passes. Cancelled is not a failure, but it is
    // not green either: the suite rolls up to neutral.
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [
        { name: "Provenance footer", conclusion: null, id: 10 },
        { name: "unit", conclusion: null, id: 11 },
      ],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    handle = { ...handle, cursor: (await provider.poll!(handle, 50)).cursor }

    state.checks = [
      { name: "Provenance footer", conclusion: "cancelled", id: 10 },
      { name: "unit", conclusion: "success", id: 11 },
    ]
    const settled = await provider.poll!(handle, 50)
    expect(settled.events.map(e => [e.type, e.data.conclusion])).toEqual([
      ["github.check_suite.completed", "neutral"],
    ])
    expect(settled.events[0]!.data).not.toHaveProperty("failed")
  })

  it("a cancelled check rerun and failing on the same head emits a failure event", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [
        { name: "Provenance footer", conclusion: null, id: 10 },
        { name: "unit", conclusion: null, id: 11 },
      ],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    handle = { ...handle, cursor: (await provider.poll!(handle, 50)).cursor }

    state.checks = [
      { name: "Provenance footer", conclusion: "cancelled", id: 10 },
      { name: "unit", conclusion: "success", id: 11 },
    ]
    const settled = await provider.poll!(handle, 50)
    expect(settled.events.map(e => [e.type, e.data.conclusion])).toEqual([
      ["github.check_suite.completed", "neutral"],
    ])
    handle = { ...handle, cursor: settled.cursor }

    state.checks = [
      { name: "Provenance footer", conclusion: "failure", id: 12 },
      { name: "Provenance footer", conclusion: "cancelled", id: 10 },
      { name: "unit", conclusion: "success", id: 11 },
    ]
    const failed = await provider.poll!(handle, 50)
    expect(failed.events.map(e => [e.type, e.data.conclusion])).toEqual([
      ["github.check_suite.completed", "failure"],
    ])
    expect(failed.events[0]!.data.checks).toEqual([
      { name: "Provenance footer", conclusion: "failure" },
    ])
  })

  it("an all-cancelled suite yields a neutral verdict", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [{ name: "Provenance footer", conclusion: null, id: 10 }],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    handle = { ...handle, cursor: (await provider.poll!(handle, 50)).cursor }

    state.checks = [{ name: "Provenance footer", conclusion: "cancelled", id: 10 }]
    const settled = await provider.poll!(handle, 50)
    expect(settled.events.map(e => [e.type, e.data.conclusion])).toEqual([
      ["github.check_suite.completed", "neutral"],
    ])
  })

  it("a cancelled run superseded by a newer run of the same check is not a failure", async () => {
    // `cancel-in-progress` on a workflow that fires on `opened` then `edited`:
    // the head lists the cancelled run AND the newer one.
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [{ name: "Provenance footer", conclusion: null, id: 10 }],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    handle = { ...handle, cursor: (await provider.poll!(handle, 50)).cursor }

    state.checks = [
      { name: "Provenance footer", conclusion: "cancelled", id: 10 },
      { name: "Provenance footer", conclusion: null, id: 12 },
    ]
    const running = await provider.poll!(handle, 50)
    expect(running.events).toEqual([])
    handle = { ...handle, cursor: running.cursor }

    state.checks = [
      { name: "Provenance footer", conclusion: "success", id: 12 },
      { name: "Provenance footer", conclusion: "cancelled", id: 10 },
    ]
    const done = await provider.poll!(handle, 50)
    expect(done.events.map(e => [e.type, e.data.conclusion])).toEqual([["github.check_suite.completed", "success"]])
  })

  it("a new review produces one pull_request_review.submitted event", async () => {
    const state: FakeGhState = { number: 42, state: "open", merged: false, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    state.reviews = [{ login: "carol", state: "approved", submittedAt: "2026-01-01T00:00:00Z" }]
    const after = await provider.poll!(handle, 50)
    expect(after.events).toHaveLength(1)
    expect(after.events[0]!.type).toBe("github.pull_request_review.submitted")
    expect(after.events[0]!.summary).toContain("carol")
  })

  it("review state is normalised to lowercase so it matches the webhook provider", async () => {
    const state: FakeGhState = { number: 42, state: "open", merged: false, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    state.reviews = [{ login: "carol", state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:00:00Z" }]
    const after = await provider.poll!(handle, 50)
    expect(after.events[0]!.data.state).toBe("changes_requested")
  })

  it("merged -> a terminal pull_request.closed event", async () => {
    const state: FakeGhState = { number: 42, state: "open", merged: false, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    state.state = "closed"
    state.merged = true
    const after = await provider.poll!(handle, 50)
    expect(after.events).toHaveLength(1)
    expect(after.events[0]!.type).toBe("github.pull_request.closed")
    expect(after.events[0]!.terminal).toBe(true)
    expect(after.events[0]!.data.merged).toBe(true)
  })

  it("a PR already merged on the baseline poll still emits its terminal closed event, once", async () => {
    const state: FakeGhState = { number: 42, state: "closed", merged: true, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })

    const first = await provider.poll!(handle, 50)
    expect(first.events).toHaveLength(1)
    expect(first.events[0]!.type).toBe("github.pull_request.closed")
    expect(first.events[0]!.terminal).toBe(true)
    expect(first.events[0]!.data).toMatchObject({ merged: true, late: true })

    handle = { ...handle, cursor: first.cursor }
    const second = await provider.poll!(handle, 50)
    expect(second.events).toEqual([])
  })

  it("heals a cursor written before closedEmitted existed whose snapshot is already closed", async () => {
    const state: FakeGhState = { number: 42, state: "closed", merged: true, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    const created = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const legacy = {
      ...created,
      cursor: JSON.stringify({
        snapshot: { fetchedAt: "2026-10-01T00:00:00.000Z", state: "merged", reviews: [], checks: [], headSha: "sha1" },
        consecutiveFailures: 0,
      }),
    }

    const healed = await provider.poll!(legacy, 50)
    expect(healed.events.map(e => e.type)).toEqual(["github.pull_request.closed"])
    const again = await provider.poll!({ ...legacy, cursor: healed.cursor }, 50)
    expect(again.events).toEqual([])
  })

  it("a reopened PR can emit a fresh closed event after a late one", async () => {
    const state: FakeGhState = { number: 42, state: "closed", merged: false, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const late = await provider.poll!(handle, 50)
    expect(late.events).toHaveLength(1)
    handle = { ...handle, cursor: late.cursor }

    state.state = "open"
    const reopened = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: reopened.cursor }
    state.state = "closed"
    state.merged = true
    const closedAgain = await provider.poll!(handle, 50)
    expect(closedAgain.events.map(e => e.type)).toEqual(["github.pull_request.closed"])
  })

  it("same-conclusion CI on a new head emits a second check_suite.completed event", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [{ name: "lint", conclusion: null }],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    // sha1's lint fails.
    state.checks = [{ name: "lint", conclusion: "failure" }]
    const firstFailure = await provider.poll!(handle, 50)
    const firstCheckEvents = firstFailure.events.filter(e => e.type === "github.check_suite.completed")
    expect(firstCheckEvents).toHaveLength(1)
    handle = { ...handle, cursor: firstFailure.cursor }

    // New push; CI reruns and fails the same way — must not be dropped as a
    // dup of the sha1 failure event above.
    state.headSha = "sha2"
    state.checks = [{ name: "lint", conclusion: null }]
    const pushed = await provider.poll!(handle, 50)
    const syncEvent = pushed.events.find(e => e.type === "github.pull_request.synchronize")
    expect(syncEvent).toBeDefined()
    expect(syncEvent!.terminal).toBe(false)
    expect(syncEvent!.summary).toContain("sha2".slice(0, 7))
    handle = { ...handle, cursor: pushed.cursor }

    state.checks = [{ name: "lint", conclusion: "failure" }]
    const rerun = await provider.poll!(handle, 50)
    const secondCheckEvents = rerun.events.filter(e => e.type === "github.check_suite.completed")
    expect(secondCheckEvents).toHaveLength(1)
    expect(secondCheckEvents[0]!.data.conclusion).toBe("failure")
    expect(secondCheckEvents[0]!.id).not.toBe(firstCheckEvents[0]!.id)
  })

  it("checks completing between polls on a new head still fire (not masked by the old head's by-name conclusions)", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [{ name: "lint", conclusion: "success" }],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    // New push whose check completes by the very next poll (no intermediate
    // "pending" poll observed) — must still fire, not be treated as already
    // seen because `lint` already had a conclusion on the old head.
    state.headSha = "sha2"
    state.checks = [{ name: "lint", conclusion: "success" }]
    const after = await provider.poll!(handle, 50)
    const checkEvents = after.events.filter(e => e.type === "github.check_suite.completed")
    expect(checkEvents).toHaveLength(1)
    expect(checkEvents[0]!.data.conclusion).toBe("success")
  })

  it("partial passes are silent; the settled suite emits exactly ONE rollup event", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [
        { name: "lint", conclusion: null },
        { name: "unit", conclusion: null },
        { name: "build", conclusion: null },
      ],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    expect(baseline.events).toEqual([])
    handle = { ...handle, cursor: baseline.cursor }

    // Tick 1: one of three checks green — a partial pass is not a verdict.
    state.checks = [
      { name: "lint", conclusion: "success" },
      { name: "unit", conclusion: null },
      { name: "build", conclusion: null },
    ]
    const tick1 = await provider.poll!(handle, 50)
    expect(tick1.events).toEqual([])
    handle = { ...handle, cursor: tick1.cursor }

    // Tick 2: the rest land together — exactly one rollup event.
    state.checks = [
      { name: "lint", conclusion: "success" },
      { name: "unit", conclusion: "success" },
      { name: "build", conclusion: "success" },
    ]
    const tick2 = await provider.poll!(handle, 50)
    expect(tick2.events).toHaveLength(1)
    expect(tick2.events[0]!.type).toBe("github.check_suite.completed")
    expect(tick2.events[0]!.summary).toBe("CI success on acme/widgets#42 (sha1): 3 checks")
    expect(tick2.events[0]!.data).toMatchObject({ conclusion: "success", total: 3, headSha: "sha1" })

    // Tick 3: nothing new — the settled suite does not re-announce itself.
    const tick3 = await provider.poll!({ ...handle, cursor: tick2.cursor }, 50)
    expect(tick3.events).toEqual([])
  })

  it("a mid-suite failure fires immediately, then the settled rollup fires once under a distinct id", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [
        { name: "lint", conclusion: null },
        { name: "unit", conclusion: null },
        { name: "build", conclusion: null },
      ],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    // Tick 1: one check fails — news at once, without waiting for the rest.
    state.checks = [
      { name: "lint", conclusion: "failure" },
      { name: "unit", conclusion: null },
      { name: "build", conclusion: null },
    ]
    const failing = await provider.poll!(handle, 50)
    expect(failing.events).toHaveLength(1)
    expect(failing.events[0]!.summary).toBe("CI failing on acme/widgets#42 (sha1): lint")
    expect(failing.events[0]!.data).toMatchObject({ conclusion: "failure", total: 3, headSha: "sha1" })
    handle = { ...handle, cursor: failing.cursor }

    // Tick 2: everything settles — the worst-case rollup, once, distinct id.
    state.checks = [
      { name: "lint", conclusion: "failure" },
      { name: "unit", conclusion: "success" },
      { name: "build", conclusion: "success" },
    ]
    const settled = await provider.poll!(handle, 50)
    expect(settled.events).toHaveLength(1)
    expect(settled.events[0]!.summary).toBe("CI failure on acme/widgets#42 (sha1): 3 checks")
    expect(settled.events[0]!.data.conclusion).toBe("failure")
    expect(settled.events[0]!.id).not.toBe(failing.events[0]!.id)

    // Tick 3: silent again.
    const tick3 = await provider.poll!({ ...handle, cursor: settled.cursor }, 50)
    expect(tick3.events).toEqual([])
  })

  it("a new head sha resets the rollup: sync event, then a fresh per-head verdict", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [{ name: "lint", conclusion: null }],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    state.checks = [{ name: "lint", conclusion: "success" }]
    const sha1Done = await provider.poll!(handle, 50)
    expect(sha1Done.events).toHaveLength(1)
    expect(sha1Done.events[0]!.summary).toBe("CI success on acme/widgets#42 (sha1): 1 checks")
    handle = { ...handle, cursor: sha1Done.cursor }

    state.headSha = "sha2"
    state.checks = [{ name: "lint", conclusion: null }]
    const pushed = await provider.poll!(handle, 50)
    expect(pushed.events.map(e => e.type)).toEqual(["github.pull_request.synchronize"])
    expect(pushed.events[0]!.data.headSha).toBe("sha2")
    handle = { ...handle, cursor: pushed.cursor }

    state.checks = [{ name: "lint", conclusion: "success" }]
    const sha2Done = await provider.poll!(handle, 50)
    expect(sha2Done.events).toHaveLength(1)
    expect(sha2Done.events[0]!.summary).toBe("CI success on acme/widgets#42 (sha2): 1 checks")
    expect(sha2Done.events[0]!.id).not.toBe(sha1Done.events[0]!.id)
  })

  it("reopen then close within one watch emits two distinct closed events", async () => {
    const state: FakeGhState = { number: 42, state: "open", merged: false, headSha: "sha1", reviews: [], checks: [] }
    let fetchedAt = 1_000
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => fetchedAt })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const baseline = await provider.poll!(handle, 50)
    handle = { ...handle, cursor: baseline.cursor }

    fetchedAt = 2_000
    state.state = "closed"
    state.merged = false
    const closed1 = await provider.poll!(handle, 50)
    expect(closed1.events).toHaveLength(1)
    expect(closed1.events[0]!.type).toBe("github.pull_request.closed")
    handle = { ...handle, cursor: closed1.cursor }

    fetchedAt = 3_000
    state.state = "open"
    const reopened = await provider.poll!(handle, 50)
    expect(reopened.events).toEqual([])
    handle = { ...handle, cursor: reopened.cursor }

    fetchedAt = 4_000
    state.state = "closed"
    state.merged = true
    const closed2 = await provider.poll!(handle, 50)
    expect(closed2.events).toHaveLength(1)
    expect(closed2.events[0]!.type).toBe("github.pull_request.closed")
    expect(closed2.events[0]!.id).not.toBe(closed1.events[0]!.id)
  })

  it("a gh failure backs off (no throw, no crash) and is surfaced via status()", async () => {
    const failingGh: GhRunner = async () => {
      throw new Error("network blip")
    }
    let now = 1_000
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: failingGh, nowMs: () => now, backoffBaseMs: 1_000, backoffCapMs: 4_000 })
    let handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })

    const first = await provider.poll!(handle, 50)
    expect(first.events).toEqual([])
    handle = { ...handle, cursor: first.cursor }

    const status1 = await provider.status(handle)
    expect(status1.ok).toBe(false)
    expect(status1.detail).toContain("network blip")

    // Still inside the backoff window at the same instant — poll() must
    // skip calling gh again (cursor round-trips unchanged) rather than
    // throwing or hammering a failing endpoint.
    const second = await provider.poll!(handle, 50)
    expect(second.events).toEqual([])
    expect(second.cursor).toBe(handle.cursor)

    // Advance past the backoff window — poll() tries gh again (still fails,
    // still doesn't throw; failure count increments).
    now += 1_500
    const third = await provider.poll!(handle, 50)
    expect(third.events).toEqual([])
    const status3 = await provider.status({ ...handle, cursor: third.cursor })
    expect(status3.ok).toBe(false)
  })
})

// ── Integration: through the runtime, into a system notice ───────────

interface StubRegistry extends SentinelRuntimeRegistry {
  calls: SessionMessage[]
}
function stubRegistry(impl: (msg: SessionMessage) => Promise<SendMessageResult>): StubRegistry {
  const calls: SessionMessage[] = []
  return {
    calls,
    async sendMessage(msg, _opts) {
      calls.push(msg)
      return impl(msg)
    },
  }
}
const okResult = (): SendMessageResult => ({
  messageId: "msg_test",
  delivered: { via: "turn" },
  queued: false,
  urgencyApplied: "next-turn",
})

describe("local-gh through SentinelRuntime", () => {
  it("a check completing lands a system notice with correlationId sentinel:<subject>, and merging expires the sentinel", async () => {
    const state: FakeGhState = {
      number: 42,
      state: "open",
      merged: false,
      headSha: "sha1",
      reviews: [],
      checks: [{ name: "lint", conclusion: null }],
    }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    const store = createSentinelStore({ persist: false })
    const handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const sentinel = store.create({ provider: LOCAL_GH_SLUG, handle, spec: watchSpec() })

    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: async slug => (slug === LOCAL_GH_SLUG ? provider : null),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    // Baseline tick — no notice yet.
    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(0)

    // Check completes.
    state.checks = [{ name: "lint", conclusion: "success" }]
    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(1)
    const notice = registry.calls[0]!
    expect(notice.from).toEqual({ relation: "system" })
    expect(notice.kind).toBe("notice")
    expect(notice.correlationId).toBe(`sentinel:${SUBJECT}`)
    expect(notice.text).toContain("[github]")
    expect(store.get(sentinel.id)?.status).toBe("active")

    // Merged — terminal, expires the sentinel.
    state.state = "closed"
    state.merged = true
    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(2)
    expect(registry.calls[1]!.correlationId).toBe(`sentinel:${SUBJECT}`)
    expect(store.get(sentinel.id)?.status).toBe("expired")
  })

  it("a sentinel created after the PR already merged still delivers it and expires", async () => {
    const state: FakeGhState = { number: 42, state: "closed", merged: true, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    const store = createSentinelStore({ persist: false })
    const handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    const sentinel = store.create({ provider: LOCAL_GH_SLUG, handle, spec: watchSpec() })
    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: async slug => (slug === LOCAL_GH_SLUG ? provider : null),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(1)
    expect(registry.calls[0]!.correlationId).toBe(`sentinel:${SUBJECT}`)
    expect(store.get(sentinel.id)?.status).toBe("expired")
  })

  it("a dead, unresumable target session parks the event without crashing the poll loop", async () => {
    const state: FakeGhState = { number: 42, state: "open", merged: false, headSha: "sha1", reviews: [], checks: [] }
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: makeFakeGh(state), nowMs: () => 1_000 })
    const store = createSentinelStore({ persist: false })
    const handle = await provider.create(watchSpec(), { mode: "poll", intervalMs: 15_000 })
    store.create({ provider: LOCAL_GH_SLUG, handle, spec: watchSpec() })

    const registry = stubRegistry(async msg => {
      throw new SessionNotAliveError(msg.to, "error", "sendMessage")
    })
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: async slug => (slug === LOCAL_GH_SLUG ? provider : null),
      isSessionAlive: () => false,
      restartSession: async () => {
        throw new Error("cannot resume")
      },
    })

    await runtime.pollOnce() // baseline, no delivery attempted yet
    state.state = "closed"
    state.merged = true
    await expect(runtime.pollOnce()).resolves.toBeUndefined() // must not throw
  })
})
