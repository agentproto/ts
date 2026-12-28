/**
 * `sentinel_watch` refuses a type no provider can send, reports the types the
 * chosen provider never sends, and says what the provider does send.
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { GITHUB_DEFAULT_PR_TYPES, GITHUB_EMITTED_TYPES } from "../sentinel-github-normalize.js"
import { LOCAL_GH_EMITTED_TYPES, LOCAL_GH_REPO_EMITTED_TYPES, localGhSentinelProvider } from "../sentinel-providers/local-gh.js"
import { createFakeSentinelProvider } from "../sentinel-providers/fake.js"
import type { SentinelProviderHandle } from "../sentinel-providers/types.js"
import { SESSION_DEFAULT_TYPES } from "../sentinel-providers/session.js"
import { createSentinelStore, type SentinelStore } from "../sentinel-store.js"
import { createSentinelWatch, registerSentinelTools, type SentinelWatchDeps } from "../sentinel-tools.js"
import { canArrive, summariseEmits } from "../sentinel-watch-types.js"

const PR_URL = "https://github.com/example-org/example-repo/pull/7"
const SUBJECT = "github:example-org/example-repo#7"
const SESSION = "sess_a"

const localGhEmits = localGhSentinelProvider({ gh: async () => "{}" }).emittedTypes!

function build(opts: { withEmits?: boolean } = {}) {
  const withEmits = opts.withEmits ?? true
  const store: SentinelStore = createSentinelStore({ persist: false })
  const localGh: SentinelProviderHandle = createFakeSentinelProvider({ slug: "local-gh" })
  const webhook: SentinelProviderHandle = createFakeSentinelProvider({ slug: "webhook" })
  const bare: SentinelProviderHandle = createFakeSentinelProvider({ slug: "bare" })
  if (withEmits) {
    Object.assign(localGh, { emittedTypes: localGhEmits })
    Object.assign(webhook, {
      emittedTypes: (s: string) => (s.startsWith("github:") ? GITHUB_EMITTED_TYPES : undefined),
    })
  }
  const providers: Record<string, SentinelProviderHandle> = { "local-gh": localGh, webhook, bare }
  const deps: SentinelWatchDeps = {
    store,
    resolveProvider: async slug => providers[slug] ?? null,
    isSessionAlive: () => true,
    publicUrl: () => undefined,
  }
  return { store, deps }
}

describe("sentinel_watch type check (shared create path, the HTTP route calls it)", () => {
  it("refuses an invented type: nothing stored, the message names it, lists what local-gh emits and the right one", async () => {
    const { store, deps } = build()
    const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["pr.merged", "ci.failed"] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toBe("unknown_types")
    expect(r.message).toContain("`pr.merged`")
    expect(r.message).toContain("`ci.failed`")
    expect(r.message).toContain("github.pull_request.closed")
    expect(r.message).toContain("data.merged")
    expect(r.message).toContain("github.check_suite.completed")
    expect(store.list()).toHaveLength(0)
  })

  it("an invented name is refused even next to a real one, and nothing is stored", async () => {
    const { store, deps } = build()
    const r = await createSentinelWatch(deps, {
      subject: SUBJECT,
      sessionId: SESSION,
      types: ["github.pull_request.closed", "pr.merged"],
    })
    expect(r).toMatchObject({ ok: false, error: "unknown_types" })
    expect(store.list()).toHaveLength(0)
  })

  it("a real type local-gh never sends, next to one it sends: created, and reported in neverSent", async () => {
    const { store, deps } = build()
    const r = await createSentinelWatch(deps, {
      subject: SUBJECT,
      sessionId: SESSION,
      types: ["github.pull_request.closed", "github.issue_comment.created"],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.neverSent).toEqual(["github.issue_comment.created"])
    expect(r.emits).toEqual([...LOCAL_GH_EMITTED_TYPES])
    expect(store.list()).toHaveLength(1)
  })

  it("only never-sent real types: refused with types_never_sent, naming the provider that would send them", async () => {
    const { store, deps } = build()
    const r = await createSentinelWatch(deps, {
      subject: SUBJECT,
      sessionId: SESSION,
      types: ["github.issue_comment.created", "github.pull_request.synchronize"],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toBe("types_never_sent")
    expect(r.message).toContain("webhook")
    expect(r.message).toContain("`github.issue_comment.created`")
    expect(store.list()).toHaveLength(0)
  })

  it("the same comment type is fine on the webhook provider", async () => {
    const { deps } = build()
    const r = await createSentinelWatch(deps, {
      subject: SUBJECT,
      sessionId: SESSION,
      provider: "webhook",
      types: ["github.issue_comment.created"],
    })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.neverSent).toBeUndefined()
  })

  it("accepts a glob that can match an emitted type, refuses one that cannot", async () => {
    const { deps } = build()
    const ok = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.pull_request.*"] })
    expect(ok.ok).toBe(true)
    const other = build()
    const bad = await createSentinelWatch(other.deps, { subject: SUBJECT, sessionId: SESSION, types: ["pr.*"] })
    expect(bad).toMatchObject({ ok: false, error: "unknown_types" })
  })

  it("the default PR set with prUrl alone still works and lists its silent types", async () => {
    const { deps } = build()
    const r = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.sentinel.spec.match[0]!.types).toEqual([...GITHUB_DEFAULT_PR_TYPES])
    expect(r.neverSent).toEqual([
      "github.workflow_run.completed",
      "github.pull_request.synchronize",
      "github.issue_comment.created",
    ])
    expect(r.emits).toEqual([...LOCAL_GH_EMITTED_TYPES])
  })

  it("a provider without emittedTypes is unaffected: any type accepted, no emits, no neverSent", async () => {
    const { store, deps } = build({ withEmits: false })
    const r = await createSentinelWatch(deps, { subject: "x:thing", sessionId: SESSION, provider: "bare", types: ["pr.merged"] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.emits).toBeUndefined()
    expect(r.neverSent).toBeUndefined()
    expect(store.list()).toHaveLength(1)
  })

  it("an explicit provider that declares nothing for a non-GitHub subject makes no claim and refuses nothing", async () => {
    const { deps } = build()
    const r = await createSentinelWatch(deps, { subject: "x:thing", sessionId: SESSION, provider: "bare", types: ["whatever"] })
    expect(r.ok).toBe(true)
  })
})

describe("plausible invented GitHub names", () => {
  const CASES: Array<[string, string]> = [
    ["github.pull_request.merged", "github.pull_request.closed"],
    ["github.pull_request.approved", "github.pull_request_review.submitted"],
    ["github.pull_request_review.approved", "github.pull_request_review.submitted"],
    ["github.check_suite.failed", "github.check_suite.completed"],
    ["github.workflow_run.failed", "github.workflow_run.completed"],
  ]
  for (const provider of ["local-gh", "webhook"]) {
    for (const [bad, good] of CASES) {
      it(`${bad} is refused under ${provider}, suggesting ${good}`, async () => {
        const { store, deps } = build()
        const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, provider, types: [bad] })
        expect(r.ok).toBe(false)
        if (r.ok) return
        expect(r.error).toBe("unknown_types")
        expect(r.message).toContain(`\`${bad}\` -> ${good}`)
        expect(r.message).not.toContain("would send")
        expect(store.list()).toHaveLength(0)
      })
    }
  }

  it("a merge hint names data.merged and an approval hint names data.state", async () => {
    const { deps } = build()
    const m = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.pull_request.merged"] })
    const a = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.pull_request.approved"] })
    expect(!m.ok && m.message).toContain("data.merged")
    expect(!a.ok && a.message).toContain("data.state")
  })

  it("github.pull_request.reopened: never sent by local-gh (reported next to a sent type), offered on webhook", async () => {
    const { deps } = build()
    const mixed = await createSentinelWatch(deps, {
      subject: SUBJECT,
      sessionId: SESSION,
      types: ["github.pull_request.closed", "github.pull_request.reopened"],
    })
    expect(mixed.ok && mixed.neverSent).toEqual(["github.pull_request.reopened"])
    const other = build()
    const alone = await createSentinelWatch(other.deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.pull_request.reopened"] })
    expect(alone).toMatchObject({ ok: false, error: "types_never_sent" })
    expect(!alone.ok && alone.message).toContain("webhook")
    const wh = await createSentinelWatch(build().deps, {
      subject: SUBJECT,
      sessionId: SESSION,
      provider: "webhook",
      types: ["github.pull_request.reopened"],
    })
    expect(wh.ok && wh.neverSent).toBeUndefined()
  })
})

describe("a github subject on a provider that declares nothing (agentpush)", () => {
  function agentpushDeps() {
    const b = build()
    const agentpush: SentinelProviderHandle = createFakeSentinelProvider({ slug: "agentpush" })
    const resolve = b.deps.resolveProvider
    return {
      store: b.store,
      deps: { ...b.deps, resolveProvider: async (slug: string) => (slug === "agentpush" ? agentpush : resolve(slug)) },
    }
  }
  const watch = (deps: SentinelWatchDeps, types: string[]) =>
    createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, provider: "agentpush", types })

  it("refuses pr.merged and ci.failed: not github names", async () => {
    const { store, deps } = agentpushDeps()
    const r = await watch(deps, ["pr.merged", "ci.failed"])
    expect(r).toMatchObject({ ok: false, error: "unknown_types" })
    expect(!r.ok && r.message).toContain("`pr.merged`")
    expect(!r.ok && r.message).toContain("github.check_suite.completed")
    expect(store.list()).toHaveLength(0)
  })

  it("refuses github.pull_request.merged: an undocumented action of a known event, suggesting closed", async () => {
    const { store, deps } = agentpushDeps()
    const r = await watch(deps, ["github.pull_request.merged"])
    expect(r).toMatchObject({ ok: false, error: "unknown_types" })
    expect(!r.ok && r.message).toContain("`github.pull_request.merged` -> github.pull_request.closed")
    expect(store.list()).toHaveLength(0)
  })

  it("accepts github.release.published and a documented name, claiming no emits or neverSent", async () => {
    for (const t of ["github.release.published", "github.pull_request.reopened", "github.pull_request.*", "github.*", "*"]) {
      const { store, deps } = agentpushDeps()
      const r = await watch(deps, [t])
      expect(r.ok).toBe(true)
      if (!r.ok) continue
      expect(r.emits).toBeUndefined()
      expect(r.neverSent).toBeUndefined()
      expect(store.list()).toHaveLength(1)
    }
  })

  it("refuses a glob that cannot match a github. name, accepts the default set", async () => {
    expect(await watch(agentpushDeps().deps, ["pr.*"])).toMatchObject({ ok: false, error: "unknown_types" })
    expect((await createSentinelWatch(agentpushDeps().deps, { prUrl: PR_URL, sessionId: SESSION, provider: "agentpush" })).ok).toBe(true)
  })
})

describe("refusal wording", () => {
  it("a name that could exist at a hosted source is refused as undeclared, not as 'not an event type'", async () => {
    const { store, deps } = build()
    const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.release.published"] })
    expect(r).toMatchObject({ ok: false, error: "unknown_types" })
    if (r.ok) return
    expect(r.message).toContain("no provider known here declares `github.release.published`")
    expect(r.message).not.toContain("not an event type")
    expect(store.list()).toHaveLength(0)
  })

  it("an impossible name still says it is not an event type", async () => {
    const r = await createSentinelWatch(build().deps, { subject: SUBJECT, sessionId: SESSION, types: ["pr.merged"] })
    expect(!r.ok && r.message).toContain("that is not an event type")
  })
})

describe("sentinel_watch type check on the join path", () => {
  it("refuses an invented type before merging into an existing watch, leaving it unchanged", async () => {
    const { store, deps } = build()
    const first = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const before = JSON.stringify(store.get(first.sentinel.id))
    const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["pr.merged"], urgency: "interrupt" })
    expect(r).toMatchObject({ ok: false, error: "unknown_types" })
    expect(JSON.stringify(store.get(first.sentinel.id))).toBe(before)
    expect(store.list()).toHaveLength(1)
  })

  it("a valid join still merges, and reports against the existing watch's provider", async () => {
    const { store, deps } = build()
    const first = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
    if (!first.ok) throw new Error("setup")
    const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.pull_request.closed", "github.issue_comment.created"] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.reused).toBe(true)
    // Reported on the merged watch (the defaults plus the request).
    expect(r.neverSent).toContain("github.issue_comment.created")
    expect(store.list()).toHaveLength(1)
  })
})

describe("blank type names", () => {
  it("[\"\"] on a github subject for a provider that declares nothing behaves like no types", async () => {
    const b = build()
    const agentpush: SentinelProviderHandle = createFakeSentinelProvider({ slug: "agentpush" })
    const deps: SentinelWatchDeps = {
      ...b.deps,
      resolveProvider: async slug => (slug === "agentpush" ? agentpush : b.deps.resolveProvider(slug)),
    }
    const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, provider: "agentpush", types: [""] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(JSON.stringify(r.sentinel.spec)).not.toContain('""')
    const none = await createSentinelWatch(deps, { subject: "github:example-org/example-repo#8", sessionId: SESSION, provider: "agentpush" })
    expect(none.ok).toBe(true)
  })

  it("blank names are dropped on every provider and mixed with real ones", async () => {
    const { store, deps } = build()
    const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: [" ", "", " github.pull_request.closed "] })
    expect(r.ok).toBe(true)
    expect(JSON.stringify(store.list()[0]!.spec)).not.toContain('""')
    expect(JSON.stringify(store.list()[0]!.spec)).toContain('"github.pull_request.closed"')
  })

  it("on the join path [\"\"] joins exactly like no types", async () => {
    const joined = async (types?: string[]) => {
      const { store, deps } = build()
      const first = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
      if (!first.ok) throw new Error("setup")
      const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, ...(types ? { types } : {}) })
      expect(r.ok).toBe(true)
      expect(store.list()).toHaveLength(1)
      return JSON.stringify(store.get(first.sentinel.id)!.spec)
    }
    expect(await joined([""])).toBe(await joined())
  })
})

describe("join path report", () => {
  it("neverSent describes the merged watch as stored, not only the request", async () => {
    const { store, deps } = build()
    const first = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
    if (!first.ok) throw new Error("setup")
    // The existing watch carries the whole default set; the join adds one sent type.
    const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.pull_request.closed"] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.reused).toBe(true)
    expect(store.get(first.sentinel.id)!.spec.match[0]!.types).toEqual([...GITHUB_DEFAULT_PR_TYPES])
    expect(r.neverSent).toEqual([
      "github.workflow_run.completed",
      "github.pull_request.synchronize",
      "github.issue_comment.created",
    ])
  })
})

describe("sentinel_watch MCP tool", () => {
  type Handler = (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
  function tool(deps: SentinelWatchDeps) {
    let handler: Handler | undefined
    let schema: Record<string, { description?: string }> | undefined
    const server = {
      tool: (name: string, _d: string, s: Record<string, { description?: string }>, h: Handler) => {
        if (name !== "sentinel_watch") return
        handler = h
        schema = s
      },
    } as unknown as McpServer
    registerSentinelTools(server, {
      store: deps.store,
      runtime: { pollOnce: async () => {} },
      resolveProvider: deps.resolveProvider,
      isSessionAlive: () => true,
    })
    const call = async (input: Record<string, unknown>) => {
      const res = await handler!(input)
      return { isError: res.isError, body: JSON.parse(res.content[0]!.text) as Record<string, unknown> }
    }
    return Object.assign(call, { schema: () => schema })
  }

  it("names the session provider event types in the types field description", () => {
    const { deps } = build()
    const description = tool(deps).schema()?.types?.description ?? ""
    expect(description).toContain("session.turn.ended")
    expect(description).toContain("session.awaiting_input")
    expect(description).toContain("session.exited")
    expect(description).toContain("unknown_types")
  })

  it("refuses an invented type with ok:false/unknown_types and stores nothing", async () => {
    const { store, deps } = build()
    const out = await tool(deps)({ subject: SUBJECT, sessionId: SESSION, types: ["pr.merged"] })
    expect(out.isError).toBe(true)
    expect(out.body).toMatchObject({ ok: false, error: "unknown_types" })
    expect(String(out.body.message)).toContain("github.pull_request.closed")
    expect(store.list()).toHaveLength(0)
  })

  it("success carries emits and neverSent", async () => {
    const { deps } = build()
    const out = await tool(deps)({ prUrl: PR_URL, sessionId: SESSION })
    expect(out.body.ok).toBe(true)
    expect(out.body.emits).toEqual([...LOCAL_GH_EMITTED_TYPES])
    expect(out.body.neverSent).toEqual([
      "github.workflow_run.completed",
      "github.pull_request.synchronize",
      "github.issue_comment.created",
    ])
  })
})

// What the daemon really gets from local-gh: `snapshotPoll`, the only poll a
// feed-owned GitHub watch reaches. A scenario with every kind of change (new PR,
// draft -> ready, a push, a failing check, a review, a failed workflow run, a
// merge) must yield exactly the declared types.
function scenarioGh(step: () => number, runsFail = false) {
  const pr = (n: number, over: Record<string, unknown> = {}) => ({
    number: n,
    title: `PR ${n}`,
    url: `https://github.com/acme/widgets/pull/${n}`,
    isDraft: false,
    state: "OPEN",
    createdAt: "2026-10-05T10:00:00Z",
    headRefOid: `sha${n}`,
    headRefName: `b${n}`,
    author: { login: "alice" },
    reviews: { nodes: [] as unknown[] },
    commits: { nodes: [{ commit: { checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [] as unknown[] } } } }] },
    ...over,
  })
  const withChecks = (nodes: unknown[]) => ({
    nodes: [{ commit: { checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes } } } }],
  })
  return async (args: readonly string[]): Promise<string> => {
    if (args[0] === "run" && args[1] === "list") {
      if (runsFail) throw new Error("gh: run list failed")
      const run = (id: number, event: string) => ({
        databaseId: id,
        workflowName: "nightly",
        conclusion: "failure",
        event,
        headBranch: "main",
        headSha: "abc1234",
        url: `https://github.com/acme/widgets/actions/runs/${id}`,
        createdAt: "2026-10-05T12:00:00Z",
        status: "completed",
      })
      // 9 is history at the baseline; 10 fails later (news); 11 to 13 belong to a PR (never reported).
      return JSON.stringify(
        step() >= 2
          ? [
              run(9, "schedule"),
              run(10, "schedule"),
              run(11, "pull_request"),
              run(12, "pull_request_review"),
              run(13, "merge_group"),
              run(14, "pull_request_review_comment"),
            ]
          : [run(9, "schedule")],
      )
    }
    const n = step()
    const nodes =
      n === 0
        ? [pr(1, { isDraft: true })]
        : n === 1
          ? [
              pr(1, {
                isDraft: false,
                headRefOid: "sha1-pushed",
                reviews: { nodes: [{ author: { login: "bob" }, state: "APPROVED", submittedAt: "2026-10-05T12:30:00Z" }] },
                commits: withChecks([
                  { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
                ]),
              }),
              pr(2, { createdAt: "2026-10-05T12:00:00Z" }),
            ]
          : [pr(1, { state: "MERGED", headRefOid: "sha1-pushed" }), pr(2, { createdAt: "2026-10-05T12:00:00Z" })]
    return JSON.stringify({ data: { repository: { pullRequests: { nodes } } } })
  }
}

describe("declared emitted types match what the code emits", () => {
  async function snapshots(gh: ReturnType<typeof scenarioGh>, stepOf: { n: number }, rounds: number) {
    const provider = localGhSentinelProvider({ gh, nowMs: () => Date.parse("2026-10-05T11:00:00Z") })
    let cursor: string | undefined
    const events: Array<{ type: string; subject: string }> = []
    for (stepOf.n = 0; stepOf.n < rounds; stepOf.n++) {
      const r = await provider.snapshotPoll!("github:acme/widgets", cursor)
      cursor = r.cursor
      events.push(...r.events)
    }
    return events
  }

  it("local-gh: snapshotPoll, the daemon's path, yields exactly the repo types: a failed run outside a PR, no synchronize", async () => {
    const at = { n: 0 }
    const events = await snapshots(scenarioGh(() => at.n), at, 4)
    expect([...new Set(events.map(e => e.type))].sort()).toEqual([...LOCAL_GH_REPO_EMITTED_TYPES].sort())
    expect(events.some(e => e.type === "github.pull_request.synchronize")).toBe(false)
    // One failed run: id 10. The baseline run (9) and the PR-owned runs (11 to 14) stay silent.
    const runs = events.filter(e => e.type === "github.workflow_run.completed")
    expect(runs).toHaveLength(1)
    expect(runs[0]!.subject).toBe("github:acme/widgets")
  })

  it("local-gh: a failing `gh run list` loses no PR event", async () => {
    const at = { n: 0 }
    const events = await snapshots(scenarioGh(() => at.n, true), at, 4)
    expect([...new Set(events.map(e => e.type))].sort()).toEqual([...LOCAL_GH_EMITTED_TYPES].sort())
  })

  it("local-gh: emittedTypes lists the workflow run for a repo subject only", () => {
    expect(localGhEmits("github:o/r#1")).toEqual([...LOCAL_GH_EMITTED_TYPES])
    expect(localGhEmits("github:o/r")).toEqual([...LOCAL_GH_REPO_EMITTED_TYPES])
    expect(localGhEmits("session:x")).toBeUndefined()
    expect(canArrive("github.workflow_run.completed", localGhEmits("github:o/r")!)).toBe(true)
    expect(canArrive("github.workflow_run.completed", localGhEmits("github:o/r#1")!)).toBe(false)
  })

  it("local-gh: a push and a comment cannot arrive, for a PR or a repo", () => {
    for (const t of ["github.pull_request.synchronize", "github.issue_comment.created"]) {
      expect(canArrive(t, localGhEmits("github:o/r#1")!)).toBe(false)
      expect(canArrive(t, localGhEmits("github:o/r")!)).toBe(false)
    }
  })

  it("session: the declared list is exactly the types its code builds", () => {
    const sessionSrc = readFileSync(fileURLToPath(new URL("../sentinel-providers/session.ts", import.meta.url)), "utf8")
    const built = new Set([...sessionSrc.matchAll(/\btype:\s*"(session\.[a-z_.]+)"/g)].map(m => m[1]!))
    expect([...SESSION_DEFAULT_TYPES].sort()).toEqual([...built].sort())
  })

  it("webhook: exact list, the five plausible invented names are not in it, real rarer actions are", () => {
    for (const t of [
      "github.pull_request.merged",
      "github.pull_request.approved",
      "github.pull_request_review.approved",
      "github.check_suite.failed",
      "github.workflow_run.failed",
    ]) {
      expect(canArrive(t, GITHUB_EMITTED_TYPES)).toBe(false)
    }
    for (const t of ["github.pull_request.reopened", "github.pull_request.ready_for_review", "github.workflow_run.in_progress"]) {
      expect(canArrive(t, GITHUB_EMITTED_TYPES)).toBe(true)
    }
  })

  it("webhook `emits` stays short: the defaults plus one glob per event family", () => {
    const shown = summariseEmits(GITHUB_EMITTED_TYPES, GITHUB_DEFAULT_PR_TYPES)
    expect(shown.length).toBeLessThanOrEqual(11)
    for (const d of GITHUB_DEFAULT_PR_TYPES) expect(shown).toContain(d)
    expect(shown).toContain("github.pull_request.*")
    expect(summariseEmits(["a.b.c"], [])).toEqual(["a.b.c"])
  })

  it("webhook types cover every type the normaliser can build", () => {
    for (const t of ["github.pull_request.closed", "github.pull_request_review.submitted", "github.check_suite.completed", "github.workflow_run.completed", "github.issue_comment.created"]) {
      expect(canArrive(t, GITHUB_EMITTED_TYPES)).toBe(true)
    }
  })
})

describe("review findings", () => {
  it("a repo watch for github.workflow_run.completed is accepted under local-gh; a PR watch is refused", async () => {
    const repo = await createSentinelWatch(build().deps, {
      subject: "github:example-org/example-repo",
      sessionId: SESSION,
      until: "never",
      types: ["github.workflow_run.completed"],
    })
    expect(repo.ok).toBe(true)
    const pr = await createSentinelWatch(build().deps, { subject: SUBJECT, sessionId: SESSION, types: ["github.workflow_run.completed"] })
    expect(pr).toMatchObject({ ok: false, error: "types_never_sent" })
  })

  it("names without an event and action are impossible: github.pull_request, github., github.foo", async () => {
    for (const t of ["github.pull_request", "github.", "github.foo"]) {
      const { store, deps } = (() => {
        const b = build()
        const agentpush: SentinelProviderHandle = createFakeSentinelProvider({ slug: "agentpush" })
        return { store: b.store, deps: { ...b.deps, resolveProvider: async (slug: string) => (slug === "agentpush" ? agentpush : b.deps.resolveProvider(slug)) } }
      })()
      const r = await createSentinelWatch(deps, { subject: SUBJECT, sessionId: SESSION, provider: "agentpush", types: [t] })
      expect(r).toMatchObject({ ok: false, error: "unknown_types" })
      expect(store.list()).toHaveLength(0)
    }
  })

  it("a refused watch leaves no shadow-routing log line; a created one does", async () => {
    const lines: unknown[] = []
    const { deps } = build()
    const routed = { ...deps, routing: { config: () => ({ routes: [] }), log: (l: unknown) => void lines.push(l) } }
    await createSentinelWatch(routed, { subject: SUBJECT, sessionId: SESSION, types: ["pr.merged"] })
    expect(lines).toHaveLength(0)
    const ok = await createSentinelWatch(routed, { subject: SUBJECT, sessionId: SESSION, types: ["github.pull_request.closed"] })
    expect(ok.ok).toBe(true)
    expect(lines).toHaveLength(1)
  })

  it("glob against glob compares the whole pattern, not only the prefix", () => {
    expect(canArrive("github.*.merged", ["github.*.completed"])).toBe(false)
    expect(canArrive("github.*.completed", ["github.pull_request.*"])).toBe(true)
    expect(canArrive("github.*.closed", ["github.pull_request.*"])).toBe(true)
    expect(canArrive("a*c", ["a*b"])).toBe(false)
    expect(canArrive("a*b", ["a*b"])).toBe(true)
    expect(canArrive("*", ["x.y"])).toBe(true)
    expect(canArrive("github.*", ["github.pull_request.closed"])).toBe(true)
  })
})
