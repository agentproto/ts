/**
 * Shadow signal routing over the daemon HTTP surface: `POST /sentinels`
 * (webhook-target branch) stamps the router's decision without changing the
 * provider, and `GET /sentinels/routes[/explain]` back `agentproto sentinel
 * routes`. Real HTTP layer via startHttpServer.
 */

import "../sentinel-platform.js"

import { describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"
import {
  createFakeSentinelProvider,
  createSentinelStore,
  type SentinelProviderHandle,
  type SentinelRoute,
  type SentinelRouteLogLine,
} from "@agentproto/sentinel"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

function provider(slug: string, subjects: string[], ready: boolean | string = true): SentinelProviderHandle {
  return Object.assign(createFakeSentinelProvider({ slug, subjects }), {
    readiness: async () => (ready === true ? { ready: true } : { ready: false, reason: String(ready) }),
  })
}

/** agentpush unready, so the legacy chain lands on local-gh. */
const handles: Record<string, SentinelProviderHandle> = {
  agentpush: provider("agentpush", ["*"], "no agentpush API key"),
  "local-gh": provider("local-gh", ["github"]),
  session: provider("session", ["session"]),
}

async function withServer(
  routes: SentinelRoute[],
  fn: (base: string, log: SentinelRouteLogLine[]) => Promise<void>,
  store: ReturnType<typeof createSentinelStore> = createSentinelStore({ persist: false }),
): Promise<void> {
  const port = await freePort()
  const log: SentinelRouteLogLine[] = []
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [] },
    sentinels: {
      store,
      resolveProvider: async slug => handles[slug] ?? null,
      isSessionAlive: () => true,
      routing: { config: () => ({ routes }), log: line => void log.push(line) },
      publicUrl: () => undefined,
    },
  })
  try {
    await fn(`http://127.0.0.1:${port}`, log)
  } finally {
    await http.stop()
  }
}

describe("sentinel routes over HTTP (shadow)", () => {
  // Plan test 3, shadow form: the webhook-target branch has no `session:`
  // special case, so today it lands on the chain (local-gh here). The router
  // resolves `session`; it is recorded, not applied.
  it("POST /sentinels webhook target with session:sess_x stamps routed=session, provider stays legacy", async () => {
    await withServer([], async (base, log) => {
      const res = await fetch(`${base}/sentinels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: "session:sess_x", target: { kind: "webhook", url: "https://example.com/hook" } }),
      })
      expect(res.status).toBe(201)
      const view = (await res.json()) as { provider: string; route?: Record<string, unknown> }
      expect(view.provider).toBe("local-gh")
      expect(view.route).toMatchObject({ rule: "builtin:session", routed: "session", legacy: "local-gh", applied: false })
      expect(log).toEqual([expect.objectContaining({ site: "http", subject: "session:sess_x", routed: "session", legacy: "local-gh" })])
    })
  })

  it("POST /sentinels webhook target refuses an invented type and reports emits/neverSent", async () => {
    const gh = handles["local-gh"]!
    Object.assign(gh, { emittedTypes: () => ["github.pull_request.closed", "github.check_suite.completed"] })
    try {
      await withServer([], async base => {
        const post = (body: Record<string, unknown>) =>
          fetch(`${base}/sentinels`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ target: { kind: "webhook", url: "https://example.com/hook" }, provider: "local-gh", ...body }),
          })
        const bad = await post({ subject: "github:o/r#1", types: ["pr.merged"] })
        expect(bad.status).toBe(400)
        expect(await bad.json()).toMatchObject({ error: "unknown_types" })
        const ok = await post({ prUrl: "https://github.com/o/r/pull/1" })
        expect(ok.status).toBe(201)
        const view = (await ok.json()) as { emits?: string[]; neverSent?: string[] }
        expect(view.emits).toEqual(["github.pull_request.closed", "github.check_suite.completed"])
        expect(view.neverSent).toContain("github.issue_comment.created")
      })
    } finally {
      delete (gh as { emittedTypes?: unknown }).emittedTypes
    }
  })

  it("POST /sentinels webhook target refuses a provider whose check() fails", async () => {
    const localGh = handles["local-gh"]!
    const check = localGh.check
    localGh.check = async () => false
    try {
      await withServer([], async base => {
        const res = await fetch(`${base}/sentinels`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            subject: "github:o/r#1",
            target: { kind: "webhook", url: "https://example.com/hook" },
            provider: "local-gh",
          }),
        })
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error: string; message: string }
        expect(body.error).toBe("provider_not_ready")
        expect(body.message).toContain("gh auth login")
      })
    } finally {
      localGh.check = check
    }
  })

  it("GET /sentinels filters, leaves ended records out and says so, and answers 400 to a bad query", async () => {
    const store = createSentinelStore({ persist: false })
    const add = (subject: string, sessionId: string) =>
      store.create({
        provider: "local-gh",
        handle: { provider: "local-gh" },
        spec: {
          match: [{ subject }],
          until: { kind: "never" },
          target: { kind: "session", sessionId, urgency: "next-turn" },
          provider: "local-gh",
        },
      })
    add("github:o/r#1", "sess_a")
    const ended = add("github:o/r#2", "sess_a")
    store.update(ended.id, { status: "expired" })
    add("github:o/r#1", "sess_b")
    await withServer(
      [],
      async base => {
        const get = async (q: string) => ((await fetch(`${base}/sentinels${q}`)).json() as Promise<Record<string, unknown> & { sentinels: unknown[] }>)
        const all = await get("")
        expect(all).toMatchObject({ total: 2, endedOmitted: 1 })
        expect(all.sentinels).toHaveLength(2)
        const mine = await get("?sessionId=sess_a")
        expect(mine).toMatchObject({ total: 1, endedOmitted: 1 })
        expect((await get("?sessionId=sess_a&status=expired")).sentinels).toHaveLength(1)
        expect((await get("?subject=github:o/r*&includeEnded=true")).sentinels).toHaveLength(3)
        expect((await get("?limit=1")).truncated).toBe(true)
        // An empty limit is absent: the default cut stays, nothing is truncated here.
        expect((await get("?limit=")).sentinels).toHaveLength(2)
        const bad = await fetch(`${base}/sentinels?status=gone`)
        expect(bad.status).toBe(400)
        expect(await bad.json()).toMatchObject({ error: "invalid_query" })
        expect((await fetch(`${base}/sentinels?limit=-1`)).status).toBe(400)
      },
      store,
    )
  })

  it("GET /sentinels/routes lists the table and is not read as a sentinel id", async () => {
    await withServer([{ id: "gh-default", match: { subject: "github:*" }, via: ["local-gh"] }], async base => {
      const res = await fetch(`${base}/sentinels/routes`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { mode: string; routes: Array<{ id: string }> }
      expect(body.mode).toBe("shadow")
      expect(body.routes.map(r => r.id)).toEqual(["gh-default", "builtin:session", "builtin:github", "builtin:default"])
    })
  })

  it("GET /sentinels/routes/explain answers which provider for a subject and why", async () => {
    await withServer([], async base => {
      const res = await fetch(`${base}/sentinels/routes/explain?subject=${encodeURIComponent("telegram:x")}`)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({
        rule: "builtin:default",
        slug: null,
        error: "route_unavailable",
        walked: [{ provider: "agentpush", rejected: "unready: no agentpush API key" }],
      })
      expect((await fetch(`${base}/sentinels/routes/explain`)).status).toBe(400)
      expect((await fetch(`${base}/sentinels/routes/explain?subject=x&site=nope`)).status).toBe(400)
    })
  })
})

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
  return {
    start() {},
    stop() {},
    async fireNow() {},
  }
}
