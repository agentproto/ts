/**
 * `POST /cron` REST route — the operator creation path used by
 * `agentproto cron add`. It records the operator as the job's creator, even
 * though the route carries no session identity. Writes need the per-boot
 * token, a JSON content-type and a non-foreign browser Origin.
 * Exercises the real REST layer via `startHttpServer`, same pattern as
 * routines-http-routes.test.ts.
 */

import { describe, expect, it } from "vitest"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createCronScheduler, type CronScheduler } from "../automation/cron-scheduler.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

describe("/cron REST route", () => {
  const TOKEN = "cron-test-token"
  const authed = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }
  const jobBody = JSON.stringify({
    schedule: "0 9 * * *",
    action: { kind: "tool", tool: "worktree_gc" },
  })

  async function withServer(fn: (base: string, scheduler: CronScheduler) => Promise<void>): Promise<void> {
    const port = await freePort()
    const workspace = mkdtempSync(join(tmpdir(), "cron-http-"))
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const cronScheduler = createCronScheduler({ sessionEvents, registry, workspace })

    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      token: TOKEN,
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      cronScheduler,
    })
    try {
      await fn(`http://127.0.0.1:${port}`, cronScheduler)
    } finally {
      await http.stop()
      cronScheduler.shutdown()
      rmSync(workspace, { recursive: true, force: true })
    }
  }

  it("POST /cron records an operator-created job with createdBy {kind:operator}", async () => {
    await withServer(async (base, scheduler) => {
      const res = await fetch(`${base}/cron`, {
        method: "POST",
        headers: authed,
        body: jobBody,
      })
      expect(res.status).toBe(201)
      const job = (await res.json()) as { id: string; createdBy?: unknown }
      expect(job.createdBy).toEqual({ kind: "operator" })
      expect(scheduler.get(job.id)?.createdBy).toEqual({ kind: "operator" })
    })
  })

  it("GET /cron/:id carries the job's health and live run state", async () => {
    await withServer(async (base, scheduler) => {
      const job = await scheduler.create({
        schedule: "0 9 * * *",
        action: { kind: "tool", tool: "worktree_gc" },
        createdBy: { kind: "operator" },
      })
      const res = await fetch(`${base}/cron/${job.id}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        id: string
        health?: unknown
        running?: boolean
        runningSessionId?: string
      }
      expect(body.id).toBe(job.id)
      expect(body.health).toMatchObject({ consecutiveFailures: 0, maxConsecutiveFailures: 2 })
      expect(body.running).toBe(false)
      expect(body.runningSessionId).toBeUndefined()
    })
  })

  it("POST /cron/:id/run returns fired alongside jobId and result", async () => {
    await withServer(async (base, scheduler) => {
      const job = await scheduler.create({
        schedule: "0 9 * * *",
        action: { kind: "tool", tool: "worktree_gc" },
        createdBy: { kind: "operator" },
      })
      const res = await fetch(`${base}/cron/${job.id}/run`, {
        method: "POST",
        headers: authed,
        body: "{}",
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { jobId: string; fired?: boolean; result?: unknown }
      expect(body.jobId).toBe(job.id)
      expect(body.fired).toBe(true)
      expect(body).toHaveProperty("result")
    })
  })

  it("POST /cron accepts catchUp, and PATCH {\"catchUp\":true} is no longer refused", async () => {
    await withServer(async (base, scheduler) => {
      const create = await fetch(`${base}/cron`, {
        method: "POST",
        headers: authed,
        body: JSON.stringify({
          schedule: "0 4 * * *",
          action: { kind: "prompt-session", sessionId: "sess_x", prompt: "hi" },
          catchUp: true,
        }),
      })
      expect(create.status).toBe(201)
      const created = (await create.json()) as { id: string; catchUp?: boolean }
      expect(created.catchUp).toBe(true)

      const patch = await fetch(`${base}/cron/${created.id}`, {
        method: "PATCH",
        headers: authed,
        body: JSON.stringify({ catchUp: false }),
      })
      expect(patch.status).toBe(200)
      expect(scheduler.get(created.id)?.catchUp).toBe(false)

      const patchOn = await fetch(`${base}/cron/${created.id}`, {
        method: "PATCH",
        headers: authed,
        body: JSON.stringify({ catchUp: true }),
      })
      expect(patchOn.status).toBe(200)
      const read = await fetch(`${base}/cron/${created.id}`)
      expect(read.status).toBe(200)
      const readBody = (await read.json()) as { catchUp?: boolean }
      expect(readBody.catchUp).toBe(true)
      expect(scheduler.get(created.id)?.catchUp).toBe(true)

      const bad = await fetch(`${base}/cron/${created.id}`, {
        method: "PATCH",
        headers: authed,
        body: JSON.stringify({ catchUp: "yes" }),
      })
      expect(bad.status).toBe(400)
    })
  })

  it("PATCH sets and clears retry and notifyTo, and refuses a bad value", async () => {
    await withServer(async (base, scheduler) => {
      const seed = await scheduler.create({
        schedule: "0 9 * * *",
        action: { kind: "tool", tool: "worktree_gc" },
        createdBy: { kind: "operator" },
      })
      const patch = (body: unknown) =>
        fetch(`${base}/cron/${seed.id}`, { method: "PATCH", headers: authed, body: JSON.stringify(body) })
      expect((await patch({ retry: { attempts: 1, delayMs: 120000 }, notifyTo: "label:brain" })).status).toBe(200)
      expect(scheduler.get(seed.id)?.retry).toEqual({ attempts: 1, delayMs: 120000 })
      expect(scheduler.get(seed.id)?.notifyTo).toBe("label:brain")
      expect((await patch({ retry: { attempts: 99, delayMs: 1 } })).status).toBe(400)
      expect((await patch({ notifyTo: "label:" })).status).toBe(400)
      expect((await patch({ retry: null, notifyTo: null })).status).toBe(200)
      expect(scheduler.get(seed.id)?.retry).toBeUndefined()
      expect(scheduler.get(seed.id)?.notifyTo).toBeUndefined()
    })
  })

  it("refuses unauthenticated writes (no token) and leaves the scheduler untouched", async () => {
    await withServer(async (base, scheduler) => {
      const seed = await scheduler.create({
        schedule: "0 9 * * *",
        action: { kind: "tool", tool: "worktree_gc" },
        createdBy: { kind: "operator" },
      })
      const json = { "content-type": "application/json" }
      const create = await fetch(`${base}/cron`, { method: "POST", headers: json, body: jobBody })
      const run = await fetch(`${base}/cron/${seed.id}/run`, { method: "POST", headers: json, body: "{}" })
      const patch = await fetch(`${base}/cron/${seed.id}`, { method: "PATCH", headers: json, body: '{"active":false}' })
      const del = await fetch(`${base}/cron/${seed.id}`, { method: "DELETE" })
      expect([create.status, run.status, patch.status, del.status]).toEqual([401, 401, 401, 401])
      const wrong = await fetch(`${base}/cron`, {
        method: "POST",
        headers: { ...json, authorization: "Bearer nope" },
        body: jobBody,
      })
      expect(wrong.status).toBe(401)
      expect(scheduler.list().map(j => j.id)).toEqual([seed.id])
      expect(scheduler.get(seed.id)?.active).not.toBe(false)
    })
  })

  it("refuses a cross-origin text/plain POST (CSRF) without creating a job", async () => {
    await withServer(async (base, scheduler) => {
      const res = await fetch(`${base}/cron`, {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "text/plain" },
        body: jobBody,
      })
      expect(res.status).toBe(403)
      expect(scheduler.list()).toHaveLength(0)
    })
  })

  it("refuses an authenticated write whose content-type is not JSON", async () => {
    await withServer(async (base, scheduler) => {
      const res = await fetch(`${base}/cron`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
        body: jobBody,
      })
      expect(res.status).toBe(415)
      const none = await fetch(`${base}/cron`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: jobBody,
      })
      expect(none.status).toBe(415)
      expect(scheduler.list()).toHaveLength(0)
    })
  })

  it("accepts authenticated JSON for create, patch, run and delete; GET stays readable", async () => {
    await withServer(async (base, scheduler) => {
      const create = await fetch(`${base}/cron`, { method: "POST", headers: authed, body: jobBody })
      expect(create.status).toBe(201)
      const { id } = (await create.json()) as { id: string }
      const charset = await fetch(`${base}/cron/${id}`, {
        method: "PATCH",
        headers: { ...authed, "content-type": "application/json; charset=utf-8" },
        body: '{"active":false}',
      })
      expect(charset.status).toBe(200)
      expect(scheduler.get(id)?.active).toBe(false)
      const list = await fetch(`${base}/cron`)
      expect(list.status).toBe(200)
      const runs = await fetch(`${base}/cron/runs`)
      expect(runs.status).toBe(200)
      const del = await fetch(`${base}/cron/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } })
      expect(del.status).toBe(200)
      expect(scheduler.list()).toHaveLength(0)
    })
  })
})

// ── tiny stubs (mirror routines-http-routes.test.ts) ──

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
