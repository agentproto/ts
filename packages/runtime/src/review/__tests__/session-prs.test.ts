/**
 * `GET /sessions/:id/prs` against a faked GitHub client (a scripted `gh`
 * runner) and the real HTTP server. No network or real `gh` is touched.
 */

import { afterEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"

import {
  createSessionPrsReader,
  formatGhFailure,
  SESSION_PRS_CACHE_TTL_MS,
  SESSION_PRS_CAP,
  SESSION_PRS_CHECKS_CAP,
  SESSION_PRS_CONCURRENCY,
  SESSION_PRS_FILES_CAP,
  type SessionPrsGhRunner,
  type SessionPrsPage,
} from "../session-prs.js"
import { startHttpServer } from "../../http/http-server.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { createRuntimeEvents } from "../../events.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../../apps/link-token.js"
import type { ConversationStore } from "../../conversations/conversations.js"
import type { HeartbeatRunner } from "../../automation/heartbeat.js"

const TOKEN = "session-prs-daemon-token"
const APP_ID = "@agentik/session-chat"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return { start() {}, stop() {}, async fireNow() {} }
}

function pull(number: number, over: Record<string, unknown> = {}) {
  return {
    number,
    url: `https://github.com/acme/demo/pull/${number}`,
    title: `PR ${number}`,
    isDraft: false,
    state: "OPEN",
    merged: false,
    baseRefName: "main",
    headRefName: `wt/pr-${number}`,
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
                  { __typename: "StatusContext", context: "legacy", state: "FAILURE" },
                  { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null },
                ],
              },
            },
          },
        },
      ],
    },
    files: {
      totalCount: 2,
      nodes: [
        { path: "src/a.ts", additions: 10, deletions: 2 },
        { path: "src/b.ts", additions: 1, deletions: 0 },
      ],
    },
    ...over,
  }
}

/** A fake `gh` answering `api graphql` from a map of PR number -> node, and
 *  recording every call. A node value that is an Error is thrown. */
function fakeGh(
  nodes: Record<number, unknown>,
  calls: string[][] = [],
): SessionPrsGhRunner {
  return async args => {
    calls.push([...args])
    const numberArg = args.find(a => a.startsWith("number="))
    const number = Number(numberArg?.slice("number=".length))
    const node = nodes[number]
    if (node instanceof Error) throw node
    return JSON.stringify({
      data: { repository: { pullRequest: node ?? null } },
      ...(node === undefined ? { errors: [{ message: "Could not resolve to a PullRequest" }] } : {}),
    })
  }
}

describe("session PRs reader", () => {
  it("maps state, branches, checks and changed files, capping the file list", async () => {
    const files = Array.from({ length: SESSION_PRS_FILES_CAP + 20 }, (_, i) => ({
      path: `f${i}.ts`,
      additions: i,
      deletions: 1,
    }))
    const calls: string[][] = []
    const gh = fakeGh(
      {
        1: pull(1, { files: { totalCount: files.length, nodes: files } }),
        2: pull(2, {
          isDraft: true,
          state: "MERGED",
          merged: true,
          mergeStateStatus: "UNSTABLE",
          reviewDecision: "CHANGES_REQUESTED",
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
        }),
        3: pull(3, { state: "CLOSED", mergeStateStatus: "DIRTY", reviewDecision: null }),
      },
      calls,
    )
    const reader = createSessionPrsReader({
      gh,
      getOpenedPrs: () => [
        { url: "https://github.com/acme/demo/pull/1", number: 1 },
        { url: "https://github.com/acme/demo/pull/2", number: 2 },
        { url: "https://github.com/acme/demo/pull/3", number: 3 },
      ],
    })

    const page = await reader.list("sess_a")
    expect(page.sessionId).toBe("sess_a")
    expect(page.partial).toBe(false)
    expect(page.reason).toBeUndefined()
    expect(page.prs.map(p => p.number)).toEqual([1, 2, 3])
    expect(calls).toHaveLength(3)
    expect(calls[0]).toContain("owner=acme")
    expect(calls[0]).toContain("name=demo")
    expect(calls[0]).toContain("number=1")

    const first = page.prs[0]!
    expect(first).toMatchObject({
      number: 1,
      url: "https://github.com/acme/demo/pull/1",
      title: "PR 1",
      draft: false,
      state: "open",
      baseRef: "main",
      headRef: "wt/pr-1",
      mergeableState: "clean",
      reviewDecision: "approved",
    })
    expect(first.checks.total).toBe(3)
    expect(first.checks.truncated).toBe(false)
    expect(first.checks.items).toEqual([
      { name: "ci", status: "completed", conclusion: "success" },
      { name: "legacy", status: "completed", conclusion: "failure" },
      { name: "lint", status: "in_progress", conclusion: null },
    ])
    expect(first.files.total).toBe(SESSION_PRS_FILES_CAP + 20)
    expect(first.files.truncated).toBe(true)
    expect(first.files.items).toHaveLength(SESSION_PRS_FILES_CAP)
    expect(first.files.items[0]).toEqual({ path: "f0.ts", additions: 0, deletions: 1 })

    const second = page.prs[1]!
    expect(second).toMatchObject({
      draft: true,
      state: "merged",
      mergeableState: "unstable",
      reviewDecision: "changes_requested",
      checks: { total: 0, truncated: false, items: [] },
    })
    expect(page.prs[2]).toMatchObject({ state: "closed", mergeableState: "dirty", reviewDecision: null })
  })

  it("caches per session for 30 s and dedupes canonical PR urls", async () => {
    let now = 1_000
    const calls: string[][] = []
    const gh = fakeGh({ 1: pull(1) }, calls)
    const reader = createSessionPrsReader({
      gh,
      now: () => now,
      getOpenedPrs: () => [
        { url: "https://github.com/acme/demo/pull/1", number: 1 },
        { url: "https://github.com/acme/demo/pull/1/checks#x" },
      ],
    })

    const first = await reader.list("sess_a")
    expect(first.prs).toHaveLength(1)
    expect(calls).toHaveLength(1)
    await reader.list("sess_a")
    expect(calls).toHaveLength(1)

    now += SESSION_PRS_CACHE_TTL_MS
    await reader.list("sess_a")
    expect(calls).toHaveLength(2)
  })

  it("shares one in-flight fetch between concurrent callers", async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let calls = 0
    const reader = createSessionPrsReader({
      gh: async () => {
        calls++
        await gate
        return JSON.stringify({ data: { repository: { pullRequest: pull(1) } } })
      },
      getOpenedPrs: () => [{ url: "https://github.com/acme/demo/pull/1", number: 1 }],
    })
    const a = reader.list("sess_a")
    const b = reader.list("sess_a")
    release?.()
    const [pageA, pageB] = await Promise.all([a, b])
    expect(calls).toBe(1)
    expect(pageA).toBe(pageB)
  })

  it("returns known PRs with partial true and a reason when GitHub is unreachable", async () => {
    const gh = fakeGh({
      1: pull(1),
      2: new Error("gh api graphql failed: HTTP 503"),
    })
    const reader = createSessionPrsReader({
      gh,
      getOpenedPrs: () => [
        { url: "https://github.com/acme/demo/pull/1", number: 1 },
        { url: "https://github.com/acme/demo/pull/2", number: 2 },
      ],
    })

    const page = await reader.list("sess_a")
    expect(page.partial).toBe(true)
    expect(page.reason).toContain("HTTP 503")
    expect(page.prs).toHaveLength(2)
    expect(page.prs[0]?.state).toBe("open")
    expect(page.prs[1]).toMatchObject({
      number: 2,
      url: "https://github.com/acme/demo/pull/2",
      title: null,
      draft: null,
      state: "unknown",
      baseRef: null,
      headRef: null,
      mergeableState: null,
      reviewDecision: null,
      checks: { total: 0, truncated: false, items: [] },
      files: { total: 0, truncated: false, items: [] },
    })
    expect(page.prs[1]?.error).toContain("HTTP 503")
  })

  it("does not call GitHub when the session opened no PRs", async () => {
    let calls = 0
    const reader = createSessionPrsReader({
      gh: async () => {
        calls++
        return "{}"
      },
      getOpenedPrs: () => [],
    })
    const page = await reader.list("sess_a")
    expect(page).toMatchObject({
      sessionId: "sess_a",
      prs: [],
      truncated: false,
      totalOpened: 0,
      partial: false,
    })
    expect(page.reason).toBeUndefined()
    expect(calls).toBe(0)
  })

  it("keeps the real gh failure detail in partial reasons instead of the GraphQL query", async () => {
    const args = [
      "api",
      "graphql",
      "-F",
      "owner=acme",
      "-F",
      "name=demo",
      "-F",
      "number=7",
      "-f",
      `query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){${"x".repeat(400)}}}`,
    ]
    const err = formatGhFailure(
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 503: Service Unavailable (https://api.github.com/graphql)",
        errorMessage: `Command failed: gh ${args.join(" ")}`,
      },
      args,
    )
    expect(err.message).toContain("acme/demo#7")
    expect(err.message).toContain("HTTP 503")
    expect(err.message).not.toContain("query($owner")
    expect(err.message).not.toContain("xxxx")

    const reader = createSessionPrsReader({
      gh: async () => {
        throw err
      },
      getOpenedPrs: () => [{ url: "https://github.com/acme/demo/pull/7", number: 7 }],
    })
    const page = await reader.list("sess_a")
    expect(page.partial).toBe(true)
    expect(page.reason).toContain("HTTP 503")
    expect(page.reason).not.toContain("query($owner")
    expect(page.reason!.length).toBeLessThanOrEqual(300)
  })

  it("ignores PR urls whose owner or repo is not a legal GitHub name", async () => {
    const calls: string[][] = []
    const gh = fakeGh({ 1: pull(1), 2: pull(2) }, calls)
    const reader = createSessionPrsReader({
      gh,
      getOpenedPrs: () => [
        { url: "https://github.com/@package.json/x/pull/1", number: 1 },
        { url: "https://github.com/ac me/demo/pull/1", number: 1 },
        { url: "https://github.com/acme/demo/pull/2", number: 2 },
      ],
    })
    const page = await reader.list("sess_a")
    expect(page.prs.map(p => p.number)).toEqual([2])
    expect(page.totalOpened).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain("owner=acme")
  })

  it("caps checks with totalCount and flags truncation", async () => {
    const gh = fakeGh({
      1: pull(1, {
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    totalCount: SESSION_PRS_CHECKS_CAP + 50,
                    nodes: [
                      { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
                      { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null },
                    ],
                  },
                },
              },
            },
          ],
        },
      }),
    })
    const reader = createSessionPrsReader({
      gh,
      getOpenedPrs: () => [{ url: "https://github.com/acme/demo/pull/1", number: 1 }],
    })
    const page = await reader.list("sess_a")
    expect(page.prs[0]?.checks).toMatchObject({
      total: SESSION_PRS_CHECKS_CAP + 50,
      truncated: true,
    })
    expect(page.prs[0]?.checks.items).toHaveLength(2)
  })

  it("bounds gh concurrency and caps the number of PRs enriched per page", async () => {
    const total = SESSION_PRS_CAP + 10
    let active = 0
    let maxActive = 0
    let calls = 0
    const gh: SessionPrsGhRunner = async args => {
      calls++
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      const number = Number(args.find(a => a.startsWith("number="))?.slice("number=".length))
      return JSON.stringify({ data: { repository: { pullRequest: pull(number) } } })
    }
    const reader = createSessionPrsReader({
      gh,
      getOpenedPrs: () =>
        Array.from({ length: total }, (_, i) => ({
          url: `https://github.com/acme/demo/pull/${i + 1}`,
          number: i + 1,
        })),
    })
    const page = await reader.list("sess_a")
    expect(page.truncated).toBe(true)
    expect(page.totalOpened).toBe(total)
    expect(page.prs).toHaveLength(SESSION_PRS_CAP)
    expect(page.prs.map(p => p.number)).toEqual(
      Array.from({ length: SESSION_PRS_CAP }, (_, i) => i + 1),
    )
    expect(calls).toBe(SESSION_PRS_CAP)
    expect(maxActive).toBeLessThanOrEqual(SESSION_PRS_CONCURRENCY)
    expect(maxActive).toBeGreaterThan(1)
  })

  it("revalidates the cache when the session records a new PR", async () => {
    let opened: Array<{ url: string; number: number }> = []
    const calls: string[][] = []
    const gh = fakeGh({ 1: pull(1), 2: pull(2) }, calls)
    const reader = createSessionPrsReader({ gh, getOpenedPrs: () => opened })

    const empty = await reader.list("sess_a")
    expect(empty.prs).toHaveLength(0)
    expect(calls).toHaveLength(0)

    opened = [{ url: "https://github.com/acme/demo/pull/1", number: 1 }]
    const first = await reader.list("sess_a")
    expect(first.prs.map(p => p.number)).toEqual([1])
    expect(calls).toHaveLength(1)

    opened = [
      { url: "https://github.com/acme/demo/pull/1", number: 1 },
      { url: "https://github.com/acme/demo/pull/2", number: 2 },
    ]
    const second = await reader.list("sess_a")
    expect(second.prs.map(p => p.number)).toEqual([1, 2])
    expect(calls).toHaveLength(3)

    await reader.list("sess_a")
    expect(calls).toHaveLength(3)
  })
})

describe("session PRs HTTP route", () => {
  let dir: string | undefined

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
    resetAppLinkSigningKeyCacheForTests()
  })

  async function withServer(
    run: (ctx: {
      base: string
      sessionId: string
      linkToken: (claims: Record<string, string>) => string
    }) => Promise<void>,
  ): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-session-prs-"))
    const keyPath = join(dir, "app_link_hmac")
    const port = await freePort()
    const sessions = createSessionsRegistry({ persist: false })
    const desc = sessions.registerBrowser({
      adapterId: "bureau",
      port: 1234,
      baseUrl: "http://127.0.0.1:1234",
      wasAlreadyRunning: true,
      stop: async () => {},
    })
    sessions.recordOpenedPr(desc.id, {
      adapter: "claude-code",
      number: 1,
      url: "https://github.com/acme/demo/pull/1",
    })
    const http = await startHttpServer({
      port,
      token: TOKEN,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      sessions,
      appLinkKeyPath: keyPath,
      sessionPrs: createSessionPrsReader({
        gh: fakeGh({ 1: pull(1) }),
        getOpenedPrs: id => sessions.get(id)?.openedPrs,
      }),
    })
    try {
      await run({
        base: `http://127.0.0.1:${port}`,
        sessionId: desc.id,
        linkToken: claims =>
          mintAppLinkSessionToken({
            appId: APP_ID,
            claims: { telegramUserId: "42", ...claims },
            ttlMs: 60_000,
            keyPath,
          }).token,
      })
    } finally {
      await http.stop()
    }
  }

  const bearer = { authorization: `Bearer ${TOKEN}` }

  it("serves the PR list behind the session gate and 404s an unknown session", async () => {
    await withServer(async ({ base, sessionId, linkToken }) => {
      const res = await fetch(`${base}/sessions/${sessionId}/prs`, { headers: bearer })
      expect(res.status).toBe(200)
      expect(res.headers.get("cache-control")).toBe("no-store")
      const body = (await res.json()) as SessionPrsPage
      expect(body.sessionId).toBe(sessionId)
      expect(body.partial).toBe(false)
      expect(body.truncated).toBe(false)
      expect(body.totalOpened).toBe(1)
      expect(body.prs).toHaveLength(1)
      expect(body.prs[0]).toMatchObject({
        number: 1,
        state: "open",
        mergeableState: "clean",
        checks: { total: 3, truncated: false },
      })

      const unknown = await fetch(`${base}/sessions/sess_unknown/prs`, { headers: bearer })
      expect(unknown.status).toBe(404)
      expect(((await unknown.json()) as { error: string }).error).toBe("session_not_found")

      const own = { authorization: `Bearer ${linkToken({ sessionId })}` }
      const ownRes = await fetch(`${base}/sessions/${sessionId}/prs`, { headers: own })
      expect(ownRes.status).toBe(200)
      await ownRes.arrayBuffer()

      const other = { authorization: `Bearer ${linkToken({ sessionId: "sess_other" })}` }
      const otherRes = await fetch(`${base}/sessions/${sessionId}/prs`, { headers: other })
      expect(otherRes.status).toBe(401)
      await otherRes.text()

      const browserClaim = {
        authorization: `Bearer ${linkToken({ browserSessionId: sessionId })}`,
      }
      const browserRes = await fetch(`${base}/sessions/${sessionId}/prs`, { headers: browserClaim })
      expect(browserRes.status).toBe(401)
      await browserRes.text()

      const noCredential = await fetch(`${base}/sessions/${sessionId}/prs`)
      expect(noCredential.status).toBe(401)
      await noCredential.text()
    })
  })
})
