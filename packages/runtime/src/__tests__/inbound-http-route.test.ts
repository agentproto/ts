/**
 * Push-ingress counterpart to inbound-watcher.ts's poll loop —
 * POST /inbound lets a caller (e.g. an agentpush webhook) inject a
 * human reply as a user turn without waiting on the 5s poll. Exercises
 * the real REST layer via `startHttpServer`, same pattern as
 * workspaces-http-routes.test.ts.
 */

import { describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { InboundMessage, InboundRouteMode } from "../messaging/inbound-router.js"
import { createInboundEndpointStore } from "../messaging/inbound-endpoints.js"
import { createInboundJournal } from "../messaging/inbound-journal.js"
import { PromptRefusedError } from "../sessions/errors.js"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

type ServerOpts = {
  token?: string
  endpointStore?: ReturnType<typeof createInboundEndpointStore>
  inboundJournal?: ReturnType<typeof createInboundJournal>
  routeInboundMessage?: (
    msg: InboundMessage,
    mode: InboundRouteMode,
  ) => Promise<{
    action: "routed" | "spawned" | "restarted-routed" | "skipped"
    sessionId?: string
  }>
}

async function withServer(
  fn: (base: string) => Promise<void>,
  opts?: ServerOpts,
): Promise<void> {
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    ...(opts?.token ? { token: opts.token } : {}),
    ...(opts?.routeInboundMessage
      ? { routeInboundMessage: opts.routeInboundMessage }
      : {}),
    ...(opts?.endpointStore
      ? { endpointStore: opts.endpointStore }
      : {}),
    ...(opts?.inboundJournal ? { inboundJournal: opts.inboundJournal } : {}),
    mcpServerFactory: async () =>
      (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [] },
  })
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await http.stop()
  }
}

describe("POST /inbound — push ingress", () => {
  it("requires a bearer token", async () => {
    const TOKEN = "test-secret-token"
    const routeInboundMessage = vi.fn()
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            alias: "tg",
            source: "phone1",
            contact_ref: "user1",
            text: "hi",
          }),
        })
        expect(res.status).toBe(401)
        expect(routeInboundMessage).not.toHaveBeenCalled()
      },
      { token: TOKEN, routeInboundMessage },
    )
  })

  it("routes a bound contact and returns 200 with the action", async () => {
    const TOKEN = "test-secret-token"
    const routeInboundMessage = vi.fn(async () => ({
      action: "routed" as const,
      sessionId: "s1",
    }))
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({
            alias: "tg",
            source: "phone1",
            contact_ref: "user1",
            text: "hi",
          }),
        })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { action: string; sessionId?: string }
        expect(body).toEqual({ action: "routed", sessionId: "s1" })
        expect(routeInboundMessage).toHaveBeenCalledWith(
          {
            alias: "tg",
            source: "phone1",
            contactRef: "user1",
            text: "hi",
          },
          "route-or-spawn",
        )
      },
      { token: TOKEN, routeInboundMessage },
    )
  })

  it("400s when a required field is missing", async () => {
    const TOKEN = "test-secret-token"
    const routeInboundMessage = vi.fn()
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({
            alias: "tg",
            source: "phone1",
            text: "hi",
          }),
        })
        expect(res.status).toBe(400)
        expect((await res.json()) as { error: string }).toMatchObject({
          error: "missing_contact_ref",
        })
        expect(routeInboundMessage).not.toHaveBeenCalled()
      },
      { token: TOKEN, routeInboundMessage },
    )
  })

  it("accepts display_name/surface and passes them through to the router", async () => {
    const TOKEN = "test-secret-token"
    const routeInboundMessage = vi.fn(async () => ({
      action: "routed" as const,
      sessionId: "s1",
    }))
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({
            alias: "tg",
            source: "phone1",
            contact_ref: "user1",
            text: "hi",
            display_name: "Alice",
            surface: "telegram",
          }),
        })
        expect(res.status).toBe(200)
        expect(routeInboundMessage).toHaveBeenCalledWith(
          {
            alias: "tg",
            source: "phone1",
            contactRef: "user1",
            text: "hi",
            displayName: "Alice",
            surface: "telegram",
          },
          "route-or-spawn",
        )
      },
      { token: TOKEN, routeInboundMessage },
    )
  })

  it("400s on a non-string display_name", async () => {
    const TOKEN = "test-secret-token"
    const routeInboundMessage = vi.fn()
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({
            alias: "tg",
            source: "phone1",
            contact_ref: "user1",
            text: "hi",
            display_name: 42,
          }),
        })
        expect(res.status).toBe(400)
        expect((await res.json()) as { error: string }).toMatchObject({
          error: "invalid_display_name",
        })
        expect(routeInboundMessage).not.toHaveBeenCalled()
      },
      { token: TOKEN, routeInboundMessage },
    )
  })

  it("answers 403 with the refusal when a bound prompt is refused (reserved session)", async () => {
    const TOKEN = "test-secret-token"
    const routeInboundMessage = vi.fn(async () => {
      throw new PromptRefusedError("structured_answer_not_allowed", "session reserves compaction to the operator")
    })
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ alias: "tg", source: "phone1", contact_ref: "user1", text: "keep-going" }),
        })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({
          error: "structured_answer_not_allowed",
          message: "session reserves compaction to the operator",
        })
      },
      { token: TOKEN, routeInboundMessage },
    )
  })

  it("501s when routeInboundMessage isn't wired", async () => {
    const TOKEN = "test-secret-token"
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({
            alias: "tg",
            source: "phone1",
            contact_ref: "user1",
            text: "hi",
          }),
        })
        expect(res.status).toBe(501)
        expect((await res.json()) as { error: string }).toMatchObject({
          error: "inbound_routing_not_configured",
        })
      },
      { token: TOKEN },
    )
  })
})

describe("POST /inbound/:slug — provider-agnostic push ingress", () => {
  it("404s when endpoint store is not wired", async () => {
    const routeInboundMessage = vi.fn()
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound/my-hook`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hi" }),
        })
        expect(res.status).toBe(404)
        expect(routeInboundMessage).not.toHaveBeenCalled()
      },
      { routeInboundMessage },
    )
  })

  it("404s for unknown or disabled slug", async () => {
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({
      insecure: true,
      slug: "enabled",
      provider: "generic",
      alias: "g",
      mode: "route-or-spawn",
    })
    store.upsert({
      insecure: true,
      slug: "disabled",
      provider: "generic",
      alias: "g",
      mode: "route-or-spawn",
      enabled: false,
    })
    await withServer(
      async base => {
        const unknown = await fetch(`${base}/inbound/missing`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hi" }),
        })
        expect(unknown.status).toBe(404)

        const disabled = await fetch(`${base}/inbound/disabled`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hi" }),
        })
        expect(disabled.status).toBe(404)
      },
      { endpointStore: store },
    )
  })

  it("routes a generic message and deduplicates by id", async () => {
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({
      insecure: true,
      slug: "hook",
      provider: "generic",
      alias: "g",
      mode: "route-or-spawn",
    })
    const routeInboundMessage = vi.fn(async () => ({
      action: "spawned" as const,
      sessionId: "s1",
    }))
    await withServer(
      async base => {
        const first = await fetch(`${base}/inbound/hook`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "src1",
            contact_ref: "u1",
            text: "hello",
            provider_message_id: "m1",
          }),
        })
        expect(first.status).toBe(200)
        expect(await first.json()).toEqual({ action: "spawned", sessionId: "s1" })
        expect(routeInboundMessage).toHaveBeenCalledWith(
          {
            alias: "g",
            source: "src1",
            contactRef: "u1",
            text: "hello",
          },
          "route-or-spawn",
        )

        const dup = await fetch(`${base}/inbound/hook`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "src1",
            contact_ref: "u1",
            text: "hello",
            provider_message_id: "m1",
          }),
        })
        expect(dup.status).toBe(200)
        expect(await dup.json()).toEqual({ action: "duplicate" })
        expect(routeInboundMessage).toHaveBeenCalledTimes(1)
      },
      { endpointStore: store, routeInboundMessage },
    )
  })

  it("returns an agentpush challenge without routing", async () => {
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({
      insecure: true,
      slug: "ap-hook",
      provider: "agentpush",
      alias: "ap",
      mode: "route-or-spawn",
    })
    const routeInboundMessage = vi.fn()
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound/ap-hook`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ challenge: "verify-me" }),
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ challenge: "verify-me" })
        expect(routeInboundMessage).not.toHaveBeenCalled()
      },
      { endpointStore: store, routeInboundMessage },
    )
  })

  it("routes a generic message when secret is not set", async () => {
    const TOKEN = "test-secret-token"
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({
      insecure: true,
      slug: "hook",
      provider: "generic",
      alias: "g",
      mode: "route-or-spawn",
    })
    const routeInboundMessage = vi.fn(async () => ({
      action: "routed" as const,
      sessionId: "s1",
    }))
    await withServer(
      async base => {
        const res = await fetch(`${base}/inbound/hook`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({
            source: "src1",
            contact_ref: "u1",
            text: "hello",
          }),
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ action: "routed", sessionId: "s1" })
      },
      { token: TOKEN, endpointStore: store, routeInboundMessage },
    )
  })
  it("journals an unsigned request on the public entry as 401 with cause and origin", async () => {
    const journal = createInboundJournal({ persist: false })
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({ slug: "open", provider: "generic", alias: "g", insecure: true })
    store.upsert({ slug: "signed", provider: "generic", alias: "g", secret: "s3cret" })
    const routeInboundMessage = vi.fn(async () => ({ action: "routed" as const, sessionId: "s1" }))
    await withServer(
      async base => {
        const headers = { "content-type": "application/json", "x-forwarded-for": "203.0.113.9", "x-github-delivery": "pub-1" }
        const body = JSON.stringify({ source: "a", contact_ref: "u", text: "hi" })
        expect((await fetch(`${base}/inbound/open`, { method: "POST", headers, body })).status).toBe(401)
        expect((await fetch(`${base}/inbound/signed`, { method: "POST", headers: { ...headers, "x-github-delivery": "pub-2" }, body })).status).toBe(401)
      },
      { endpointStore: store, routeInboundMessage, inboundJournal: journal },
    )
    const lines = journal.list()
    expect(lines.map(l => [l.id, l.route, l.status, l.cause, l.origin])).toEqual([
      ["pub-1", "/inbound/open", 401, "signature_required", "caller"],
      ["pub-2", "/inbound/signed", 401, "bad_signature", "caller"],
    ])
    expect(routeInboundMessage).not.toHaveBeenCalled()
  })
  it("401s an unsigned endpoint on the public entry, signed one still routes", async () => {
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({ slug: "open", provider: "generic", alias: "g", insecure: true })
    store.upsert({ slug: "signed", provider: "generic", alias: "g", secret: "s3cret" })
    // Legacy shape (no secret, no insecure), as loaded from an old file.
    store.upsert({ slug: "legacy", provider: "generic", alias: "g", insecure: true })
    store.upsert({ ...store.get("legacy")!, insecure: undefined })
    const routeInboundMessage = vi.fn(async () => ({ action: "routed" as const, sessionId: "s1" }))
    await withServer(
      async base => {
        const body = JSON.stringify({ source: "a", contact_ref: "u", text: "hi" })
        const publicHeaders = { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" }
        const open = await fetch(`${base}/inbound/open`, { method: "POST", headers: publicHeaders, body })
        expect(open.status).toBe(401)
        expect((await open.json()) as { error: string }).toEqual({ error: "signature_required" })
        const legacy = await fetch(`${base}/inbound/legacy`, { method: "POST", headers: publicHeaders, body })
        expect(legacy.status).toBe(401)
        const unsigned = await fetch(`${base}/inbound/signed`, { method: "POST", headers: publicHeaders, body })
        expect(unsigned.status).toBe(401)
        expect(routeInboundMessage).not.toHaveBeenCalled()
        // Loopback (no proxy header) still serves the explicit insecure endpoint.
        const local = await fetch(`${base}/inbound/open`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        })
        expect(local.status).toBe(200)
      },
      { endpointStore: store, routeInboundMessage },
    )
  })

})

describe("inbound journal + persisted dedup", () => {
  const withTmp = async (fn: (dir: string) => Promise<void>): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "inbound-journal-"))
    try {
      await fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const post = (base: string, slug: string, headers: Record<string, string> = {}, body: unknown = { source: "s", contact_ref: "u", text: "hi", message_id: "m1" }) =>
    fetch(`${base}/inbound/${slug}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })

  it("writes one line per 200/401/404/500 with cause and origin", async () => {
    await withTmp(async dir => {
      const journal = createInboundJournal({ filePath: join(dir, "j.jsonl") })
      const store = createInboundEndpointStore({ persist: false })
      store.upsert({ slug: "ok", provider: "generic", alias: "g", mode: "route-or-spawn", insecure: true })
      store.upsert({ slug: "signed", provider: "generic", alias: "g", secret: "s3cret", mode: "route-or-spawn" })
      let boom = false
      const routeInboundMessage = vi.fn(async () => {
        if (boom) throw new Error("router exploded")
        return { action: "routed" as const, sessionId: "s1" }
      })
      await withServer(
        async base => {
          const auth = { authorization: "Bearer t", "x-github-delivery": "d-200" }
          expect((await post(base, "ok", auth)).status).toBe(200)
          expect((await post(base, "signed", { "x-github-delivery": "d-401" })).status).toBe(401)
          expect((await post(base, "nope", { "x-github-delivery": "d-404" })).status).toBe(404)
          boom = true
          expect((await post(base, "ok", { authorization: "Bearer t", "x-github-delivery": "d-500" }, { source: "s", contact_ref: "u", text: "hi", message_id: "m2" })).status).toBe(500)
        },
        { token: "t", endpointStore: store, routeInboundMessage, inboundJournal: journal },
      )
      const lines = journal.list()
      expect(lines.map(l => [l.id, l.status, l.origin])).toEqual([
        ["m1", 200, "none"],
        ["d-401", 401, "caller"],
        ["d-404", 404, "caller"],
        ["m2", 500, "daemon"],
      ])
      expect(lines[1]!.cause).toBe("bad_signature")
      expect(lines[2]!.cause).toBe("unknown_inbound_endpoint")
      expect(lines[3]!.cause).toContain("router exploded")
      expect(lines.every(l => l.latencyMs >= 0 && l.route.startsWith("/inbound/"))).toBe(true)
      expect(statSync(join(dir, "j.jsonl")).mode & 0o777).toBe(0o600)
    })
  })

  it("ignores a redelivered id after a simulated restart", async () => {
    await withTmp(async dir => {
      const filePath = join(dir, "endpoints.json")
      const routeInboundMessage = vi.fn(async () => ({ action: "routed" as const, sessionId: "s1" }))
      const run = async (): Promise<unknown> => {
        const store = createInboundEndpointStore({ filePath })
        store.upsert({ slug: "ok", provider: "generic", alias: "g", mode: "route-or-spawn", insecure: true })
        let out: unknown
        await withServer(
          async base => {
            out = await (await post(base, "ok", { authorization: "Bearer t" })).json()
          },
          { token: "t", endpointStore: store, routeInboundMessage },
        )
        return out
      }
      expect(await run()).toEqual({ action: "routed", sessionId: "s1" })
      expect(await run()).toEqual({ action: "duplicate" })
      expect(routeInboundMessage).toHaveBeenCalledTimes(1)
    })
  })

  it("publishes its window and classifies an older id as unknown, not absent", async () => {
    await withTmp(async dir => {
      let now = 1_000_000
      const filePath = join(dir, "j.jsonl")
      const journal = createInboundJournal({ filePath, nowMs: () => now })
      journal.record({ ts: now, route: "/inbound/x", id: "known", status: 200, cause: "ok", origin: "none", latencyMs: 1 })
      // Reopen: window survives a restart and still starts at first creation.
      const reopened = createInboundJournal({ filePath, nowMs: () => now + 5 })
      expect(reopened.window().coversSince).toBe(1_000_000)
      expect(reopened.classify("known", 1_000_000).class).toBe("seen")
      expect(reopened.classify("missing", 1_000_500).class).toBe("absent")
      expect(reopened.classify("missing", 999_999).class).toBe("unknown")
      await withServer(
        async base => {
          const body = (await (await fetch(`${base}/inbound-journal?id=old&at=1`, { headers: { authorization: "Bearer t" } })).json()) as {
            window: { coversSince: number }
            delivery: { class: string }
          }
          expect(body.window.coversSince).toBe(1_000_000)
          expect(body.delivery.class).toBe("unknown")
          expect((await fetch(`${base}/inbound-journal`)).status).toBe(401)
        },
        { token: "t", inboundJournal: reopened },
      )
    })
  })

  it("keeps the journal file under maxBytes using the real serialized size", async () => {
    await withTmp(async dir => {
      const filePath = join(dir, "j.jsonl")
      const now = Date.now()
      const journal = createInboundJournal({ filePath, maxBytes: 4_000, nowMs: () => now })
      for (let i = 0; i < 300; i++) {
        journal.record({ ts: now, route: "/inbound/x", id: `delivery-${i}`, status: 200, cause: "ok", origin: "none", latencyMs: 1 })
      }
      expect(statSync(filePath).size).toBeLessThanOrEqual(4_000)
      // one more append after compaction: still within the cap (meta line counted)
      journal.record({ ts: now, route: "/inbound/x", id: "after", status: 200, cause: "ok", origin: "none", latencyMs: 1 })
      expect(statSync(filePath).size).toBeLessThanOrEqual(4_000)
      expect(journal.window().coversSince).toBeGreaterThan(now)
      expect(journal.classify("delivery-299", now).class).toBe("seen")
      expect(journal.classify("delivery-0", now).class).toBe("unknown")
    })
  })

  it("bounds an in-memory journal too", () => {
    const now = Date.now()
    const journal = createInboundJournal({ persist: false, maxBytes: 4_000, nowMs: () => now })
    for (let i = 0; i < 1_000; i++) {
      journal.record({ ts: now, route: "/inbound/x", id: `d-${i}`, status: 200, cause: "ok", origin: "none", latencyMs: 1 })
    }
    expect(journal.list().length).toBeLessThan(60)
  })

  it("compacts the persisted seen-id file and drops removed slugs' ids", async () => {
    await withTmp(async dir => {
      const filePath = join(dir, "endpoints.json")
      const seenPath = `${filePath}.seen.jsonl`
      const store = createInboundEndpointStore({ filePath })
      for (let i = 0; i < 5_100; i++) store.markSeen("a", `id-${i}`)
      const lines = readFileSync(seenPath, "utf8").split("\n").filter(Boolean)
      expect(lines.length).toBeLessThan(1_000)
      store.markSeen("gone", "x1")
      store.remove("gone")
      expect(readFileSync(seenPath, "utf8")).not.toContain('"gone"')
      store.flushSync()
    })
  })

  it("compacts old lines to id+status and keeps the window when only compaction is needed", async () => {
    await withTmp(async dir => {
      const day = 24 * 3_600_000
      let now = 10 * day
      const journal = createInboundJournal({ filePath: join(dir, "j.jsonl"), nowMs: () => now, retentionMs: 7 * day })
      journal.record({ ts: now, route: "/inbound/x", id: "a", status: 200, cause: "ok", origin: "none", latencyMs: 9 })
      now += 2 * day
      const later = createInboundJournal({ filePath: join(dir, "j.jsonl"), nowMs: () => now, retentionMs: 7 * day })
      const a = later.list().find(e => e.id === "a")!
      expect(a).toMatchObject({ id: "a", status: 200, compact: true, cause: "" })
      expect(later.window().coversSince).toBe(10 * day)
      now += 6 * day
      const aged = createInboundJournal({ filePath: join(dir, "j.jsonl"), nowMs: () => now, retentionMs: 7 * day })
      expect(aged.list()).toHaveLength(0)
      expect(aged.window().coversSince).toBe(now - 7 * day)
    })
  })
})

// ── tiny stubs (mirror workspaces-http-routes.test.ts) ──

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
