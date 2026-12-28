/**
 * Repo-scope `local-gh` sentinel: one watch over EVERY PR of a repo
 * (`github:owner/repo`), fed by one GraphQL call per tick.
 */

import { describe, expect, it } from "vitest"
import type { GhRunner } from "../local-types.js"
import { localGhSentinelProvider, LOCAL_GH_SLUG } from "../sentinel-providers/local-gh.js"
import { singleMatch, type SentinelHandle, type SentinelSpec } from "../sentinel-providers/types.js"
import { createSentinelStore } from "../sentinel-store.js"
import { createSentinelRuntime, type SentinelRuntimeRegistry } from "../sentinel-runtime.js"
import type { SendMessageResult } from "../local-types.js"
import type { SessionMessage } from "../local-types.js"

interface FakePr {
  number: number
  title: string
  state: "OPEN" | "MERGED" | "CLOSED"
  isDraft: boolean
  createdAt: string
  headRefOid: string
  headRefName: string
  author: string
  reviews: Array<{ login: string; state: string; submittedAt: string }>
  checks: Array<{ name: string; conclusion: string | null; databaseId?: number; workflow?: string }>
  suites?: Array<{ app: string; status: string; conclusion?: string; workflow?: string; databaseId?: number }>
}

const REPO = "acme/widgets"
const REPO_SUBJECT = `github:${REPO}`

function pr(number: number, over: Partial<FakePr> = {}): FakePr {
  return {
    number,
    title: `PR ${number}`,
    state: "OPEN",
    isDraft: false,
    createdAt: "2026-10-05T10:00:00Z",
    headRefOid: `sha${number}`,
    headRefName: `pm-brain/pr-${number}`,
    author: "alice",
    reviews: [],
    checks: [],
    ...over,
  }
}

interface FakeRun {
  databaseId: number
  workflowName: string
  conclusion: string | null
  event: string
  headBranch: string
}

function fakeGh(prs: FakePr[], calls?: string[][], runs: FakeRun[] = []): GhRunner {
  return async args => {
    calls?.push([...args])
    if (args[0] === "run" && args[1] === "list") {
      return JSON.stringify(
        runs.map(r => ({
          ...r,
          headSha: "abc1234",
          url: `https://github.com/${REPO}/actions/runs/${r.databaseId}`,
          createdAt: "2026-10-05T12:00:00Z",
          status: r.conclusion === null ? "in_progress" : "completed",
        })),
      )
    }
    if (args[0] !== "api" || args[1] !== "graphql") throw new Error(`fakeGh: unexpected ${args.join(" ")}`)
    return JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: prs.map(p => ({
              number: p.number,
              title: p.title,
              url: `https://github.com/${REPO}/pull/${p.number}`,
              isDraft: p.isDraft,
              state: p.state,
              createdAt: p.createdAt,
              headRefOid: p.headRefOid,
              headRefName: p.headRefName,
              author: { login: p.author },
              reviews: {
                nodes: p.reviews.map(r => ({ author: { login: r.login }, state: r.state, submittedAt: r.submittedAt })),
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      checkSuites: {
                        nodes: (p.suites ?? []).map(s => ({
                          status: s.status,
                          conclusion: s.conclusion ?? null,
                          databaseId: s.databaseId ?? null,
                          app: { name: s.app },
                          workflowRun: s.workflow ? { workflow: { name: s.workflow } } : null,
                        })),
                      },
                      statusCheckRollup: {
                        contexts: {
                          nodes: p.checks.map(c => ({
                            __typename: "CheckRun",
                            name: c.name,
                            status: c.conclusion === null ? "IN_PROGRESS" : "COMPLETED",
                            conclusion: c.conclusion === null ? null : c.conclusion.toUpperCase(),
                            ...(c.databaseId !== undefined ? { databaseId: c.databaseId } : {}),
                            ...(c.workflow ? { checkSuite: { workflowRun: { workflow: { name: c.workflow } } } } : {}),
                          })),
                        },
                      },
                    },
                  },
                ],
              },
            })),
          },
        },
      },
    })
  }
}

function repoSpec(until: SentinelSpec["until"] = { kind: "never" }): SentinelSpec {
  return {
    match: singleMatch(REPO_SUBJECT),
    until,
    target: { kind: "session", sessionId: "sess_brain", urgency: "next-turn" },
    provider: LOCAL_GH_SLUG,
  }
}

const DELIVERY = { mode: "poll", intervalMs: 15_000 } as const

async function step(
  provider: ReturnType<typeof localGhSentinelProvider>,
  handle: SentinelHandle,
): Promise<{ handle: SentinelHandle; types: string[]; events: Awaited<ReturnType<NonNullable<typeof provider.poll>>>["events"] }> {
  const r = await provider.poll!(handle, 50)
  return { handle: { ...handle, cursor: r.cursor }, types: r.events.map(e => `${e.type}#${e.subject.split("#")[1]}`), events: r.events }
}

describe("local-gh repo scope", () => {
  it("accepts a bare repo subject only with until:never, and defaults to verdict-level types", async () => {
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh([]) })
    await expect(provider.create(repoSpec({ kind: "subject_terminal" }), DELIVERY)).rejects.toThrow(/until "never"/)
    const handle = await provider.create(repoSpec(), DELIVERY)
    expect(handle.state).toEqual({ repo: REPO })
    expect(provider.defaultTypes(REPO_SUBJECT)).toEqual(
      expect.arrayContaining([
        "github.pull_request.opened",
        "github.pull_request.ready_for_review",
        "github.check_suite.completed",
        "github.pull_request_review.submitted",
        "github.pull_request.closed",
      ]),
    )
    expect(provider.defaultTypes(REPO_SUBJECT)).not.toContain("github.pull_request.synchronize")
  })

  it("the baseline poll is silent and costs one gh call", async () => {
    const calls: string[][] = []
    const prs = [pr(1), pr(2, { state: "MERGED" }), pr(3, { checks: [{ name: "ci", conclusion: "success" }] })]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs, calls), nowMs: () => Date.parse("2026-10-05T12:00:00Z") })
    const handle = await provider.create(repoSpec(), DELIVERY)
    const first = await step(provider, handle)
    expect(first.types).toEqual([])
    expect(calls.filter(c => c[0] === "api")).toHaveLength(1)
    const second = await step(provider, first.handle)
    expect(second.types).toEqual([])
  })

  it("reports a failed non-PR workflow run once; baseline runs and PR runs stay silent", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const runs: FakeRun[] = [
      { databaseId: 1, workflowName: "Conformance", conclusion: "failure", event: "workflow_dispatch", headBranch: "main" },
    ]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh([], undefined, runs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    const baseline = await step(provider, handle)
    expect(baseline.types).toEqual([]) // pre-existing red is history
    handle = baseline.handle

    now += 60_000
    runs.push(
      { databaseId: 2, workflowName: "Conformance", conclusion: "failure", event: "workflow_dispatch", headBranch: "main" },
      { databaseId: 3, workflowName: "CI", conclusion: "failure", event: "pull_request", headBranch: "feat" },
      { databaseId: 4, workflowName: "CI", conclusion: "success", event: "push", headBranch: "main" },
    )
    const next = await step(provider, handle)
    expect(next.types).toEqual(["github.workflow_run.completed#undefined"])
    expect(next.events[0]!.data).toMatchObject({ runId: 2, workflow: "Conformance", branch: "main", conclusion: "failure" })

    now += 60_000
    const again = await step(provider, next.handle)
    expect(again.types).toEqual([])
  })

  it("reports a new PR, draft -> ready, the CI verdict once per head, a review, and the merge", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = [pr(1, { createdAt: "2026-10-01T00:00:00Z" })]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs.push(pr(2, { isDraft: true, createdAt: "2026-10-05T12:00:30Z", checks: [{ name: "lint", conclusion: null }] }))
    let r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual(["github.pull_request.opened#2"])
    expect(r.events[0]!.summary).toContain("(draft)")
    expect(r.events[0]!.data).toMatchObject({ title: "PR 2", author: "alice", draft: true, headRefName: "pm-brain/pr-2" })

    now += 60_000
    prs[1]!.isDraft = false
    r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual(["github.pull_request.ready_for_review#2"])

    // CI: still running -> silent; one check fails -> verdict now, not at the end.
    now += 60_000
    prs[1]!.checks = [
      { name: "lint", conclusion: "failure" },
      { name: "test", conclusion: null },
    ]
    r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual(["github.check_suite.completed#2"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "failure", failed: ["lint"] })

    now += 60_000
    prs[1]!.checks = [
      { name: "lint", conclusion: "failure" },
      { name: "test", conclusion: "success" },
    ]
    r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual([])

    // New head, green -> a fresh verdict.
    now += 60_000
    prs[1]!.headRefOid = "sha2b"
    prs[1]!.checks = [{ name: "lint", conclusion: "success" }]
    r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual(["github.check_suite.completed#2"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "success" })

    now += 60_000
    prs[1]!.reviews = [{ login: "bob", state: "APPROVED", submittedAt: "2026-10-05T12:09:00Z" }]
    r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual(["github.pull_request_review.submitted#2"])

    now += 60_000
    prs[1]!.state = "MERGED"
    r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual(["github.pull_request.closed#2"])
    expect(r.events[0]!.terminal).toBe(true)

    // The merged PR stays in the listing: no replay of its reviews/closure.
    now += 60_000
    r = await step(provider, handle)
    expect(r.types).toEqual([])
  })

  it("judges a check by its newest run: a cancelled run superseded on the same head is not a failure", async () => {
    // A `pull_request` workflow with `cancel-in-progress` runs on `opened`,
    // then again on the `edited` a bot makes to the PR body: the head carries
    // one cancelled and one newer run of the same check.
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs.push(pr(3, { createdAt: "2026-10-05T12:00:30Z" }))
    handle = (await step(provider, handle)).handle

    const footer = (databaseId: number, conclusion: string | null) => ({
      name: "Provenance footer",
      workflow: "PR provenance footer",
      databaseId,
      conclusion,
    })
    now += 60_000
    prs[0]!.checks = [footer(10, "cancelled"), footer(12, null), { name: "Build", workflow: "CI", databaseId: 11, conclusion: "success" }]
    let r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual([])

    now += 60_000
    prs[0]!.checks = [footer(10, "cancelled"), footer(12, "success"), { name: "Build", workflow: "CI", databaseId: 11, conclusion: "success" }]
    r = await step(provider, handle)
    handle = r.handle
    expect(r.types).toEqual(["github.check_suite.completed#3"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "success" })
    expect(r.events[0]!.data).not.toHaveProperty("failed")
  })

  it("stays silent while a workflow of the head is still running, even if every check registered so far has settled", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs = [pr(1)]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let { handle } = await step(provider, await provider.create(repoSpec(), DELIVERY))
    const tick = async () => {
      now += 60_000
      const r = await step(provider, handle)
      handle = r.handle
      return r.events.map(e => (e.data as { conclusion?: string }).conclusion)
    }

    // Right after a push: a path-filtered workflow is already skipped, the main
    // one has started but its jobs are not registered as checks yet.
    const bundle = { app: "GitHub Actions", workflow: "Bundle", status: "COMPLETED", conclusion: "SKIPPED" }
    prs[0]!.headRefOid = "sha1b"
    prs[0]!.checks = [{ name: "bundle", conclusion: "skipped", workflow: "Bundle" }]
    prs[0]!.suites = [bundle, { app: "GitHub Actions", workflow: "PR checks", status: "QUEUED" }]
    expect(await tick()).toEqual([])

    // Between two waves of jobs: everything listed is green, the run is not over.
    prs[0]!.checks.push({ name: "plan", conclusion: "success", workflow: "PR checks" })
    prs[0]!.suites = [bundle, { app: "GitHub Actions", workflow: "PR checks", status: "IN_PROGRESS" }]
    expect(await tick()).toEqual([])

    // The real verdict lands once.
    prs[0]!.checks.push({ name: "test", conclusion: "success", workflow: "PR checks" })
    prs[0]!.suites = [bundle, { app: "GitHub Actions", workflow: "PR checks", status: "COMPLETED", conclusion: "SUCCESS" }]
    expect(await tick()).toEqual(["success"])
    expect(await tick()).toEqual([])
  })

  it("reports a failure at once while a workflow is still running", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs = [pr(1)]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    const { handle } = await step(provider, await provider.create(repoSpec(), DELIVERY))
    now += 60_000
    prs[0]!.checks = [{ name: "lint", conclusion: "failure", workflow: "PR checks" }]
    prs[0]!.suites = [{ app: "GitHub Actions", workflow: "PR checks", status: "IN_PROGRESS" }]
    const r = await step(provider, handle)
    expect(r.events.map(e => e.data)).toMatchObject([{ conclusion: "failure" }])
  })

  it("does not wait for an app suite that never runs a workflow", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs = [pr(1)]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    const { handle } = await step(provider, await provider.create(repoSpec(), DELIVERY))
    now += 60_000
    prs[0]!.checks = [{ name: "test", conclusion: "success", workflow: "PR checks" }]
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "PR checks", status: "COMPLETED", conclusion: "SUCCESS" },
      { app: "Some App", status: "QUEUED" },
    ]
    const r = await step(provider, handle)
    expect(r.events.map(e => e.data)).toMatchObject([{ conclusion: "success" }])
  })

  it("a cancelled check alongside a passing one yields a neutral verdict, not a CI failure", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs.push(
      pr(
        4,
        {
          createdAt: "2026-10-05T12:00:30Z",
          checks: [
            { name: "Provenance footer", workflow: "PR provenance footer", databaseId: 20, conclusion: null },
            { name: "Build", workflow: "CI", databaseId: 21, conclusion: null },
          ],
        },
      ),
    )
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs[0]!.checks = [
      { name: "Provenance footer", workflow: "PR provenance footer", databaseId: 20, conclusion: "cancelled" },
      { name: "Build", workflow: "CI", databaseId: 21, conclusion: "success" },
    ]
    const r = await step(provider, handle)
    expect(r.types).toEqual(["github.check_suite.completed#4"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "neutral" })
    expect(r.events[0]!.data).not.toHaveProperty("failed")
  })

  it("calls a suite that failed without running a single job a CI failure, not a false green", async () => {
    // A workflow file GitHub cannot parse never starts a job: it produces a
    // settled check suite in `failure` (often `startup_failure`) with NO check
    // run at all. The head's other workflows are green, so a rollup over check
    // runs alone announces "CI success" while GitHub's own merge box is red.
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs.push(pr(8, { createdAt: "2026-10-05T12:00:30Z" }))
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs[0]!.checks = [
      { name: "build", workflow: "CI", databaseId: 20, conclusion: "success" },
      { name: "test", workflow: "CI", databaseId: 21, conclusion: "success" },
    ]
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", databaseId: 30 },
      { app: "GitHub Actions", workflow: "Policy", status: "COMPLETED", conclusion: "FAILURE", databaseId: 31 },
    ]
    const r = await step(provider, handle)
    expect(r.types).toEqual(["github.check_suite.completed#8"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "failure", failed: ["Policy"] })
    expect(r.events[0]!.summary).toContain("CI failure")
  })

  it("reads a failed suite as a failure even when the head has no check run at all", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = [pr(1)]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    const { handle } = await step(provider, await provider.create(repoSpec(), DELIVERY))

    now += 60_000
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "Policy", status: "COMPLETED", conclusion: "STARTUP_FAILURE", databaseId: 40 },
    ]
    const r = await step(provider, handle)
    expect(r.events.map(e => e.data)).toMatchObject([{ conclusion: "failure", failed: ["Policy"] }])
  })

  it("judges a suite by its newest run: a rerun that passed clears the earlier failure", async () => {
    // Two runs of one workflow on the same head (an `opened` run that failed,
    // then the `edited` run a bot's PR-body edit triggered): GitHub judges the
    // workflow by its most recent run, so the stale failure is not a failure.
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs.push(pr(7, { createdAt: "2026-10-05T12:00:30Z" }))
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs[0]!.checks = [{ name: "build", workflow: "CI", databaseId: 20, conclusion: "success" }]
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE", databaseId: 30 },
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", databaseId: 41 },
    ]
    const r = await step(provider, handle)
    expect(r.types).toEqual(["github.check_suite.completed#7"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "success" })
    expect(r.events[0]!.data).not.toHaveProperty("failed")
  })

  it("stays silent while a newer run of a failing workflow is still going", async () => {
    // A rerun of the failed workflow is in progress on the same head (suite 41
    // over the failed suite 30): GitHub's merge box is pending and the rerun may
    // supersede the failure, so the watch must not announce the old red.
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs.push(pr(5, { createdAt: "2026-10-05T12:00:30Z" }))
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs[0]!.checks = [{ name: "build", workflow: "CI", databaseId: 20, conclusion: "success" }]
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE", databaseId: 30 },
      { app: "GitHub Actions", workflow: "CI", status: "IN_PROGRESS", databaseId: 41 },
    ]
    expect((await step(provider, handle)).types).toEqual([])

    now += 60_000
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE", databaseId: 30 },
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", databaseId: 41 },
    ]
    const r = await step(provider, handle)
    expect(r.types).toEqual(["github.check_suite.completed#5"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "success" })
    expect(r.events[0]!.data).not.toHaveProperty("failed")
  })

  it("does not read a cancelled suite as a failure, nor a still-running one as a verdict", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle

    now += 60_000
    prs.push(pr(6, { createdAt: "2026-10-05T12:00:30Z" }))
    handle = (await step(provider, handle)).handle

    // A workflow settles green, its sibling is still running: no verdict yet,
    // and the cancelled run of a superseded workflow is not a failure either.
    now += 60_000
    prs[0]!.checks = [{ name: "build", workflow: "CI", databaseId: 20, conclusion: "success" }]
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", databaseId: 30 },
      { app: "GitHub Actions", workflow: "Superseded", status: "COMPLETED", conclusion: "CANCELLED", databaseId: 31 },
      { app: "GitHub Actions", workflow: "PR checks", status: "IN_PROGRESS", databaseId: 32 },
    ]
    expect((await step(provider, handle)).types).toEqual([])

    now += 60_000
    prs[0]!.suites = [
      { app: "GitHub Actions", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", databaseId: 30 },
      { app: "GitHub Actions", workflow: "Superseded", status: "COMPLETED", conclusion: "CANCELLED", databaseId: 31 },
      { app: "GitHub Actions", workflow: "PR checks", status: "COMPLETED", conclusion: "SUCCESS", databaseId: 32 },
    ]
    const r = await step(provider, handle)
    expect(r.types).toEqual(["github.check_suite.completed#6"])
    expect(r.events[0]!.data).toMatchObject({ conclusion: "success" })
  })

  it("does not announce PRs that predate the watch, even when they fall out of the stored set", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = [pr(1, { createdAt: "2026-09-01T00:00:00Z" })]
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle
    now += 60_000
    prs.push(pr(7, { createdAt: "2026-08-01T00:00:00Z", state: "MERGED" }))
    expect((await step(provider, handle)).types).toEqual([])
  })

  it("a PR opened and merged between two ticks yields opened + closed", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle
    now += 60_000
    prs.push(pr(9, { createdAt: "2026-10-05T12:00:20Z", state: "MERGED" }))
    const r = await step(provider, handle)
    expect(r.types).toEqual(["github.pull_request.opened#9", "github.pull_request.closed#9"])
  })

  it("a gh failure backs off without losing the known PRs", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = [pr(1)]
    let fail = false
    const inner = fakeGh(prs)
    const provider = localGhSentinelProvider({
      minPollIntervalMs: 0,
      gh: async args => {
        if (fail) throw new Error("rate limited")
        return inner(args)
      },
      nowMs: () => now,
    })
    let handle = await provider.create(repoSpec(), DELIVERY)
    handle = (await step(provider, handle)).handle
    fail = true
    now += 60_000
    handle = (await step(provider, handle)).handle
    expect(await provider.status!(handle)).toMatchObject({ ok: false })
    fail = false
    now += 16 * 60_000
    prs.push(pr(2, { createdAt: "2026-10-05T12:05:00Z" }))
    expect((await step(provider, handle)).types).toEqual(["github.pull_request.opened#2"])
  })
})

describe("repo-scope watch through SentinelRuntime", () => {
  it("delivers each PR's events to the watcher and stays active after merges", async () => {
    let now = Date.parse("2026-10-05T12:00:00Z")
    const prs: FakePr[] = []
    const provider = localGhSentinelProvider({ minPollIntervalMs: 0, gh: fakeGh(prs), nowMs: () => now })
    const store = createSentinelStore({ persist: false })
    const handle = await provider.create(repoSpec(), DELIVERY)
    const sentinel = store.create({ provider: LOCAL_GH_SLUG, handle, spec: repoSpec() })
    const sent: SessionMessage[] = []
    const registry = {
      async sendMessage(msg: SessionMessage): Promise<SendMessageResult> {
        sent.push(msg)
        return { delivered: true } as unknown as SendMessageResult
      },
    } as unknown as SentinelRuntimeRegistry
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: async slug => (slug === LOCAL_GH_SLUG ? provider : null),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    await runtime.pollOnce() // baseline
    now += 60_000
    prs.push(pr(5, { createdAt: "2026-10-05T12:00:10Z" }), pr(6, { createdAt: "2026-10-05T12:00:20Z" }))
    await runtime.pollOnce()
    expect(sent.map(m => m.correlationId)).toEqual([`sentinel:${REPO_SUBJECT}#5`, `sentinel:${REPO_SUBJECT}#6`])

    now += 60_000
    prs[0]!.state = "MERGED"
    prs[1]!.state = "CLOSED"
    await runtime.pollOnce()
    expect(sent).toHaveLength(4)
    expect(store.get(sentinel.id)?.status).toBe("active")
  })
})
