/**
 * Approvals HTTP twins (`approvals/http.ts`) — the `web_click` decision
 * route's origin/token gate, plus the non-MCP request/list/get/wait/
 * consume surface. Mirrors `pending-permissions.test.ts`'s REST-transport
 * `withServer` pattern (real `startHttpServer` on a random port, `fetch`).
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { clearCallTokens, mintCallToken } from "../approvals/app-calls/tokens.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { resolveApprovalOrigin } from "../approvals/origin.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { openAnswering } from "./helpers/open-answering.js"

let home: string
let engine: ApprovalsEngine

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-http-"))
  openAnswering()
})

afterEach(() => {
  engine?.dispose()
  rmSync(home, { recursive: true, force: true })
})

const TOKEN = "test-daemon-token"
const ALLOWED_ORIGIN = "https://approve.example.invalid"

async function withServer(
  webOrigins: readonly string[],
  fn: (base: string, engine: ApprovalsEngine, registry: SessionsRegistry) => Promise<void>,
  adapterSecret?: string,
): Promise<void> {
  const bus = createSessionEventBus()
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "sessions") })
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: bus,
    channels: [
      UI_CARD_CHANNEL,
      ...(webOrigins.length > 0 ? [WEB_CLICK_CHANNEL] : []),
      ...(adapterSecret !== undefined ? ["telegram"] : []),
    ],
    // Same wiring as the daemon (index.ts).
    resolveOrigin: sessionId => resolveApprovalOrigin(sessionId, id => registry.get(id)),
  })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    token: TOKEN,
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    sessions: registry,
    meta: { workspace: process.cwd(), registered: [] },
    approvals: engine,
    approvalsWebOrigins: webOrigins,
    approvalsAdapterSurfaces: [
      { channel: "telegram", ...(adapterSecret !== undefined ? { secret: adapterSecret } : {}) },
    ],
  })
  try {
    await fn(`http://127.0.0.1:${port}`, engine, registry)
  } finally {
    await http.stop()
    registry.shutdown()
    // `recordCommand` writes its transcript in the background, under `home`:
    // let it land before `afterEach` removes the directory.
    await registry.settlePendingWrites()
  }
}

describe("Approvals HTTP: request / list / get / consume", () => {
  it("POST /approvals creates a pending request; GET /approvals/:id reads it back", async () => {
    await withServer([], async base => {
      const createRes = await fetch(`${base}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "send", title: "Send invoice", preview: { to: "a@b.invalid" }, payload: { x: 1 } }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { id: string; status: string }
      expect(created.status).toBe("pending")

      const getRes = await fetch(`${base}/approvals/${created.id}`)
      expect(getRes.status).toBe(200)
      const got = (await getRes.json()) as { id: string; status: string }
      expect(got.id).toBe(created.id)

      const listRes = await fetch(`${base}/approvals?status=pending`)
      const list = (await listRes.json()) as { approvals: Array<{ id: string }> }
      expect(list.approvals.map(a => a.id)).toContain(created.id)
    })
  })

  it("POST /approvals never takes the wake target from the body, and says so", async () => {
    await withServer([], async (base, engine) => {
      const post = async (wake: unknown): Promise<{ id: string; wakeIgnored?: { reason: string } }> => {
        const res = await fetch(`${base}/approvals`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "send", title: "Send", preview: {}, payload: { x: 1 }, wake }),
        })
        return (await res.json()) as { id: string; wakeIgnored?: { reason: string } }
      }
      for (const wake of [{ sessionId: "sess_a", agent: " emploi " }, { sessionId: 7 }, "sess_a", true]) {
        const out = await post(wake)
        expect(engine.get(out.id)?.wake).toBeUndefined()
        expect(out.wakeIgnored?.reason).toBe("unproven_target")
      }
      // No wake asked, or an explicit opt-out: nothing to report.
      expect((await post(undefined)).wakeIgnored).toBeUndefined()
      expect((await post(false)).wakeIgnored).toBeUndefined()
    })
  })

  it("POST /approvals stores reach: false or { urgency }, accepts urgency now, refuses anything else", async () => {
    await withServer([], async (base, engine) => {
      const post = (reach: unknown) =>
        fetch(`${base}/approvals`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "send", title: "Send", preview: {}, payload: { x: 1 }, reach }),
        })
      for (const reach of [false, { urgency: "now" }, { urgency: "normal" }, { urgency: "digest" }]) {
        const res = await post(reach)
        expect(res.status).toBe(201)
        expect(engine.get(((await res.json()) as { id: string }).id)?.reach).toEqual(reach)
      }
      for (const bad of [true, "now", { urgency: "later" }, { urgency: "now", extra: 1 }, null]) {
        const res = await post(bad)
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe("invalid_reach")
      }
      expect(engine.list()).toHaveLength(4)
    })
  })

  it("POST /approvals records originSessionId for a known session, requestedBy stays the operator", async () => {
    await withServer([], async (base, engine, registry) => {
      const session = registry.recordCommand({
        workspaceSlug: "default",
        cwd: home,
        command: "echo",
        args: ["hi"],
        exitCode: 0,
        signal: null,
        durationMs: 1,
        stdout: "hi",
        stderr: "",
        origin: "command_execute",
      })
      const res = await fetch(`${base}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "send", title: "Send", preview: {}, payload: { x: 1 }, originSessionId: session.id }),
      })
      expect(res.status).toBe(201)
      const created = (await res.json()) as { id: string; originSessionId?: string; requestedBy: unknown }
      expect(created.originSessionId).toBe(session.id)
      expect(created.requestedBy).toEqual({ operator: true })

      const got = (await (await fetch(`${base}/approvals/${created.id}`)).json()) as { originSessionId?: string }
      expect(got.originSessionId).toBe(session.id)
      expect(engine.get(created.id)?.originSessionId).toBe(session.id)

      // The producer still owns it: an operator cancel over HTTP succeeds.
      const cancel = await fetch(`${base}/approvals/${created.id}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
      expect(cancel.status).toBe(200)
    })
  })

  it("POST /approvals records the origin chain from the registry and ignores a forged one in the body", async () => {
    await withServer([], async (base, engine, registry) => {
      const command = (extra: { parentSessionId?: string; origin?: string }) =>
        registry.recordCommand({
          workspaceSlug: "default",
          cwd: home,
          command: "echo",
          args: ["hi"],
          exitCode: 0,
          signal: null,
          durationMs: 1,
          stdout: "hi",
          stderr: "",
          origin: "command_execute",
          ...extra,
        })
      const root = command({ origin: "cron:nightly" })
      const parent = command({ parentSessionId: root.id })
      const leaf = command({ parentSessionId: parent.id })
      const res = await fetch(`${base}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "send",
          title: "Send",
          preview: {},
          payload: { x: 1 },
          originSessionId: leaf.id,
          // A producer can not set the chain: only originSessionId is read.
          origin: { parentSessionId: "sess_forged", workflow: { id: "wf-forged" } },
        }),
      })
      expect(res.status).toBe(201)
      const created = (await res.json()) as { id: string; origin?: unknown }
      const expected = { parentSessionId: parent.id, rootSessionId: root.id, cron: { id: "nightly" } }
      expect(created.origin).toEqual(expected)
      const got = (await (await fetch(`${base}/approvals/${created.id}`)).json()) as { origin?: unknown }
      expect(got.origin).toEqual(expected)
      expect(engine.get(created.id)?.origin).toEqual(expected)
    })
  })

  it("POST /approvals refuses a malformed or unknown originSessionId and creates nothing", async () => {
    await withServer([], async (base, engine) => {
      const post = (originSessionId: unknown) =>
        fetch(`${base}/approvals`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "send", title: "Send", preview: {}, payload: { x: 1 }, originSessionId }),
        })
      for (const bad of ["", "sess_a/b", "a b", "-sess", `sess_${"a".repeat(130)}`, 7, null, { id: "sess_a" }]) {
        const res = await post(bad)
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe("invalid_origin_session")
      }
      // Well formed (a daemon id, an external caller's row) but not in the registry.
      for (const ghost of ["sess_ghost123", "cc:0f3e2a91-ghost"]) {
        const unknown = await post(ghost)
        expect(unknown.status).toBe(400)
        expect(((await unknown.json()) as { error: string }).error).toBe("unknown_origin_session")
      }
      expect(engine.list()).toHaveLength(0)

      // Absent stays absent.
      const plain = await fetch(`${base}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "send", title: "Send", preview: {}, payload: { x: 1 } }),
      })
      expect(plain.status).toBe(201)
      expect(((await plain.json()) as { originSessionId?: string }).originSessionId).toBeUndefined()
    })
  })

  it("GET /approvals/:id 404s on an unknown id", async () => {
    await withServer([], async base => {
      const res = await fetch(`${base}/approvals/apr_ghost`)
      expect(res.status).toBe(404)
    })
  })

  it("POST /approvals/:id/consume: pending -> 409 approval_pending", async () => {
    await withServer([], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/consume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload: { x: 1 } }),
      })
      expect(res.status).toBe(409)
      const body = (await res.json()) as { error: string }
      expect(body.error).toBe("approval_pending")
    })
  })

  it("POST /approvals/:id/cancel: 200 cancelled, 409 on re-cancel, and the operator may cancel a session's request", async () => {
    await withServer([], async (base, engine) => {
      const mine = engine.request({ kind: "send", title: "Send", preview: {}, payload: { x: 1 } }, { operator: true })
      const foreign = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { sessionId: "sess_other" },
      )
      const post = (id: string, body: unknown) =>
        fetch(`${base}/approvals/${id}/cancel`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const ok = await post(mine.id, { supersedeBy: "apr_next" })
      expect(ok.status).toBe(200)
      expect(await ok.json()).toMatchObject({ status: "cancelled", supersedeBy: "apr_next" })
      const again = await post(mine.id, {})
      expect(again.status).toBe(409)
      expect(((await again.json()) as { error: string }).error).toBe("approval_not_pending")
      const byOperator = await post(foreign.id, { reason: "  stale request, superseded by hand  " })
      expect(byOperator.status).toBe(200)
      expect(await byOperator.json()).toMatchObject({
        status: "cancelled",
        cancelReason: "stale request, superseded by hand",
        requestedBy: { sessionId: "sess_other" },
      })
    })
  })

  it("POST /approvals/:id/cancel refuses a reason that is not a short string, and cancels nothing", async () => {
    await withServer([], async (base, engine) => {
      const record = engine.request({ kind: "send", title: "Send", preview: {}, payload: { x: 1 } }, { sessionId: "sess_other" })
      for (const reason of [7, null, { text: "x" }, "x".repeat(501)]) {
        const res = await fetch(`${base}/approvals/${record.id}/cancel`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason }),
        })
        expect(res.status, JSON.stringify(reason).slice(0, 20)).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe("invalid_reason")
      }
      expect(engine.get(record.id)?.status).toBe("pending")
    })
  })

  it("GET /approvals/:id/wait resolves once decided", async () => {
    await withServer([ALLOWED_ORIGIN], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const waitPromise = fetch(`${base}/approvals/${record.id}/wait?timeoutMs=5000`)
      await new Promise(r => setTimeout(r, 20))
      await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
      const res = await waitPromise
      expect(res.status).toBe(200)
      const body = (await res.json()) as { status: string }
      expect(body.status).toBe("approved")
    })
  })
})

describe("Approvals HTTP: web_click decision route — origin AND token required", () => {
  it("no Origin header -> 403, approval stays pending", async () => {
    await withServer([ALLOWED_ORIGIN], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(403)
      expect(engine.get(record.id)?.status).toBe("pending")
    })
  })

  it("a wrong Origin -> 403, approval stays pending", async () => {
    await withServer([ALLOWED_ORIGIN], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/decision`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN}`,
          origin: "https://evil.example.invalid",
        },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(403)
      expect(engine.get(record.id)?.status).toBe("pending")
    })
  })

  it("allowed Origin but no/bad token -> 401, approval stays pending", async () => {
    await withServer([ALLOWED_ORIGIN], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(401)
      expect(engine.get(record.id)?.status).toBe("pending")
    })
  })

  it("empty webOrigins config -> the channel is off, decision always 403s even with a valid token", async () => {
    await withServer([], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/decision`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN}`,
          origin: ALLOWED_ORIGIN,
        },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(403)
      expect(engine.get(record.id)?.status).toBe("pending")
    })
  })

  it("allowed Origin AND valid token -> decides", async () => {
    await withServer([ALLOWED_ORIGIN], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/decision`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN}`,
          origin: ALLOWED_ORIGIN,
        },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { status: string; decision: { channel: string } }
      expect(body.status).toBe("approved")
      expect(body.decision.channel).toBe("web_click")
    })
  })
})

const TELEGRAM_SECRET = "test-telegram-bridge-secret"

describe("Approvals HTTP: telegram decision route — shared secret required, no Origin check", () => {
  it("no secret configured -> 403, approval stays pending", async () => {
    await withServer([], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/decision/telegram`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TELEGRAM_SECRET}` },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(403)
      expect(engine.get(record.id)?.status).toBe("pending")
    })
  })

  it("configured secret but missing/wrong bearer -> 403, approval stays pending", async () => {
    await withServer(
      [],
      async (base, engine) => {
        const record = engine.request(
          { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
          { operator: true },
        )
        const res = await fetch(`${base}/approvals/${record.id}/decision/telegram`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong-secret" },
          body: JSON.stringify({ decision: "approve" }),
        })
        expect(res.status).toBe(403)
        expect(engine.get(record.id)?.status).toBe("pending")
      },
      TELEGRAM_SECRET,
    )
  })

  it("no Origin header needed — the correct bearer secret alone decides", async () => {
    await withServer(
      [],
      async (base, engine) => {
        const record = engine.request(
          { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
          { operator: true },
        )
        const res = await fetch(`${base}/approvals/${record.id}/decision/telegram`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${TELEGRAM_SECRET}` },
          body: JSON.stringify({ decision: "approve" }),
        })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { status: string; decision: { channel: string } }
        expect(body.status).toBe("approved")
        expect(body.decision.channel).toBe("telegram")
      },
      TELEGRAM_SECRET,
    )
  })

  it("a channel with no registered surface has no route: 403 whatever the bearer", async () => {
    await withServer([], async (base, engine) => {
      const record = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 } },
        { operator: true },
      )
      const res = await fetch(`${base}/approvals/${record.id}/decision/signal`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TELEGRAM_SECRET}` },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(403)
      expect(engine.get(record.id)?.status).toBe("pending")
    })
  })
})

// ── tiny stubs (mirror pending-permissions.test.ts) ──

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

describe("POST /apps/call-proof through the real server", () => {
  const TARGET = "app:@example/notes/send"
  afterEach(() => { installCallGate(undefined); clearCallTokens() })

  it("answers a launched call once under a written allow rule, and refuses a forwarded request, a false token and a second ask", async () => {
    installCallGate(createCallGate({
      loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { [TARGET]: "allow" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
      chainOf: () => ({ agent: {}, launchers: [] }),
      attestedOperatorOf: () => undefined,
      findApprovalForCall: () => undefined,
    }))
    const { token } = mintCallToken({ appId: "@example/notes", toolId: "send", sessionId: "sess_a", sessionProved: false, gateCall: { site: "app", target: TARGET, payload: { n: 1 }, sessionId: "sess_a", declaredDefault: "always", mutates: true } })
    await withServer([], async base => {
      const ask = (headers: Record<string, string>) => fetch(`${base}/apps/call-proof`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" })
      expect((await ask({ "x-forwarded-for": "203.0.113.5", "x-agentproto-app-call": token })).status).toBe(403)
      expect((await ask({ "x-agentproto-app-call": `apct_${"Z".repeat(43)}` })).status).toBe(403)
      expect((await ask({})).status).toBe(403)
      const good = await ask({ "x-agentproto-app-call": token })
      expect(good.status).toBe(200)
      expect(await good.json()).toMatchObject({ proof: "rule", decidedBy: "rule", session: { proved: false } })
      expect((await ask({ "x-agentproto-app-call": token })).status).toBe(403)
      expect((await fetch(`${base}/apps/call-proof`)).status).toBe(405)
    })
  })
})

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
