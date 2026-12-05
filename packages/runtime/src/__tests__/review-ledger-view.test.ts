/**
 * Direct tests for `reviewLedgerView` (review-tools.ts): the ledger filter it
 * builds, `range` resolution without a checkout, subtree expansion, running
 * rows, the limit/total arithmetic and the compact row projection. Driven
 * with a stub runner, so no git repo or ledger file is involved.
 */
import { describe, expect, it, vi } from "vitest"
import { rangeSha as computeRangeSha } from "@agentproto/review"

import { reviewLedgerView } from "../review-tools.js"
import type { ReviewRunner } from "../review-runner.js"

const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const HEX64 = "c".repeat(64)

function attestation(over: Record<string, unknown> = {}) {
  return {
    runId: "run-1",
    reviewId: "rev-1",
    binding: "local",
    verdict: "pass",
    target: { repoRemote: "github.com/acme/demo", baseSha: SHA_A, headSha: SHA_B },
    rangeSha: HEX64,
    manifestSha: "m".repeat(64),
    createdAt: "2026-01-01T00:00:00.000Z",
    attestor: {},
    lanes: [{ id: "lane-1", status: "pass", blocking: true, extra: "dropped" }],
    ...over,
  }
}

function stubRunner(opts: {
  entries?: Array<{ attestation: Record<string, unknown>; host: { repoRoot: string } }>
  annotations?: Record<string, unknown>
  runs?: Array<Record<string, unknown>>
} = {}) {
  const list = vi.fn(async (_filter?: unknown) => opts.entries ?? [])
  const getAnnotations = vi.fn(async (_key: unknown) => opts.annotations ?? {})
  const runner = {
    ledger: { list, getAnnotations },
    list: () => opts.runs ?? [],
  } as unknown as ReviewRunner
  return { runner, list, getAnnotations }
}

describe("reviewLedgerView — filter and range", () => {
  it("passes only the given filters to the ledger", async () => {
    const { runner, list } = stubRunner()
    await reviewLedgerView(runner, { repoRemote: "github.com/acme/demo", binding: "deep" })
    expect(list).toHaveBeenCalledWith({ repoRemote: "github.com/acme/demo", binding: "deep" })
  })

  it("takes a 64-hex range as the rangeSha", async () => {
    const { runner, list } = stubRunner()
    await reviewLedgerView(runner, { range: HEX64 })
    expect(list).toHaveBeenCalledWith({ rangeSha: HEX64 })
  })

  it("computes the rangeSha of a full-sha range without a checkout", async () => {
    const { runner, list } = stubRunner()
    await reviewLedgerView(runner, { range: `${SHA_A}..${SHA_B}` })
    expect(list).toHaveBeenCalledWith({ rangeSha: computeRangeSha({ baseSha: SHA_A, headSha: SHA_B }) })
  })

  it("rejects a malformed range or refs without cwd", async () => {
    const { runner } = stubRunner()
    await expect(reviewLedgerView(runner, { range: "nope" })).rejects.toThrow(
      "`range` must be `<base>..<head>` or a 64-hex rangeSha",
    )
    await expect(reviewLedgerView(runner, { range: "main..HEAD" })).rejects.toThrow(
      "refs in `range` need `cwd` to resolve; otherwise pass full 40-hex shas",
    )
  })

  it("expands the requester to its subtree only when asked and resolvable", async () => {
    const { runner, list } = stubRunner()
    const resolveSubtree = vi.fn((id: string) => [id, `${id}-child`])
    await reviewLedgerView(runner, { requesterSessionId: "s1", subtree: true }, { resolveSubtree })
    expect(list).toHaveBeenLastCalledWith({ requesterSessionIds: ["s1", "s1-child"] })
    await reviewLedgerView(runner, { requesterSessionId: "s1" }, { resolveSubtree })
    expect(list).toHaveBeenLastCalledWith({ requesterSessionIds: ["s1"] })
    await reviewLedgerView(runner, { requesterSessionId: "s1", subtree: true })
    expect(list).toHaveBeenLastCalledWith({ requesterSessionIds: ["s1"] })
  })
})

describe("reviewLedgerView — rows", () => {
  it("projects a settled entry to the compact row", async () => {
    const { runner, getAnnotations } = stubRunner({
      entries: [{ attestation: attestation(), host: { repoRoot: "/repo" } }],
      annotations: {
        pr: { provider: "github", repo: "acme/demo", number: 7, url: "https://github.com/acme/demo/pull/7" },
        prStatus: [
          { fetchedAt: "t1", state: "open", reviews: [] },
          { fetchedAt: "t2", state: "merged", reviews: [] },
        ],
      },
    })
    const view = await reviewLedgerView(runner, {})
    expect(getAnnotations).toHaveBeenCalledWith({
      repoRemote: "github.com/acme/demo",
      manifestSha: "m".repeat(64),
      binding: "local",
      rangeSha: HEX64,
    })
    expect(view).toEqual({
      total: 1,
      attestations: [
        {
          runId: "run-1",
          reviewId: "rev-1",
          binding: "local",
          verdict: "pass",
          repoRemote: "github.com/acme/demo",
          baseSha: SHA_A,
          headSha: SHA_B,
          rangeSha: HEX64,
          manifestSha: "m".repeat(64),
          createdAt: "2026-01-01T00:00:00.000Z",
          cwd: "/repo",
          pr: { provider: "github", repo: "acme/demo", number: 7, url: "https://github.com/acme/demo/pull/7" },
          prState: "merged",
          signed: false,
          lanes: [{ id: "lane-1", status: "pass", blocking: true }],
        },
      ],
    })
  })

  it("falls back to the attestation's own pr and flags dirty/signed", async () => {
    const pr = { provider: "github", repo: "acme/demo", number: 3, url: "https://github.com/acme/demo/pull/3" }
    const { runner } = stubRunner({
      entries: [
        {
          attestation: attestation({ pr, dirty: true, attestor: { signature: "sig" }, requester: { sessionId: "s1" } }),
          host: { repoRoot: "/repo" },
        },
      ],
    })
    const [row] = (await reviewLedgerView(runner, {})).attestations
    expect(row).toMatchObject({ pr, dirty: true, signed: true, requester: { sessionId: "s1" } })
    expect(row).not.toHaveProperty("prState")
  })

  it("puts running rows first, filtered and newest first, within the limit", async () => {
    const { runner } = stubRunner({
      entries: [
        { attestation: attestation({ runId: "done-1" }), host: { repoRoot: "/repo" } },
        { attestation: attestation({ runId: "done-2" }), host: { repoRoot: "/repo" } },
      ],
      runs: [
        { runId: "old", status: "running", startedAt: "2026-01-01T00:00:00.000Z", repoRemote: "github.com/acme/demo", lanes: [] },
        { runId: "new", status: "running", startedAt: "2026-01-02T00:00:00.000Z", binding: "local", requesterSessionId: "s1", lanes: [{ id: "l", status: "running", blocking: false }] },
        { runId: "finished", status: "done", startedAt: "2026-01-03T00:00:00.000Z", lanes: [] },
      ],
    })
    const view = await reviewLedgerView(runner, { includeRunning: true, limit: 3 })
    expect(view.total).toBe(4)
    expect(view.attestations.map(r => r.runId)).toEqual(["new", "old", "done-1"])
    expect(view.attestations[0]).toEqual({
      runId: "new",
      status: "running",
      binding: "local",
      createdAt: "2026-01-02T00:00:00.000Z",
      requester: { sessionId: "s1" },
      lanes: [{ id: "l", status: "running", blocking: false }],
    })
  })

  it("filters running rows by remote, binding and requester", async () => {
    const runs = [
      { runId: "a", status: "running", startedAt: "2026-01-01T00:00:00.000Z", repoRemote: "r1", binding: "local", requesterSessionId: "s1", lanes: [] },
      { runId: "b", status: "running", startedAt: "2026-01-01T00:00:00.000Z", repoRemote: "r2", binding: "local", requesterSessionId: "s1", lanes: [] },
      { runId: "c", status: "running", startedAt: "2026-01-01T00:00:00.000Z", repoRemote: "r1", binding: "deep", requesterSessionId: "s1", lanes: [] },
      { runId: "d", status: "running", startedAt: "2026-01-01T00:00:00.000Z", repoRemote: "r1", binding: "local", lanes: [] },
    ]
    const { runner } = stubRunner({ runs })
    const view = await reviewLedgerView(runner, {
      includeRunning: true,
      repoRemote: "r1",
      binding: "local",
      requesterSessionId: "s1",
    })
    expect(view.attestations.map(r => r.runId)).toEqual(["a"])
  })

  it("defaults the limit to 50 and leaves running rows out unless asked", async () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({
      attestation: attestation({ runId: `run-${i}` }),
      host: { repoRoot: "/repo" },
    }))
    const { runner } = stubRunner({
      entries,
      runs: [{ runId: "live", status: "running", startedAt: "x", lanes: [] }],
    })
    const view = await reviewLedgerView(runner, {})
    expect(view.total).toBe(60)
    expect(view.attestations).toHaveLength(50)
    expect(view.attestations.some(r => r.runId === "live")).toBe(false)
  })
})
