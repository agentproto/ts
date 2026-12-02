/**
 * T11 — push and snapshot are two reports of one fact (AIP-60, feeds: natural
 * key and `replayed`). For every GitHub event family the live webhook and the
 * repository-scope snapshot give the same natural key, so the subscriber gets
 * ONE delivery whichever path reports first. The snapshot side is the real
 * `local-gh` GraphQL parsing, fed by the fake GitHub; its events are the
 * `replayed` ones a catch-up produces.
 */

import { describe, expect, it } from "vitest"
import { localGhSentinelProvider } from "@agentproto/sentinel"

import { createPushHarness, type PushHarness } from "./support/push-harness.js"

const REPO = "o/r"
const FEED = `github:${REPO}`
const TYPES = [
  "github.pull_request.opened",
  "github.pull_request.ready_for_review",
  "github.pull_request.closed",
  "github.pull_request_review.submitted",
  "github.check_suite.completed",
  "github.workflow_run.completed",
]

interface Node {
  number: number
  isDraft?: boolean
  state?: string
  merged?: boolean
  closedAt?: string | null
  createdAt?: string
  reviews?: unknown[]
  suites?: unknown[]
  contexts?: unknown[]
}

function node(n: Node): unknown {
  return {
    number: n.number,
    title: "t",
    url: `https://github.com/${REPO}/pull/${n.number}`,
    isDraft: n.isDraft ?? false,
    state: n.state ?? "OPEN",
    merged: n.merged ?? false,
    closedAt: n.closedAt ?? null,
    createdAt: n.createdAt ?? "2025-12-31T00:00:00.000Z",
    headRefOid: "s1",
    headRefName: "feature",
    author: { login: "alice" },
    reviews: { nodes: n.reviews ?? [] },
    commits: { nodes: [{ commit: { checkSuites: { nodes: n.suites ?? [] }, statusCheckRollup: { contexts: { nodes: n.contexts ?? [] } } } }] },
  }
}

const graphqlOf = (nodes: unknown[]) => () => ({ data: { repository: { pullRequests: { nodes } } } })

interface Family {
  name: string
  before: unknown[]
  after: unknown[]
  push: { event: string; payload: Record<string, unknown> }
}

const prPayload = (action: string, extra: Record<string, unknown> = {}, pr: Record<string, unknown> = {}) => ({
  action,
  number: 5,
  pull_request: { number: 5, title: "t", html_url: "u", head: { sha: "s1" }, ...pr },
  repository: { full_name: REPO },
  sender: { login: "alice" },
  ...extra,
})

const FAMILIES: Family[] = [
  {
    name: "opened",
    before: [node({ number: 4 })],
    after: [node({ number: 4 }), node({ number: 9, createdAt: "2026-01-01T00:00:30.000Z" })],
    push: { event: "pull_request", payload: { ...prPayload("opened"), number: 9, pull_request: { number: 9, title: "t", html_url: "u", head: { sha: "s1" } } } },
  },
  {
    name: "ready for review",
    before: [node({ number: 5, isDraft: true })],
    after: [node({ number: 5, isDraft: false })],
    push: { event: "pull_request", payload: prPayload("ready_for_review") },
  },
  {
    name: "closed (merged)",
    before: [node({ number: 5 })],
    after: [node({ number: 5, state: "MERGED", merged: true, closedAt: "2026-01-01T00:00:40Z" })],
    push: { event: "pull_request", payload: prPayload("closed", {}, { merged: true, closed_at: "2026-01-01T00:00:40Z" }) },
  },
  {
    name: "review submitted",
    before: [node({ number: 5 })],
    after: [node({ number: 5, reviews: [{ databaseId: 777, author: { login: "bob" }, state: "APPROVED", submittedAt: "2026-01-01T00:00:40Z" }] })],
    push: {
      event: "pull_request_review",
      payload: { action: "submitted", pull_request: { number: 5 }, review: { id: 777, state: "approved", user: { login: "bob" } }, repository: { full_name: REPO }, sender: { login: "bob" } },
    },
  },
  {
    name: "CI completed",
    before: [node({ number: 5 })],
    after: [
      node({
        number: 5,
        suites: [{ status: "COMPLETED", conclusion: "SUCCESS", app: { name: "GitHub Actions" }, workflowRun: { workflow: { name: "CI" } } }],
        contexts: [{ __typename: "CheckRun", name: "build", conclusion: "SUCCESS", status: "COMPLETED" }],
      }),
    ],
    push: {
      event: "workflow_run",
      payload: { action: "completed", workflow_run: { name: "CI", conclusion: "success", head_sha: "s1", pull_requests: [{ number: 5 }] }, repository: { full_name: REPO } },
    },
  },
]

async function setup(h: PushHarness, family: Family) {
  const sentinel = await h.subscribe(`github:${REPO}`, 0, { kind: "never" }, TYPES)
  const poller = localGhSentinelProvider({ gh: h.github.gh, nowMs: () => h.clock.now() })
  h.github.graphql = graphqlOf(family.before)
  const baseline = await poller.snapshotPoll!(FEED, undefined)
  expect(baseline.events).toEqual([])
  h.clock.advance(60_000)
  h.github.graphql = graphqlOf(family.after)
  const snapshot = async () => {
    const out = await poller.snapshotPoll!(FEED, baseline.cursor)
    expect(out.events.length).toBeGreaterThan(0)
    expect(out.events.every(e => e.replayed === true)).toBe(true)
    return h.daemon.runtime.deliverPushed(sentinel.id, out.events)
  }
  return { sentinel, snapshot }
}

describe("T11 — push/snapshot twins, one delivery per fact", () => {
  for (const family of FAMILIES) {
    it(`${family.name}: push then snapshot`, async () => {
      const h = await createPushHarness()
      const { snapshot } = await setup(h, family)
      const delivery = await h.github.emit(REPO, family.push.event, family.push.payload)
      expect(delivery.status_code).toBe(200)
      expect(h.session.inbox).toHaveLength(1)

      await snapshot()
      expect(h.session.inbox).toHaveLength(1)
      await h.stop()
    })

    it(`${family.name}: snapshot then push`, async () => {
      const h = await createPushHarness()
      const { snapshot } = await setup(h, family)
      await snapshot()
      expect(h.session.inbox).toHaveLength(1)

      const delivery = await h.github.emit(REPO, family.push.event, family.push.payload)
      expect(delivery.status_code).toBe(200)
      expect(h.session.inbox).toHaveLength(1)
      await h.stop()
    })
  }

  it("a fact the snapshot cannot twin is still delivered (at least once)", async () => {
    const h = await createPushHarness()
    await h.subscribe(`github:${REPO}`, 0, { kind: "never" }, [...TYPES, "github.issue_comment.created"])
    await h.github.emit(REPO, "issue_comment", {
      action: "created",
      issue: { number: 5, pull_request: {} },
      comment: { id: 1, user: { login: "bob" }, html_url: "u" },
      repository: { full_name: REPO },
    })
    expect(h.session.inbox).toHaveLength(1)
    await h.stop()
  })
})
