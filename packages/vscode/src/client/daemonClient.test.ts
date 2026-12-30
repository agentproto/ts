import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createServer, type Server } from "node:http"
import { type AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  checkOperatorProof,
  ensureOperatorCredentialFile,
  keyOfSecret,
  OPERATOR_CREDENTIAL_HEADER,
  readOperatorCredential,
  sha256Hex,
} from "@agentproto/runtime/operator-credential"

import {
  ActivitiesUnavailableError,
  APP_LIST_PAGE_SIZE,
  DaemonClient,
  McpResultTruncatedError,
  NoTranscriptError,
  TasksUnavailableError,
  WorkspacesRouteMissingError,
  isLocalAddress,
  normalizeCompactAdapter,
} from "./daemonClient.js"
import { probeLoopbackBind, TEST_OVERRIDE as BIND_TEST_OVERRIDE } from "./loopbackBindCapability.js"
import type { AdapterInfo } from "./types.js"
import { classifyProfileChoice } from "../commands/spawn.logic.js"
import { resolveAccessRows } from "../commands/sessionConfig.logic.js"
import { harnessContextValue, harnessDescription, harnessTooltip, sortAdapters } from "../views/harnessesTree.logic.js"

/**
 * Runtime capability gate: this suite stands up real HTTP servers on
 * 127.0.0.1 ephemeral ports. Where socket bind is denied (confined
 * containers/sandboxes) every test would fail for environmental, not code,
 * reasons — so probe the capability once (a throwaway listen(0)) and skip
 * the whole suite when it's absent, loudly naming the reason.
 */
const bindProbe = probeLoopbackBind()
const canBindLoopback = bindProbe.supported
if (!canBindLoopback) {
  console.warn(`[skip] DaemonClient suites: ${bindProbe.reason}`)
}

/**
 * Spin a mock daemon on an ephemeral port. Returns base URL + request log.
 *
 * Binds explicitly to 127.0.0.1 — the SAME host the client dials — and awaits
 * the `listening` event before reading the port. `listen(0)` without a host
 * binds to `::` (all IPv6 interfaces); on a dual-stack / v6only host the
 * OS-assigned port need not be free on the IPv4 loopback, so the client's
 * `http://127.0.0.1:<port>` request could land on an unrelated real service
 * (e.g. an auth-enabled agentproto daemon → 401 on a wrong bearer). Binding to
 * 127.0.0.1 guarantees the client and the mock share the exact same socket.
 */
async function mockDaemon(handler: (req: {
  method: string
  url: string
  body: unknown
  headers: Record<string, string | string[] | undefined>
}) => { status: number; body?: unknown }): Promise<{
  url: string
  server: Server
  requests: Array<{ method: string; url: string; body: unknown; headers: Record<string, string | string[] | undefined> }>
}> {
  const requests: Array<{ method: string; url: string; body: unknown; headers: Record<string, string | string[] | undefined> }> = []
  const server = createServer((req, res) => {
    let chunks = ""
    req.on("data", (c: Buffer) => (chunks += c.toString("utf8")))
    req.on("end", () => {
      const body = chunks ? JSON.parse(chunks) : undefined
      const captured = { method: req.method ?? "GET", url: req.url ?? "/", body, headers: { ...req.headers } }
      requests.push(captured)
      const { status, body: resp } = handler(captured)
      res.writeHead(status, { "content-type": "application/json" })
      res.end(resp === undefined ? "" : JSON.stringify(resp))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, server, requests }
}

describe("probeLoopbackBind", () => {
  it("honours the test-only override verbatim (the hook used to exercise the skip path on a capable host)", () => {
    const forced = { supported: false, reason: "forced-false (test-only override)" }
    const prev = BIND_TEST_OVERRIDE.value
    BIND_TEST_OVERRIDE.value = forced
    try {
      expect(probeLoopbackBind()).toBe(forced)
    } finally {
      BIND_TEST_OVERRIDE.value = prev
    }
  })

  it("caches the verdict per process — the second call returns the same object without re-probing", () => {
    const first = probeLoopbackBind()
    expect(probeLoopbackBind()).toBe(first)
  })
})

describe.skipIf(!canBindLoopback)("DaemonClient — URL + auth header mapping", () => {
  let daemon: Awaited<ReturnType<typeof mockDaemon>>

  beforeEach(async () => {
    daemon = await mockDaemon(req => {
      // Echo back the request so tests can assert auth + path mapping.
      if (req.url === "/health") return { status: 200, body: { status: "ok", workspace: "/ws", registered: [] } }
      if (req.url === "/sessions" && req.method === "GET") return { status: 200, body: { sessions: [{ id: "s1", kind: "agent-cli", status: "running", command: "x", pid: 1, startedAt: "t", workspaceSlug: "ws" }] } }
      if (req.url === "/devices" && req.method === "GET") {
        return {
          status: 200,
          body: {
            devices: [
              { fingerprint: "fp-1", name: "Phone", role: "client", kind: "browser", rendezvous: "wss://r/1", createdAt: "t", lastSeen: "t", online: true },
            ],
          },
        }
      }
      if (req.url === "/devices/host-1/sessions" && req.method === "GET") {
        return { status: 200, body: { sessions: [{ id: "s1", kind: "agent-cli", status: "running", command: "x", pid: 1, startedAt: "t", workspaceSlug: "ws" }] } }
      }
      // host-2: an offline host — the daemon's last-known-good `/sessions`
      // snapshot, `stale`/`capturedAt` merged into the same body shape.
      if (req.url === "/devices/host-2/sessions" && req.method === "GET") {
        return {
          status: 200,
          body: {
            sessions: [{ id: "s1", kind: "agent-cli", status: "running", command: "x", pid: 1, startedAt: "t", workspaceSlug: "ws" }],
            stale: true,
            capturedAt: "2026-01-01T00:00:00.000Z",
          },
        }
      }
      if (req.url === "/devices/host-1/sessions/s1/output" && req.method === "GET") {
        return { status: 200, body: { sessionId: "s1", status: "running", lines: ["hello"] } }
      }
      if (req.url === "/devices/fp-1" && req.method === "PATCH") {
        const patch = req.body as { name?: string }
        return { status: 200, body: { ok: true, target: "fp-1", name: patch.name } }
      }
      if (req.url === "/devices/fp-1" && req.method === "DELETE") {
        return { status: 200, body: { ok: true, revoked: "fp-1" } }
      }
      if (req.url?.startsWith("/sessions/summaries") && req.method === "GET") return { status: 200, body: { summaries: [{ id: "s1", kind: "agent-cli", status: "running", command: "x", pid: 1, startedAt: "t", workspaceSlug: "ws" }], total: 1 } }
      if (req.url === "/permissions" && req.method === "GET") return { status: 200, body: { permissions: [] } }
      if (req.url?.startsWith("/permissions?sessionId=") && req.method === "GET") return { status: 200, body: { permissions: [] } }
      if (req.url?.startsWith("/activities") && req.method === "GET") {
        return {
          status: 200,
          body: {
            activities: [
              {
                id: "policy:plc_1",
                kind: "policy",
                sessionId: "s1",
                sourceRef: "plc_1",
                source: "supervisor",
                title: "Completion policy plc_1 on s1",
                startedAt: "t",
                state: "pending",
                waitingOn: {
                  kind: "session-turn",
                  refs: ["s1"],
                  detail: "waiting for the watched session(s) to finish their turn",
                },
              },
            ],
            counts: { active: 0, pending: 1 },
          },
        }
      }
      if (req.url === "/tasks" && req.method === "GET") {
        return {
          status: 200,
          body: {
            boardId: "ws:ws",
            tasks: [
              { taskId: "task_1", boardId: "ws:ws", title: "Do the thing", status: "pending", createdBy: "operator", rev: 0, createdAt: "t", updatedAt: "t" },
            ],
          },
        }
      }
      if (req.url?.startsWith("/tasks?") && req.method === "GET") {
        return { status: 200, body: { boardId: "ws:ws", tasks: [] } }
      }
      if (req.url === "/tasks/task_1" && req.method === "GET") {
        return { status: 200, body: { taskId: "task_1", boardId: "ws:ws", title: "Do the thing", status: "pending", createdBy: "operator", rev: 0, createdAt: "t", updatedAt: "t" } }
      }
      if (req.url === "/tasks/missing" && req.method === "GET") {
        return { status: 404, body: { error: "task_not_found", taskId: "missing" } }
      }
      if (req.url === "/tasks/task_1" && req.method === "PATCH") {
        const patch = req.body as { rev: number; status?: string; note?: string }
        if (patch.rev === 1) {
          return {
            status: 409,
            body: {
              conflict: true,
              current: { taskId: "task_1", boardId: "ws:ws", title: "Do the thing", status: "pending", createdBy: "operator", rev: 3, createdAt: "t", updatedAt: "t" },
            },
          }
        }
        if (patch.rev === 2) {
          return { status: 400, body: { error: "cannot transition done -> pending without an explicit reopen" } }
        }
        return {
          status: 200,
          body: {
            task: {
              taskId: "task_1",
              boardId: "ws:ws",
              title: "Do the thing",
              status: patch.status ?? "pending",
              createdBy: "operator",
              rev: patch.rev + 1,
              createdAt: "t",
              updatedAt: "t",
              ...(patch.note ? { meta: { note: patch.note } } : {}),
            },
            ...(patch.status === "done" ? { verifying: true } : {}),
          },
        }
      }
      if (req.url?.startsWith("/sessions/s1/events") && req.method === "GET") {
        return {
          status: 200,
          body: {
            sessionId: "s1",
            events: [
              { seq: 1, ts: "t", kind: "user-prompt", text: "hi" },
              { seq: 2, ts: "t", kind: "turn-end", reason: "completed" },
            ],
            nextSeq: 2,
            complete: true,
          },
        }
      }
      if (req.url?.startsWith("/sessions/terminal1/events") && req.method === "GET") {
        return { status: 404, body: { error: "no_transcript" } }
      }
      if (req.url?.startsWith("/sessions/s1") && req.method === "GET") return { status: 200, body: { id: "s1", kind: "agent-cli", status: "running", command: "x", pid: 1, startedAt: "t", workspaceSlug: "ws" } }
      if (req.url === "/sessions/agent" && req.method === "POST") return { status: 201, body: { id: "s2", kind: "agent-cli", status: "starting", command: "c", pid: 2, startedAt: "t", workspaceSlug: "ws" } }
      if (req.url === "/sessions/terminal" && req.method === "POST") return { status: 201, body: { id: "t1", kind: "terminal", status: "running", command: "claude --resume X", pid: 3, startedAt: "t", workspaceSlug: "ws", pty: true, argv: ["claude", "--resume", "X"], cwd: "/ws" } }
      if (req.url?.startsWith("/sessions/s1/kill") && req.method === "POST") return { status: 200, body: { ok: true, sessionId: "s1" } }
      if (req.url?.startsWith("/sessions/s1/pin") && req.method === "POST") return { status: 200, body: { ok: true, sessionId: "s1", pinned: (req.body as { pinned: boolean }).pinned } }
      if (req.url?.startsWith("/sessions/s1/interrupt") && req.method === "POST") return { status: 200, body: { ok: true, id: "s1", wasBusy: true } }
      if (req.url?.startsWith("/sessions/s1/model") && req.method === "POST") return { status: 200, body: { ok: true, id: "s1", applied: true, model: (req.body as { model?: string }).model } }
      if (req.url?.startsWith("/sessions/s1/effort") && req.method === "POST") return { status: 200, body: { ok: true, id: "s1", applied: true, effort: (req.body as { effort?: string }).effort } }
      // Posture that has no native mode: a clean, non-fatal reject.
      if (req.url?.startsWith("/sessions/s1/posture") && req.method === "POST") return { status: 200, body: { ok: true, id: "s1", applied: false, reason: "requires-restart" } }
      if (req.url?.startsWith("/sessions/s1/restart") && req.method === "POST") return { status: 200, body: { id: "s2", kind: "agent-cli", status: "running", command: "c", pid: 9, startedAt: "t", workspaceSlug: "ws", resumedFrom: "s1", resumeVia: "resumed via ACP" } }
      if (req.url?.startsWith("/sessions/ghostwallet/restart") && req.method === "POST") return { status: 400, body: { error: "restart_override_invalid", message: "unknown access profile", sessionId: "ghostwallet" } }
      if (req.url?.startsWith("/sessions/s1/prompt") && req.method === "POST") return { status: 200, body: { ok: true } }
      if (req.url?.startsWith("/sessions/s1/queue/") && req.method === "DELETE") {
        const queueId = req.url.split("/").pop()!
        return { status: 200, body: { ok: true, id: "s1", queueId, removed: true } }
      }
      if (req.url === "/sessions/s1" && req.method === "PATCH") {
        const patch = req.body as { title?: string | null; label?: string | null }
        return { status: 200, body: { id: "s1", kind: "agent-cli", status: "running", command: "x", pid: 1, startedAt: "t", workspaceSlug: "ws", ...(patch.label ? { label: patch.label } : {}), ...(patch.title ? { title: patch.title } : {}) } }
      }
      if (req.url === "/workspaces" && req.method === "POST") {
        const body = req.body as { path: string; slug?: string; label?: string }
        return {
          status: 200,
          body: {
            version: 1,
            active: body.slug ?? "ws",
            workspaces: [{ slug: body.slug ?? "ws", path: body.path, addedAt: "t", updatedAt: "t", label: body.label }],
          },
        }
      }
      if (req.url === "/user-presets" && req.method === "GET") {
        return {
          status: 200,
          body: {
            presets: [
              { id: "fast", label: "Fast", model: "claude-opus-4-8", effort: "low" },
              { id: "deep", label: "Deep", model: "claude-opus-4-8", effort: "max" },
            ],
          },
        }
      }
      if ((req.url ?? "").split("?")[0] === "/mcp" && req.method === "POST") {
        const rpc = req.body as { method: string; params: { name: string; arguments: Record<string, unknown> } }
        if (rpc.method === "tools/call" && rpc.params.name === "adapter_list") {
          const args = rpc.params.arguments as {
            full?: boolean
            limit?: number
            cursor?: string
            adapter?: string
            fields?: string[]
          }
          // The FULL manifest rows the fake daemon serves (daemon 0.20+
          // shape: modes/modelDetails/status on every row).
          const allRows = adapterListRows()
          const rows = args.adapter ? allRows.filter(row => row.slug === args.adapter) : allRows
          // The daemon's compact projection — CURRENT runtime shape: exact
          // `status`, picker `hint`, modes, and the installed/modelCount
          // summary. NOT the model array.
          const compact = (row: Record<string, unknown>) => ({
            slug: row.slug,
            name: row.name,
            version: row.version,
            protocol: row.protocol,
            installed: row.status !== "supported",
            ...(row.status !== undefined ? { status: row.status } : {}),
            ...(row.hint !== undefined ? { hint: row.hint } : {}),
            modes: Array.isArray(row.modes)
              ? (row.modes as Array<Record<string, unknown>>).map(m => ({
                  id: m.id,
                  status: m.status,
                  ...(m.status_note !== undefined ? { status_note: m.status_note } : {}),
                }))
              : [],
            modelCount: Array.isArray(row.models) ? row.models.length : 0,
          })
          // The paginated envelope's per-item allowlist (`fields`): unknown
          // names are dropped, `slug` always survives so items stay keyed.
          const applyFields = (row: Record<string, unknown>, kept: Record<string, unknown>) => {
            if (!args.fields) return kept
            const out: Record<string, unknown> = { slug: kept.slug }
            for (const f of args.fields) {
              if (f === "slug") continue
              if (f in kept) out[f] = kept[f]
              else if (args.full && f in row) out[f] = row[f]
            }
            return out
          }
          const envelope = (payload: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } } })
          // Simulate the daemon's over-budget marker: the whole payload is
          // replaced by { truncated: true, totalBytes, hint }.
          if (adapterListTruncated) {
            return markerEnvelope(325_984, "use limit/cursor/fields")
          }
          // A full single-adapter detail over the cap (the fallback path).
          if (adapterDetailTruncated && args.full && args.fields === undefined) {
            return markerEnvelope(150_000, "page the models")
          }
          // Daemon 0.20+ additive pagination: limit/cursor return the
          // { items, total, nextCursor } page envelope (opaque base64url
          // cursor, same encodeCursor shape as packages/tool/envelope.ts).
          if (args.limit !== undefined || args.cursor !== undefined) {
            if (adapterListNoPaging) {
              // A daemon older than the pagination params rejects the
              // unknown argument at the tool's input schema.
              return { status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: 'Invalid arguments: Unrecognized key "limit"' } } }
            }
            const limit = Math.min(args.limit ?? 50, 200)
            let start = 0
            if (args.cursor) {
              const decoded = JSON.parse(Buffer.from(args.cursor, "base64url").toString("utf8")) as { i: number }
              start = decoded.i
            }
            const end = start + limit
            const next = end < rows.length ? Buffer.from(JSON.stringify({ k: rows[end]!.slug, i: end })).toString("base64url") : undefined
            const items = rows.slice(start, end).map(row =>
              args.full
                ? applyFields(row as Record<string, unknown>, row as Record<string, unknown>)
                : applyFields(row as Record<string, unknown>, compact(row)),
            )
            return envelope({ items, total: rows.length, ...(next ? { nextCursor: next } : {}) })
          }
          // Compact-by-default daemon (0.20+): the model arrays are dropped
          // without full: true.
          if (!args.full) {
            return envelope({ adapters: rows.map(row => applyFields(row as Record<string, unknown>, compact(row))) })
          }
          return envelope({ adapters: rows })
        }
        if (rpc.method === "tools/call" && rpc.params.name === "adapter_models") {
          const args = rpc.params.arguments as { adapter: string; limit?: number; cursor?: string }
          const row = adapterListRows().find(r => r.slug === args.adapter)
          const envelope = (payload: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } } })
          if (adapterModelsTruncated) {
            return markerEnvelope(120_000, "page the models")
          }
          if (!row) {
            // The runtime tool's own failure wording (agent-tools.ts): a
            // tool-level "unknown slug" NOT a missing tool. The client must
            // rethrow this as-is — a bare /not found/ match would misroute
            // it into the legacy full-walk fallback.
            return {
              status: 200,
              body: {
                jsonrpc: "2.0",
                id: 1,
                error: { code: -32603, message: `adapter_models: adapter "${args.adapter}" was not found.` },
              },
            }
          }
          const detailed = Array.isArray(row.modelDetails)
            ? (row.modelDetails as Array<Record<string, unknown>>)
            : ((row.models as string[] | undefined) ?? []).map(id => ({ id }))
          const limit = Math.min(args.limit ?? 50, 500)
          let start = 0
          if (args.cursor) {
            const decoded = JSON.parse(Buffer.from(args.cursor, "base64url").toString("utf8")) as { i: number }
            start = decoded.i
          }
          const end = start + limit
          const next = end < detailed.length ? Buffer.from(JSON.stringify({ i: end })).toString("base64url") : undefined
          return envelope({ items: detailed.slice(start, end), total: detailed.length, ...(next ? { nextCursor: next } : {}) })
        }
        if (rpc.method === "tools/call" && rpc.params.name === "harness_capabilities") {
          const args = rpc.params.arguments as { adapter?: string }
          const caps = [{ adapter: "claude-code", source: "discovered", providers: [{ id: "anthropic", ready: true }], models: { defaultModel: "claude-sonnet-5" } }]
          const filtered = args.adapter ? caps.filter(c => c.adapter === args.adapter) : caps
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ capabilities: filtered }) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "catalog_models") {
          // Daemon 0.20+ answers with flat per-route rows under `routes`;
          // full rows carry the complete CatalogRoute fields, compact rows
          // the vendor/product/route/ref/booleans ids only. limit/cursor
          // page the same rows under the { items, total, nextCursor }
          // envelope — the shape DaemonClient.catalogModels() walks.
          const args = rpc.params.arguments as {
            full?: boolean
            limit?: number
            cursor?: string
            adapter?: string
          }
          const allRoutes = catalogRoutes(args.adapter)
          const envelope = (payload: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } } })
          if (catalogNoPaging && (args.limit !== undefined || args.cursor !== undefined)) {
            return { status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: 'Invalid arguments: Unrecognized key "limit"' } } }
          }
          if (catalogRoutesTruncated && (args.limit !== undefined || args.cursor !== undefined)) {
            return markerEnvelope(325_984, "use limit/cursor/fields")
          }
          if (args.limit !== undefined || args.cursor !== undefined) {
            const limit = Math.min(args.limit ?? 50, 200)
            let start = 0
            if (args.cursor) {
              const decoded = JSON.parse(Buffer.from(args.cursor, "base64url").toString("utf8")) as { i: number }
              start = decoded.i
            }
            const end = start + limit
            const next = end < allRoutes.length ? Buffer.from(JSON.stringify({ i: end })).toString("base64url") : undefined
            return envelope({ items: allRoutes.slice(start, end), total: allRoutes.length, ...(next ? { nextCursor: next } : {}) })
          }
          if (!args.full) {
            const compactKeys = ["vendor", "product", "route", "ref", "runnable", "curated", "multiModel"] as const
            return envelope({
              routes: allRoutes.map(row => Object.fromEntries(compactKeys.map(k => [k, (row as Record<string, unknown>)[k]]))),
            })
          }
          return envelope({ routes: allRoutes })
        }
        if (rpc.method === "tools/call" && rpc.params.name === "list_provider_presets") {
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ presets: [{ slug: "moonshot", name: "Moonshot", status: "available", info: { schemaFlavor: "anthropic", baseUrl: "https://api.moonshot.ai/anthropic", keyEnv: "MOONSHOT_API_KEY" } }] }) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "session_events_poll") {
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ events: [], nextCursor: 7 }) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "llm_endpoint_list_links") {
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ links: { anthropic: "claude-subs" }, upstreams: [{ provider: "anthropic", linkedProfile: "claude-subs", eligible: [{ id: "claude-subs", method: "oauth-bearer", endpoint: "anthropic" }] }] }) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "llm_endpoint_set_upstream_link") {
          const a = rpc.params.arguments as { provider: string; profileId: string | null }
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, provider: a.provider, profileId: a.profileId, applied: false, restartRequired: true }) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "app_list") {
          // Daemon 0.20+: { full: true } returns FULL records (compact would
          // drop `ui` and flatten agents/workflows to bare id strings).
          if (!(rpc.params.arguments as { full?: boolean }).full) {
            return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify([{ appId: "mail-triage", agents: ["triage"], workflows: ["ship"] }]) }] } } }
          }
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify([{ appId: "mail-triage", dir: "/apps/mail", ui: { path: "/apps/mail/ui.html", title: "Mail Triage", tools: ["mail_list"] }, agents: [{ id: "triage", path: "/apps/mail/.agentproto/AGENT.md" }], workflows: [{ id: "ship", path: "/apps/mail/.agentproto/WORKFLOW.md" }] }]) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "app_tool_call") {
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ echoed: rpc.params.arguments }) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "app_catalog") {
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify([{ appId: "mail-triage", dir: "/apps/mail", category: "app", installed: true, hasUi: true }, { appId: "code-team", dir: "/apps/code-team", category: "team", installed: true, hasUi: false }]) }] } } }
        }
        if (rpc.method === "tools/call" && rpc.params.name === "workflow_run_file") {
          const a = rpc.params.arguments as { path: string }
          if (a.path.endsWith("/missing/WORKFLOW.md")) {
            return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "workflow file not found" }) }] } } }
          }
          return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ runId: "run_42", status: "running", echoed: rpc.params.arguments }) }] } } }
        }
        if (rpc.method === "resources/read") {
          const params = (req.body as { params: { uri: string } }).params
          if (params.uri === "ui://app_ui_mail_triage/view") {
            return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { contents: [{ uri: params.uri, mimeType: "text/html;profile=mcp-app", text: "<html><body>panel</body></html>" }] } } }
          }
          return { status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32002, message: "resource not found" } } }
        }
        return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } } }
      }
      return { status: 404, body: { error: "not_found" } }
    })
  })

  afterEach(async () => {
    // Guard: if beforeEach failed (e.g. the mock daemon could not bind),
    // daemon is undefined — don't turn one root failure into a cascade.
    if (daemon) await new Promise<void>(resolve => daemon.server.close(() => resolve()))
    adapterListTruncated = false
    markerAsError = false
    adapterListNoPaging = false
    adapterDetailTruncated = false
    adapterModelsTruncated = false
    catalogRoutes = catalogRoutesDefault
    catalogRoutesTruncated = false
    catalogNoPaging = false
    adapterListRows = (): Array<Record<string, unknown>> => [
      {
        slug: "claude-code",
        name: "Claude Code",
        protocol: "acp",
        version: "1.0.0",
        models: ["claude-opus-4-8"],
        modes: [{ id: "subscription", status: "active" }],
        modelDetails: [{ id: "claude-opus-4-8", provider: "anthropic", mode: "subscription" }],
        status: "ready",
        hint: "anthropic · ACP · resumable",
      },
    ]
  })

  // Mutable fake-daemon state for adapter_list scenarios (see the
  // adapter_list branch of the mock above).
  let adapterListRows = (): Array<Record<string, unknown>> => [
    {
      slug: "claude-code",
      name: "Claude Code",
      protocol: "acp",
      version: "1.0.0",
      models: ["claude-opus-4-8"],
      modes: [{ id: "subscription", status: "active" }],
      modelDetails: [{ id: "claude-opus-4-8", provider: "anthropic", mode: "subscription" }],
      status: "ready",
      hint: "anthropic · ACP · resumable",
    },
  ]
  let adapterListTruncated = false
  /** Send the over-cap marker the way current daemons do: an ERROR result
   *  (capResult, to-mcp-tool.ts). Off = the successful form older daemons sent. */
  let markerAsError = false
  const markerEnvelope = (totalBytes: number, hint: string) => ({
    status: 200,
    body: {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ truncated: true, totalBytes, hint }) }],
        ...(markerAsError ? { isError: true } : {}),
      },
    },
  })
  let adapterListNoPaging = false
  let adapterDetailTruncated = false
  let adapterModelsTruncated = false

  /** One fake catalog row per route (full CatalogRoute fields).
   *  `adapterArg` mirrors the daemon's adapter grounding: the unscoped
   *  catalog unions EVERY adapter's auth surface, so claude-sdk's route
   *  carries moonshot-api there; the per-adapter slice drops it. */
  const catalogRoutesDefault = (adapterArg?: string): Array<Record<string, unknown>> => {
    const unionRow = {
      vendor: "anthropic",
      product: "claude-opus-4-8",
      route: "anthropic",
      ref: "anthropic/claude-opus-4-8",
      baseUrl: null,
      pricing: { inPer1M: 15, outPer1M: 75 },
      runnable: true,
      eligibleProfiles: ["claude-subs", "moonshot-api"],
      adapterModes: [],
      adapters: ["claude-code", "claude-sdk", "mastracode"],
      curated: true,
      multiModel: false,
    }
    if (adapterArg === "claude-sdk") {
      return [{ ...unionRow, eligibleProfiles: ["claude-subs", "anthropic-dev"] }]
    }
    return [unionRow]
  }
  let catalogRoutes = catalogRoutesDefault
  let catalogRoutesTruncated = false
  let catalogNoPaging = false

  function client(tokenPath = ""): DaemonClient {
    return new DaemonClient({ daemonUrl: daemon.url, tokenPath, pollIntervalMs: 5000 })
  }

  it("strips a trailing slash from the daemon URL", () => {
    const c = new DaemonClient({ daemonUrl: `${daemon.url}/`, tokenPath: "", pollIntervalMs: 5000 })
    expect(c.url).toBe(daemon.url)
  })

  it("GET /health returns the typed health object", async () => {
    const health = await client().health()
    expect(health.status).toBe("ok")
    expect(health.workspace).toBe("/ws")
  })

  it("GET /sessions unwraps the { sessions } envelope", async () => {
    const sessions = await client().listSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.id).toBe("s1")
  })

  it("GET /sessions/summaries returns paginated summaries + total", async () => {
    const result = await client().listSessionSummaries({ includeArchived: true, lane: "auto", limit: 25, offset: 5 })
    expect(result.summaries).toHaveLength(1)
    expect(result.summaries[0]?.id).toBe("s1")
    expect(result.total).toBe(1)
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/sessions/summaries?includeArchived=true&lane=auto&limit=25&offset=5")
  })

  it("GET /sessions/:id returns a single descriptor", async () => {
    const s = await client().getSession("s1")
    expect(s.id).toBe("s1")
  })

  it("GET /devices unwraps the { devices } envelope", async () => {
    const devices = await client().listDevices()
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({ fingerprint: "fp-1", role: "client", online: true })
  })

  it("GET /devices/:id/sessions unwraps the { sessions } envelope for a forwarded host", async () => {
    const { sessions, stale } = await client().getDeviceSessions("host-1")
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.id).toBe("s1")
    expect(stale).toBeUndefined()
  })

  it("GET /devices/:id/sessions surfaces stale + capturedAt when the host is offline", async () => {
    const { sessions, stale, capturedAt } = await client().getDeviceSessions("host-2")
    expect(sessions).toHaveLength(1)
    expect(stale).toBe(true)
    expect(capturedAt).toBe("2026-01-01T00:00:00.000Z")
  })

  it("GET /devices/:id/sessions/:sessionId/output returns the forwarded output tail", async () => {
    const output = await client().getDeviceSessionOutput("host-1", "s1")
    expect(output).toEqual({ sessionId: "s1", status: "running", lines: ["hello"] })
  })

  it("PATCH /devices/:fingerprint renames a device", async () => {
    const result = await client().renameDevice("fp-1", "New Name")
    expect(result).toEqual({ ok: true, target: "fp-1", name: "New Name" })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("PATCH")
    expect(last.body).toEqual({ name: "New Name" })
  })

  it("DELETE /devices/:fingerprint revokes a device", async () => {
    const result = await client().revokeDevice("fp-1")
    expect(result).toEqual({ ok: true, revoked: "fp-1" })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("DELETE")
  })

  it("POST /sessions/agent sends the spawn body and returns 201 descriptor", async () => {
    const s = await client().spawnAgent({ adapter: "claude-code", prompt: "hi" })
    expect(s.id).toBe("s2")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("POST")
    expect(last.url).toBe("/sessions/agent")
    expect(last.body).toMatchObject({ adapter: "claude-code", prompt: "hi" })
  })

  it("POST /sessions/terminal sends the spawn body and returns 201 descriptor", async () => {
    const s = await client().spawnTerminal({ argv: ["claude", "--resume", "X"], cwd: "/ws" })
    expect(s.id).toBe("t1")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("POST")
    expect(last.url).toBe("/sessions/terminal")
    expect(last.body).toMatchObject({ argv: ["claude", "--resume", "X"], cwd: "/ws" })
  })

  it("POST /sessions/:id/prompt?wait=false maps to fire-and-forget", async () => {
    await client().prompt("s1", "hello", { wait: false })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/sessions/s1/prompt?wait=false")
    expect(last.body).toMatchObject({ prompt: "hello" })
  })

  it("POST /sessions/:id/prompt?wait=true (default) maps to blocking", async () => {
    await client().prompt("s1", "hello")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/sessions/s1/prompt?wait=true")
  })

  it("prompt interrupt:true is sent in the body", async () => {
    await client().prompt("s1", "go", { interrupt: true })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.body).toMatchObject({ prompt: "go", interrupt: true })
  })

  it("prompt queue:true and force:true are sent in the body", async () => {
    await client().prompt("s1", "go", { queue: true, force: true })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.body).toMatchObject({ prompt: "go", queue: true, force: true })
  })

  it("prompt omits queue/force from the body when not set — no accidental FIFO opt-in", async () => {
    await client().prompt("s1", "go")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.body).toEqual({ prompt: "go" })
  })

  it("DELETE /sessions/:id/queue/:queueId cancels a queued item", async () => {
    const res = await client().removeQueuedPrompt("s1", "q_abc")
    expect(res).toEqual({ ok: true, id: "s1", queueId: "q_abc", removed: true })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("DELETE")
    expect(last.url).toBe("/sessions/s1/queue/q_abc")
  })

  it("POST /sessions/:id/kill returns { ok, sessionId }", async () => {
    const res = await client().kill("s1")
    expect(res).toEqual({ ok: true, sessionId: "s1" })
  })

  it("POST /sessions/:id/pin sends { pinned } and returns { ok, sessionId, pinned }", async () => {
    const res = await client().setPinned("s1", true)
    expect(res).toEqual({ ok: true, sessionId: "s1", pinned: true })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url.split("?")[0]).toBe("/sessions/s1/pin")
    expect(last.body).toEqual({ pinned: true })

    const unpin = await client().setPinned("s1", false)
    expect(unpin).toEqual({ ok: true, sessionId: "s1", pinned: false })
  })

  it("POST /sessions/:id/interrupt returns { ok, id, wasBusy }", async () => {
    const res = await client().interrupt("s1")
    expect(res).toEqual({ ok: true, id: "s1", wasBusy: true })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("POST")
    expect(last.url).toBe("/sessions/s1/interrupt")
  })

  it("POST /sessions/:id/model sends the model body and returns the structured result", async () => {
    const res = await client().setSessionModel("s1", "opus-5")
    expect(res).toEqual({ ok: true, id: "s1", applied: true, model: "opus-5" })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("POST")
    expect(last.url).toBe("/sessions/s1/model")
    expect(last.body).toEqual({ model: "opus-5" })
  })

  it("POST /sessions/:id/effort sends the effort body and returns the structured result", async () => {
    const res = await client().setSessionEffort("s1", "high")
    expect(res).toEqual({ ok: true, id: "s1", applied: true, effort: "high" })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/sessions/s1/effort")
    expect(last.body).toEqual({ effort: "high" })
  })

  it("POST /sessions/:id/posture surfaces a clean {applied:false, reason} reject without throwing", async () => {
    const res = await client().setSessionPosture("s1", "plan")
    expect(res.applied).toBe(false)
    expect(res.reason).toBe("requires-restart")
  })

  it("POST /sessions/:id/restart carries overrides and returns the NEW descriptor + resumeVia", async () => {
    const res = await client().restartSessionWithOverride("s1", { access: { profileRef: "claude-subs" } })
    expect(res.id).toBe("s2") // rebind target — a fresh session id
    expect(res.resumedFrom).toBe("s1")
    expect(res.resumeVia).toBe("resumed via ACP")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/sessions/s1/restart")
    expect(last.body).toEqual({ access: { profileRef: "claude-subs" } })
  })

  it("restart-with-override THROWS on a rejected override — never a silent blank session", async () => {
    await expect(
      client().restartSessionWithOverride("ghostwallet", { access: { profileRef: "nope" } }),
    ).rejects.toThrow(/400/)
  })

  it("throws on a non-2xx response", async () => {
    await expect(client().getSession("ghost")).rejects.toThrow(/404/)
  })

  it("listPermissions() unwraps the { permissions } envelope", async () => {
    const perms = await client().listPermissions()
    expect(perms).toEqual([])
  })

  it("listPermissions(sessionId) appends the sessionId query", async () => {
    await client().listPermissions("s1")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/permissions?sessionId=s1")
  })

  it("respondPermission posts the decision body to /permissions/:id", async () => {
    // The mock returns 404 for unknown permission ids — patch it inline.
    daemon.server.removeAllListeners("request")
    daemon.server.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, id: "p1", sessionId: "s1", decision: "approve" }))
    })
    const res = await client().respondPermission("p1", { decision: "approve", scope: "always" })
    expect(res.ok).toBe(true)
    expect(res.decision).toBe("approve")
  })

  it("mcpCall posts a JSON-RPC tools/call envelope to /mcp", async () => {
    const result = await client().mcpCall<{ adapters: Array<{ slug: string }> }>("adapter_list")
    expect(result.adapters?.[0]?.slug).toBe("claude-code")
    const last = daemon.requests[daemon.requests.length - 1]!
    // Path is /mcp; the client announces its source channel via ?origin=
    // (#session-visibility) so a spawn it makes is stamped origin=vscode.
    expect(last.url?.split("?")[0]).toBe("/mcp")
    expect(last.url).toContain("origin=vscode")
    expect(last.body).toMatchObject({ jsonrpc: "2.0", method: "tools/call", params: { name: "adapter_list" } })
  })

  it("getSessionEvents returns the typed events page", async () => {
    const page = await client().getSessionEvents("s1")
    expect(page.sessionId).toBe("s1")
    expect(page.events.map(e => e.kind)).toEqual(["user-prompt", "turn-end"])
    expect(page.nextSeq).toBe(2)
    expect(page.complete).toBe(true)
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/sessions/s1/events")
  })

  it("getSessionEvents forwards since/limit as query params", async () => {
    await client().getSessionEvents("s1", { since: 3, limit: 50 })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/sessions/s1/events?since=3&limit=50")
  })

  it("getSessionEvents throws NoTranscriptError on a 404 no_transcript", async () => {
    await expect(client().getSessionEvents("terminal1")).rejects.toBeInstanceOf(NoTranscriptError)
  })

  it("renameSession PATCHes /sessions/:id with the { title?, label? } patch and returns the descriptor", async () => {
    const desc = await client().renameSession("s1", { label: "My Session" })
    expect(desc.label).toBe("My Session")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("PATCH")
    expect(last.url).toBe("/sessions/s1")
    expect(last.body).toEqual({ label: "My Session" })
  })

  it("renameSession forwards an explicit null to clear a field", async () => {
    await client().renameSession("s1", { label: null })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("PATCH")
    expect(last.body).toEqual({ label: null })
  })

  it("POST /workspaces sends { path, slug, label } and returns the updated WorkspacesConfig", async () => {
    const config = await client().addWorkspace("/Code/new-project", { slug: "np", label: "New Project" })
    expect(config.workspaces).toEqual([
      { slug: "np", path: "/Code/new-project", addedAt: "t", updatedAt: "t", label: "New Project" },
    ])
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("POST")
    expect(last.url).toBe("/workspaces")
    expect(last.body).toEqual({ path: "/Code/new-project", slug: "np", label: "New Project" })
  })


  it("sessionEventsPoll unwraps { events, nextCursor }", async () => {
    const result = await client().sessionEventsPoll(0)
    expect(result.nextCursor).toBe(7)
    expect(result.events).toEqual([])
  })

  it("listAdapters() requests COMPACT rows (no full) and keeps slug/name/version/protocol/installed/modelCount", async () => {
    const adapters = await client().listAdapters()
    const last = daemon.requests[daemon.requests.length - 1]!
    const args = (last.body as { params: { arguments: Record<string, unknown> } }).params.arguments
    expect(args).not.toHaveProperty("full")
    expect(args).toMatchObject({ limit: 50 })
    expect(adapters[0]).toMatchObject({
      slug: "claude-code",
      name: "Claude Code",
      version: "1.0.0",
      protocol: "acp",
      installed: true,
      modelCount: 1,
    })
    // Models are not part of a compact row.
    expect(adapters[0]?.models).toBeUndefined()
    expect(adapters[0]?.modelDetails).toBeUndefined()
  })

  it("listAdapters() page-walks the compact rows with limit/cursor and reassembles every adapter", async () => {
    const all = Array.from({ length: 60 }, (_, i) => ({
      slug: `adapter-${i}`,
      name: `Adapter ${i}`,
      protocol: "acp",
      version: "1.0.0",
      status: "ready",
      models: [`model-${i}`],
    }))
    adapterListRows = () => all
    const adapters = await client().listAdapters()
    expect(adapters).toHaveLength(60)
    expect(adapters.map(a => a.slug).at(-1)).toBe("adapter-59")
    const pageCalls = daemon.requests.filter(r => (r.body as { params?: { name?: string } })?.params?.name === "adapter_list")
    expect(pageCalls.length).toBe(2)
    expect((pageCalls[0]!.body as { params: { arguments: Record<string, unknown> } }).params.arguments).toMatchObject({ limit: 50 })
    expect((pageCalls[0]!.body as { params: { arguments: Record<string, unknown> } }).params.arguments).not.toHaveProperty("full")
    expect((pageCalls[1]!.body as { params: { arguments: Record<string, unknown> } }).params.arguments.cursor).toBeTruthy()
  })

  it("listAdapters() THROWS on a truncated stub — never resolves to an empty list", async () => {
    adapterListTruncated = true
    await expect(client().listAdapters()).rejects.toThrow(/truncated.*325984 bytes/)
    // The regression this pins: the old code returned `result.adapters ?? []`
    // for exactly this payload, so callers read a truncated response as
    // « 0 installed » / « adapter no longer installed ».
  })

  it("listAdapters() throws McpResultTruncatedError when the marker arrives as an error result", async () => {
    adapterListTruncated = true
    markerAsError = true
    const err = await client().listAdapters().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(McpResultTruncatedError)
    expect((err as Error).message).toMatch(/adapter_list.*truncated.*325984 bytes/)
  })

  it("getAdapter() still falls back to paged models when the full row's marker arrives as an error result", async () => {
    adapterDetailTruncated = true
    markerAsError = true
    adapterListRows = () => [
      {
        slug: "opencode",
        name: "OpenCode",
        protocol: "acp",
        version: "1.0.0",
        models: ["openrouter/a", "openrouter/b"],
        modelDetails: [
          { id: "openrouter/a", provider: "openrouter" },
          { id: "openrouter/b", provider: "openrouter" },
        ],
        modes: [{ id: "subscription", status: "active" }],
        status: "ready",
      },
    ]
    const adapter = await client().getAdapter("opencode")
    expect(adapter?.models).toEqual(["openrouter/a", "openrouter/b"])
  })

  it("catalogModels() throws McpResultTruncatedError when the marker arrives as an error result", async () => {
    catalogRoutesTruncated = true
    markerAsError = true
    await expect(client().catalogModels()).rejects.toBeInstanceOf(McpResultTruncatedError)
  })

  it("listAdapters() falls back to the single unpaged call on a daemon without limit/cursor", async () => {
    adapterListNoPaging = true
    const adapters = await client().listAdapters()
    expect(adapters[0]?.slug).toBe("claude-code")
    expect(adapters[0]?.installed).toBe(true)
    expect(adapters[0]?.models).toBeUndefined()
  })

  it("getAdapter() requests the detail of ONE adapter via the adapter filter", async () => {
    const adapter = await client().getAdapter("claude-code")
    expect(adapter?.slug).toBe("claude-code")
    expect(adapter?.modelDetails?.[0]?.provider).toBe("anthropic")
    expect(adapter?.modes).toEqual([{ id: "subscription", status: "active" }])
    expect(adapter?.status).toBe("ready")
    const last = daemon.requests[daemon.requests.length - 1]!
    const args = (last.body as { params: { arguments: Record<string, unknown> } }).params.arguments
    expect(args).toMatchObject({ adapter: "claude-code", full: true, limit: 25 })
  })

  it("getAdapter() pages the models when ONE adapter's full detail still exceeds the cap", async () => {
    adapterDetailTruncated = true
    adapterListRows = () => [
      {
        slug: "opencode",
        name: "OpenCode",
        protocol: "acp",
        version: "1.0.0",
        models: ["openrouter/a", "openrouter/b"],
        modelDetails: [
          { id: "openrouter/a", provider: "openrouter" },
          { id: "openrouter/b", provider: "openrouter" },
        ],
        modes: [{ id: "subscription", status: "active" }],
        status: "ready",
        routeSelection: "derived-from-model",
      },
    ]
    const adapter = await client().getAdapter("opencode")
    expect(adapter?.slug).toBe("opencode")
    expect(adapter?.models).toEqual(["openrouter/a", "openrouter/b"])
    expect(adapter?.modelDetails).toHaveLength(2)
    expect(adapter?.routeSelection).toBe("derived-from-model")
    const names = daemon.requests.map(r => (r.body as { params?: { name?: string } })?.params?.name)
    expect(names).toContain("adapter_models")
  })

  it("adapter_list's paginated branch honors a `fields` allowlist", async () => {
    adapterListRows = () => [
      {
        slug: "a1",
        name: "A1",
        protocol: "acp",
        version: "1.0.0",
        status: "available",
        hint: "h1",
        modes: [{ id: "subscription", status: "active" }],
        models: ["m1"],
        provider: "anthropic",
      },
    ]
    // Compact base projection, narrowed by `fields` (getAdapterPaged's
    // meta-only probe does exactly this).
    const page = await client().mcpCall<{ items?: Array<Record<string, unknown>>; total: number }>(
      "adapter_list",
      { limit: 10, fields: ["name", "hint"] },
    )
    expect(page.items?.[0]).toEqual({ slug: "a1", name: "A1", hint: "h1" })
    // Full rows narrowed by `fields`: non-allowlisted keys are dropped and
    // `"slug"` never disappears.
    const fullPage = await client().mcpCall<{ items?: Array<Record<string, unknown>> }>(
      "adapter_list",
      { limit: 10, full: true, fields: ["provider"] },
    )
    expect(fullPage.items?.[0]).toEqual({ slug: "a1", provider: "anthropic" })
  })

  it("listAdapterModels() pages one adapter's models and THROWS on a truncated stub", async () => {
    const models = await client().listAdapterModels("claude-code")
    expect(models).toEqual([{ id: "claude-opus-4-8", provider: "anthropic", mode: "subscription" }])
    adapterModelsTruncated = true
    await expect(client().listAdapterModels("claude-code")).rejects.toThrow(/truncated.*120000 bytes/)
  })

  it("listAdapterModels() RETHROWS a tool-level 'was not found' without falling back to the full walk", async () => {    const before = daemon.requests.filter(r => (r.body as { params?: { name?: string } })?.params?.name === "adapter_list")
    await expect(client().listAdapterModels("ghost-adapter")).rejects.toThrow(/ghost-adapter.*was not found/)
    const after = daemon.requests.filter(r => (r.body as { params?: { name?: string } })?.params?.name === "adapter_list")
    // The regression this pins: the old /not found/i match read the tool's
    // own unknown-slug message as "an old daemon without adapter_models"
    // and re-walked the whole listing (returning [] — never even an error).
    expect(after.length).toBe(before.length)
  })

  it("normalizeCompactAdapter keeps a modern compact row's exact status (no available→ready collapse)", async () => {
    // A full row or a CURRENT compact row already carries `status`…
    expect(
      normalizeCompactAdapter({
        slug: "a",
        installed: true,
        status: "available",
        hint: "no billing credential configured",
      } as AdapterInfo),
    ).toEqual({
      slug: "a",
      installed: true,
      status: "available",
      hint: "no billing credential configured",
    })
    // …while a LEGACY compact row (no status) still derives one.
    expect(normalizeCompactAdapter({ slug: "b", installed: true } as AdapterInfo)).toEqual({
      slug: "b",
      installed: true,
      status: "ready",
    })
    expect(normalizeCompactAdapter({ slug: "c", installed: false } as AdapterInfo)).toEqual({
      slug: "c",
      installed: false,
      status: "supported",
    })
    // …and a full row is returned untouched.
    const full = { slug: "d", status: "unresolvable" } as AdapterInfo
    expect(normalizeCompactAdapter(full)).toBe(full)
  })

  it("compact adapter_list rows now carry status/hint/modes, so the Harnesses tree renders from them directly", async () => {
    adapterListRows = () => [
      {
        slug: "claude-code",
        name: "Claude Code",
        protocol: "acp",
        version: "1.0.0",
        models: ["claude-opus-4-8"],
        // Installed, setup/auth pending — the exact status + remediation
        // hint the tree row renders as its description, plus a mode the
        // tooltip lists.
        modes: [{ id: "subscription", status: "active" }],
        status: "available",
        hint: "no billing credential configured — run claude setup-token",
      },
      {
        slug: "catalog-adapter",
        name: "Catalog Adapter",
        protocol: "acp",
        version: "2.0.0",
        modes: [],
        status: "supported",
      },
    ]
    const compact = await client().listAdapters()
    const claude = compact[0]
    expect(claude?.status).toBe("available")
    expect(claude?.hint).toContain("billing credential")
    expect(claude?.modes?.map(m => m.id)).toEqual(["subscription"])
    // The tree's pure render/sort path over COMPACT rows (no per-adapter
    // getAdapter round-trip): ready/available sort ahead of supported, the
    // hint is the description (no blank), the row is installable, and the
    // tooltip shows modes.
    const sorted = sortAdapters(compact)
    expect(sorted[0]?.slug).toBe("claude-code")
    expect(harnessDescription(claude as AdapterInfo)).toBe(
      "no billing credential configured — run claude setup-token",
    )
    expect(harnessContextValue(claude as AdapterInfo)).toBe("harness-installable")
    expect(harnessTooltip(claude as AdapterInfo)).toContain("**Modes:** subscription")
  })

  it("listApps() routes through mcpCall app_list", async () => {
    const apps = await client().listApps()
    expect(apps).toHaveLength(1)
    expect(apps[0]?.appId).toBe("mail-triage")
    expect(apps[0]?.ui?.title).toBe("Mail Triage")
  })

  it("listApps() requests { full: true } and keeps the FULL-shaped record (ui, dir, ref paths)", async () => {
    const apps = await client().listApps()
    const last = daemon.requests[daemon.requests.length - 1]!
    const args = (last.body as { params: { arguments: Record<string, unknown> } }).params.arguments
    expect(args).toEqual({ full: true, limit: APP_LIST_PAGE_SIZE })
    expect(apps[0]?.dir).toBe("/apps/mail")
    expect(apps[0]?.agents).toEqual([{ id: "triage", path: "/apps/mail/.agentproto/AGENT.md" }])
    expect(apps[0]?.workflows).toEqual([{ id: "ship", path: "/apps/mail/.agentproto/WORKFLOW.md" }])
    expect(apps[0]?.ui?.title).toBe("Mail Triage")
  })

  it("appCatalog() routes through mcpCall app_catalog and keeps each entry's category", async () => {
    const entries = await client().appCatalog()
    expect(entries.map(e => [e.appId, e.category])).toEqual([
      ["mail-triage", "app"],
      ["code-team", "team"],
    ])
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.body).toMatchObject({ method: "tools/call", params: { name: "app_catalog" } })
  })

  it("runWorkflowFile() posts workflow_run_file with path/cwd/input and returns the run ack", async () => {
    const run = await client().runWorkflowFile({
      path: "/apps/code-team/.agentproto/workflows/deliver-change/WORKFLOW.md",
      cwd: "/apps/code-team",
      input: { topic: "x" },
    })
    expect(run).toMatchObject({ runId: "run_42", status: "running" })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.body).toMatchObject({
      method: "tools/call",
      params: {
        name: "workflow_run_file",
        arguments: {
          path: "/apps/code-team/.agentproto/workflows/deliver-change/WORKFLOW.md",
          cwd: "/apps/code-team",
          input: { topic: "x" },
        },
      },
    })
  })

  it("runWorkflowFile() omits cwd/input when not given, and throws on an isError result", async () => {
    await client().runWorkflowFile({ path: "/apps/x/WORKFLOW.md" })
    const last = daemon.requests[daemon.requests.length - 1]!
    const args = (last.body as { params: { arguments: Record<string, unknown> } }).params.arguments
    expect(Object.keys(args)).toEqual(["path"])

    await expect(client().runWorkflowFile({ path: "/apps/missing/WORKFLOW.md" })).rejects.toThrow(
      /workflow file not found/,
    )
  })

  it("appToolCall() posts app_tool_call with appId/tool/args", async () => {
    const result = await client().appToolCall("mail-triage", "mail_list", { folder: "inbox" })
    expect(result).toEqual({
      echoed: { appId: "mail-triage", tool: "mail_list", args: { folder: "inbox" } },
    })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.body).toMatchObject({ method: "tools/call", params: { name: "app_tool_call" } })
  })

  it("readResource posts a JSON-RPC resources/read envelope and returns the first contents text", async () => {
    const html = await client().readResource("ui://app_ui_mail_triage/view")
    expect(html).toBe("<html><body>panel</body></html>")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url?.split("?")[0]).toBe("/mcp")
    expect(last.body).toMatchObject({
      jsonrpc: "2.0",
      method: "resources/read",
      params: { uri: "ui://app_ui_mail_triage/view" },
    })
  })

  it("readResource throws on a JSON-RPC error envelope", async () => {
    await expect(client().readResource("ui://app_ui_ghost/view")).rejects.toThrow(/resource not found/)
  })

  it("harnessCapabilities() routes through mcpCall harness_capabilities", async () => {
    const caps = await client().harnessCapabilities("claude-code")
    expect(caps).toHaveLength(1)
    expect(caps[0]?.adapter).toBe("claude-code")
    expect(caps[0]?.models?.defaultModel).toBe("claude-sonnet-5")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect((last.body as { params: { arguments: unknown } }).params.arguments).toMatchObject({ adapter: "claude-code" })
  })

  it("harnessCapabilities() omits adapter filter when not provided", async () => {
    await client().harnessCapabilities()
    const last = daemon.requests[daemon.requests.length - 1]!
    expect((last.body as { params: { arguments: unknown } }).params.arguments).toEqual({})
  })

  it("catalogModels() pages FULL rows (full:true + limit/cursor) and renests the flat {items:[...]} pages", async () => {
    // Three DISTINCT profile-carrying rows plus a filler of identical
    // trivial rows so the 3+ profiles sit on DIFFERENT pages of the
    // limit=50 walk: eligibleProfiles must survive across EVERY page.
    catalogRoutes = () => {
      const filler = [];
      for (let i = 0; i < 118; i++) {
        filler.push({ vendor: `v${i}`, product: `p${i}`, route: `r${i}`, ref: `v${i}/p${i}`, baseUrl: null, pricing: null, runnable: true, eligibleProfiles: [], adapterModes: [], adapters: ["claude-code"], curated: false, multiModel: false })
      }
      return [
        ...filler,
        { vendor: "anthropic", product: "claude-opus-4-8", route: "anthropic", ref: "anthropic/claude-opus-4-8", baseUrl: null, pricing: { inPer1M: 15, outPer1M: 75 }, runnable: true, eligibleProfiles: ["claude-subs"], adapterModes: [], adapters: ["claude-code"], curated: true, multiModel: false },
        { vendor: "anthropic", product: "claude-opus-4-8", route: "anthropic-api", ref: "anthropic/claude-opus-4-8", baseUrl: "https://api.anthropic.com", pricing: { inPer1M: 15, outPer1M: 75 }, runnable: true, eligibleProfiles: ["anthropic-dev", "claude-subs"], adapterModes: [], adapters: ["claude-code", "opencode"], curated: true, multiModel: false },
        { vendor: "opencode", product: "grok-4.5", route: "opencode-zen", ref: "xai/grok-4.5@opencode-zen", baseUrl: "https://api.zen", pricing: null, runnable: true, eligibleProfiles: ["example-zen-ws00", "example-zen-ws02"], adapterModes: ["opencode-zen"], adapters: ["opencode"], curated: true, multiModel: false },
      ]
    }
    const catalog = await client().catalogModels()

    // 120 rows page-walk in 3 requests at limit 50 — a paging walk, not one
    // giant result and not a second unpaged fallback. EligibleProfiles must
    // survive across EVERY page (the multi-profile wallet pickers read it on
    // each row; the last page is where the user will usually look).
    const catalogCalls = daemon.requests.filter(r => (r.body as { params?: { name?: string } })?.params?.name === "catalog_models")
    expect(catalogCalls).toHaveLength(3)
    for (const call of catalogCalls) {
      expect((call.body as { params: { arguments: Record<string, unknown> } }).params.arguments)
        .toMatchObject({ full: true, limit: 50 })
    }

    // Both anthropic wallets renested on their routes — the launch picker
    // can now offer either (bug a).
    const opus = catalog.vendors.find(v => v.vendor === "anthropic")?.products.flatMap(p => p.routes)
    expect(opus?.find(r => r.route === "anthropic-api")?.eligibleProfiles)
      .toEqual(["anthropic-dev", "claude-subs"])
    // And the zen profiles on the paged opencode row (bug a, second wallet).
    const zen = catalog.vendors.find(v => v.vendor === "opencode")?.products.flatMap(p => p.routes)
    expect(zen?.find(r => r.route === "opencode-zen")?.eligibleProfiles)
      .toEqual(["example-zen-ws00", "example-zen-ws02"])
  })

  it("catalogModels() THROWS on a truncated paged response (never silently renests to an empty catalog)", async () => {
    catalogRoutesTruncated = true
    await expect(client().catalogModels()).rejects.toThrow(/catalog_models.*truncated/)
  })

  it("catalogModels() falls back to one unpaged { full: true } call on a daemon without the paging params", async () => {
    catalogNoPaging = true
    const catalog = await client().catalogModels()
    const catalogCalls = daemon.requests.filter(r => (r.body as { params?: { name?: string } })?.params?.name === "catalog_models")
    // The paged walk is refused once, the legacy unpaged full call follows.
    expect(catalogCalls).toHaveLength(2)
    const args = catalogCalls[1] !== undefined
      ? (catalogCalls[1].body as { params: { arguments: Record<string, unknown> } }).params.arguments
      : undefined
    expect(args).toEqual({ full: true })
    expect(catalog.vendors[0]?.products[0]?.routes[0]?.eligibleProfiles).toEqual(["claude-subs", "moonshot-api"])
  })

  // The reported repro: launching claude-sdk 400'd with
  // "profile moonshot-api (moonshot/api-key) is not eligible for adapter
  // claude-sdk on route anthropic". The unscoped catalog row unions every
  // curating adapter's wallets — the client MUST ask scoped to ONE adapter
  // so eligibleProfiles carry the daemon's per-adapter grounding and the
  // pickers never offer (or silently attach) an ineligible wallet.
  it("catalogModels(adapter) grounds eligibleProfiles per adapter — moonshot-api is never offered for claude-sdk (repro)", async () => {
    const catalog = await client().catalogModels("claude-sdk")
    const catalogCalls = daemon.requests.filter(r => (r.body as { params?: { name?: string } })?.params?.name === "catalog_models")
    const args = (catalogCalls[0]!.body as { params: { arguments: Record<string, unknown> } }).params.arguments
    expect(args).toMatchObject({ adapter: "claude-sdk", full: true, limit: 50 })

    const route = catalog.vendors
      .find(v => v.vendor === "anthropic")
      ?.products.flatMap(p => p.routes)
      .find(r => r.route === "anthropic")
    const eligible = route?.eligibleProfiles ?? []
    expect(eligible).not.toContain("moonshot-api")
    expect(eligible).toEqual(["claude-subs", "anthropic-dev"])
    // The attached-wallet decision the launch wizard drives: one-sole-profile
    // attach can only ever bind an ELIGIBLE wallet now (classify attach/pick),
    // and several eligible wallets still open the wallet picker.
    const choice = classifyProfileChoice(eligible, route?.runnable)
    expect(choice).toEqual({ kind: "pick", options: ["claude-subs", "anthropic-dev"] })
  })

  it("catalogModels() carries route/adapters/eligibleProfiles so the spawn + change-wallet pickers classify wallets (bugs a+b)", async () => {
    // The regression scenario: daemon-side COMPACT rows that lack the ids
    // renest to routes whose eligibleProfiles are empty → the launch wallet
    // prompt fell through to "daemon default" and the access chip offered
    // only "+ add profile". The FULL paged rows must renest with the ids so
    // the pickers' resolvers see every wallet.
    catalogRoutes = () => [
      { vendor: "anthropic", product: "claude-opus-4-8", route: "anthropic", ref: "anthropic/claude-opus-4-8", baseUrl: null, pricing: null, runnable: true, eligibleProfiles: ["anthropic-dev", "claude-subs"], adapterModes: [], adapters: ["claude-code"], curated: true, multiModel: false },
    ]
    const catalog = await client().catalogModels()
    const route = catalog.vendors[0]?.products[0]?.routes[0]
    // (a) launch flow — mapHarnessCatalogModelItems rows carry the route and
    // the built-in pick logic sees several eligible wallets (not "default").
    const choice = classifyProfileChoice(route?.eligibleProfiles, route?.runnable)
    expect(choice).toEqual({ kind: "pick", options: ["anthropic-dev", "claude-subs"] })
    // (b) change-wallet flow — resolveAccessRows over the CURRENT route (the
    // sessionConfig resolver reads the renested catalog the same way) offers
    // every eligible profile alongside "+ add profile" (value undefined).
    const access = resolveAccessRows({
      currentRoute: {
        value: "anthropic",
        label: "anthropic",
        baseUrl: null,
        runnable: true,
        curated: true,
        eligibleProfiles: ["anthropic-dev", "claude-subs"],
      },
      profiles: [],
    })
    expect(access.rows.map(row => row.value)).toEqual(["anthropic-dev", "claude-subs", undefined])
  })

  it("listProviderPresets() routes through mcpCall list_provider_presets", async () => {
    const presets = await client().listProviderPresets()
    expect(presets[0]?.slug).toBe("moonshot")
    expect(presets[0]?.info?.keyEnv).toBe("MOONSHOT_API_KEY")
  })

  it("llmEndpointListLinks() routes through mcpCall llm_endpoint_list_links", async () => {
    const result = await client().llmEndpointListLinks()
    expect(result.links).toEqual({ anthropic: "claude-subs" })
    expect(result.upstreams[0]?.eligible[0]?.id).toBe("claude-subs")
  })

  it("llmEndpointSetUpstreamLink() sends provider + profileId and returns the restart signal", async () => {
    const result = await client().llmEndpointSetUpstreamLink("anthropic", "claude-subs")
    expect(result).toMatchObject({ ok: true, provider: "anthropic", profileId: "claude-subs", restartRequired: true })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect((last.body as { params: { arguments: unknown } }).params.arguments).toMatchObject({
      provider: "anthropic",
      profileId: "claude-subs",
    })
  })

  it("llmEndpointSetUpstreamLink(null) clears a link", async () => {
    const result = await client().llmEndpointSetUpstreamLink("anthropic", null)
    expect(result.profileId).toBeNull()
  })

  it("listUserPresets() returns the user's saved presets from GET /user-presets", async () => {
    const presets = await client().listUserPresets()
    expect(presets).toHaveLength(2)
    expect(presets[0]?.id).toBe("fast")
    expect(presets[0]?.label).toBe("Fast")
    expect(presets[0]?.model).toBe("claude-opus-4-8")
    expect(presets[0]?.effort).toBe("low")
    expect(presets[1]?.id).toBe("deep")
    expect(presets[1]?.label).toBe("Deep")
    expect(presets[1]?.effort).toBe("max")
  })

  it("listUserPresets() degrades to empty array when presets field is missing", async () => {
    daemon.server.removeAllListeners("request")
    daemon.server.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({}))
    })
    const presets = await client().listUserPresets()
    expect(presets).toEqual([])
  })

  it("loopback (no token file): requests are sent without an Authorization header", async () => {
    await client().health()
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.headers.authorization).toBeUndefined()
  })

  it("tokenPath override: reads the token and sends it as Bearer", async () => {
    const { writeFile, mkdir, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const dir = await mkdtemp(join(tmpdir(), "agentproto-vscode-test-"))
    const tokenFile = join(dir, "runtime.json")
    await writeFile(tokenFile, JSON.stringify({ token: "secret-token-123" }), "utf8")
    try {
      await client(tokenFile).health()
      const last = daemon.requests[daemon.requests.length - 1]!
      expect(last.headers.authorization).toBe("Bearer secret-token-123")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("authHeaders override: sends the configured headers instead of Bearer", async () => {
    const c = new DaemonClient({
      daemonUrl: daemon.url,
      tokenPath: "",
      pollIntervalMs: 5000,
      authHeaders: { Cookie: "_port_auth=box-token" },
    })
    await c.health()
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.headers.authorization).toBeUndefined()
    expect(last.headers.cookie).toBe("_port_auth=box-token")
  })

  it("authHeaders take precedence over a resolved bearer token", async () => {
    const { writeFile, mkdir, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const dir = await mkdtemp(join(tmpdir(), "agentproto-vscode-test-"))
    const tokenFile = join(dir, "runtime.json")
    await writeFile(tokenFile, JSON.stringify({ token: "secret-token-123" }), "utf8")
    try {
      const c = new DaemonClient({
        daemonUrl: daemon.url,
        tokenPath: tokenFile,
        pollIntervalMs: 5000,
        authHeaders: { Cookie: "_port_auth=box-token" },
      })
      await c.health()
      const last = daemon.requests[daemon.requests.length - 1]!
      expect(last.headers.authorization).toBeUndefined()
      expect(last.headers.cookie).toBe("_port_auth=box-token")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("mcpCall throws on an MCP-level error envelope", async () => {
    daemon.server.removeAllListeners("request")
    daemon.server.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad args" } }))
    })
    await expect(client().mcpCall("adapter_list")).rejects.toThrow(/bad args/)
  })

  it("listActivities() unwraps { activities } and forwards the filter as query params", async () => {
    const activities = await client().listActivities({
      sessionId: "s1",
      state: "pending",
      kind: "policy",
      source: "supervisor",
      includeTerminal: true,
    })
    expect(activities).toHaveLength(1)
    expect(activities[0]?.id).toBe("policy:plc_1")
    expect(activities[0]?.state).toBe("pending")
    if (activities[0]?.state === "pending") {
      expect(activities[0].waitingOn.kind).toBe("session-turn")
    }
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe(
      "/activities?sessionId=s1&state=pending&kind=policy&source=supervisor&includeTerminal=true",
    )
  })

  it("listTasks() unwraps { tasks }", async () => {
    const tasks = await client().listTasks()
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.taskId).toBe("task_1")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/tasks")
  })

  it("listTasks() forwards boardId/status/includeClosed as query params", async () => {
    await client().listTasks({ boardId: "ws:ws", status: "pending", includeClosed: true })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.url).toBe("/tasks?boardId=ws%3Aws&status=pending&includeClosed=true")
  })

  it("getTask() returns a single TaskRecord", async () => {
    const task = await client().getTask("task_1")
    expect(task.taskId).toBe("task_1")
    expect(task.status).toBe("pending")
  })

  it("getTask() throws a plain error (not TasksUnavailableError) on a genuinely missing task", async () => {
    const c = client()
    await expect(c.getTask("missing")).rejects.toThrow(/task_not_found/)
    await expect(c.getTask("missing")).rejects.not.toBeInstanceOf(TasksUnavailableError)
  })

  it("patchTask() returns { task, verifying:true } unflattened on the Tier-1 done path", async () => {
    const result = await client().patchTask("task_1", { rev: 0, status: "done" })
    expect(result).toEqual({
      task: expect.objectContaining({ taskId: "task_1", status: "done", rev: 1 }),
      verifying: true,
    })
  })

  it("patchTask() returns a plain { task } with no verifying flag on a Tier-0 write", async () => {
    const result = await client().patchTask("task_1", { rev: 0, status: "in_progress", note: "claiming" })
    expect(result).toEqual({
      task: expect.objectContaining({ status: "in_progress", rev: 1, meta: { note: "claiming" } }),
    })
    expect((result as { verifying?: boolean }).verifying).toBeUndefined()
  })

  it("patchTask() returns the { conflict, current } shape on a stale rev, not a thrown error", async () => {
    const result = await client().patchTask("task_1", { rev: 1, status: "done" })
    expect(result).toEqual({
      conflict: true,
      current: expect.objectContaining({ taskId: "task_1", rev: 3 }),
    })
  })

  it("patchTask() returns the bare { error } shape on a clean refusal, not a thrown error", async () => {
    const result = await client().patchTask("task_1", { rev: 2, status: "pending" })
    expect(result).toEqual({ error: expect.stringContaining("reopen") })
  })
})

describe.skipIf(!canBindLoopback)("DaemonClient — Activity/Task ledger not wired on the daemon", () => {
  let daemon: Awaited<ReturnType<typeof mockDaemon>>

  beforeEach(async () => {
    daemon = await mockDaemon(req => {
      if (req.url?.startsWith("/activities") && req.method === "GET") {
        return {
          status: 501,
          body: {
            error: "activities_not_configured",
            message:
              "GET /activities is not enabled — the daemon was started without an activity projector.",
          },
        }
      }
      // No /tasks handler at all — every route under it falls through to the
      // mock's default 404, standing in for a daemon booted without a task
      // ledger wired (the whole /tasks family 404s through the dispatcher's
      // generic fallthrough — there is no dedicated 501 the way /activities
      // has one).
      return { status: 404, body: { error: "not_found" } }
    })
  })

  afterEach(async () => {
    // Guard: if beforeEach failed (e.g. the mock daemon could not bind),
    // daemon is undefined — don't turn one root failure into a cascade.
    if (daemon) await new Promise<void>(resolve => daemon.server.close(() => resolve()))
  })

  function client(): DaemonClient {
    return new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
  }

  it("listActivities() raises ActivitiesUnavailableError on the 501, not a silent empty array", async () => {
    await expect(client().listActivities()).rejects.toBeInstanceOf(ActivitiesUnavailableError)
  })

  it("listTasks() raises TasksUnavailableError on the generic 404 fallthrough, not a silent empty array", async () => {
    await expect(client().listTasks()).rejects.toBeInstanceOf(TasksUnavailableError)
  })

  it("getTask() raises TasksUnavailableError on the generic 404 fallthrough", async () => {
    await expect(client().getTask("task_1")).rejects.toBeInstanceOf(TasksUnavailableError)
  })

  it("patchTask() raises TasksUnavailableError on the generic 404 fallthrough", async () => {
    await expect(
      client().patchTask("task_1", { rev: 0, status: "done" }),
    ).rejects.toBeInstanceOf(TasksUnavailableError)
  })
})

describe.skipIf(!canBindLoopback)("DaemonClient.addWorkspace — old daemon (no POST /workspaces route)", () => {
  let daemon: Awaited<ReturnType<typeof mockDaemon>>

  beforeEach(async () => {
    // No /workspaces handler at all — every route falls through to the
    // mock's default 404, standing in for a daemon that predates the
    // isomorphic workspace verbs (PR A).
    daemon = await mockDaemon(() => ({ status: 404, body: { error: "not_found" } }))
  })

  afterEach(async () => {
    // Guard: if beforeEach failed (e.g. the mock daemon could not bind),
    // daemon is undefined — don't turn one root failure into a cascade.
    if (daemon) await new Promise<void>(resolve => daemon.server.close(() => resolve()))
  })

  it("raises WorkspacesRouteMissingError, not a generic HTTP error", async () => {
    const client = new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
    await expect(client.addWorkspace("/Code/whatever")).rejects.toBeInstanceOf(WorkspacesRouteMissingError)
  })
})

/**
 * A raw-body mock daemon for the file-upload route: unlike `mockDaemon` above
 * it does NOT JSON-parse the body (the upload body is binary), it captures the
 * exact bytes so a test can prove they arrive untouched. `respond` lets a test
 * force a non-2xx (e.g. the route's 413) to exercise the error path.
 */
async function uploadMock(
  respond: (req: { url: string; method: string; headers: Record<string, string | string[] | undefined> }) => {
    status: number
    body?: unknown
  } = () => ({ status: 200 }),
): Promise<{
  url: string
  server: Server
  requests: Array<{ url: string; method: string; body: Buffer; headers: Record<string, string | string[] | undefined> }>
}> {
  const requests: Array<{ url: string; method: string; body: Buffer; headers: Record<string, string | string[] | undefined> }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      const captured = { url: req.url ?? "/", method: req.method ?? "GET", body, headers: { ...req.headers } }
      requests.push(captured)
      const { status, body: resp } = respond(captured)
      res.writeHead(status, { "content-type": "application/json" })
      res.end(status === 200 ? JSON.stringify(resp ?? { path: "/home/.agentproto/.agentproto-attachments/x.png", bytes: body.length }) : JSON.stringify(resp ?? { error: "file_too_large" }))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, server, requests }
}

describe.skipIf(!canBindLoopback)("DaemonClient.uploadFile — raw binary transport", () => {
  let daemon: Awaited<ReturnType<typeof uploadMock>>

  afterEach(async () => {
    if (daemon) await new Promise<void>(resolve => daemon.server.close(() => resolve()))
  })

  function client(): DaemonClient {
    return new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
  }

  it("POSTs the raw bytes and encodes cwd + name into the query string", async () => {
    daemon = await uploadMock(() => ({ status: 200, body: { path: "/home/.agentproto/.agentproto-attachments/paste.png", bytes: 3 } }))
    const res = await client().uploadFile("/home/.agentproto", "paste 1.png", new Uint8Array([1, 2, 3]), "image/png")
    expect(res).toEqual({ path: "/home/.agentproto/.agentproto-attachments/paste.png", bytes: 3 })
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.method).toBe("POST")
    // A space in the name must be percent-encoded, not left to split the query.
    expect(last.url).toBe("/files/upload?cwd=%2Fhome%2F.agentproto&name=paste%201.png")
    expect([...last.body]).toEqual([1, 2, 3])
    expect(last.headers["content-type"]).toBe("image/png")
  })

  it("sends the bytes verbatim from an ArrayBuffer, not the whole backing buffer of a view", async () => {
    daemon = await uploadMock()
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5])
    const view = new Uint8Array(backing.buffer, 2, 3) // [2,3,4]
    await client().uploadFile("/home/.agentproto", "x.png", view, "image/png")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect([...last.body]).toEqual([2, 3, 4])
  })

  it("defaults the content-type when the paste carries no mime", async () => {
    daemon = await uploadMock()
    await client().uploadFile("/home/.agentproto", "x.bin", new Uint8Array([9]), "")
    const last = daemon.requests[daemon.requests.length - 1]!
    expect(last.headers["content-type"]).toBe("application/octet-stream")
  })

  it("throws with the daemon's reason on a 413 rather than swallowing it", async () => {
    daemon = await uploadMock(() => ({ status: 413, body: { error: "file_too_large", maxBytes: 33554432 } }))
    await expect(
      client().uploadFile("/home/.agentproto", "big.png", new Uint8Array([0]), "image/png"),
    ).rejects.toThrow(/413/)
  })
})

interface GatedState {
  /** Rotate mid-test to replay what a daemon restart looks like to a client. */
  expectedToken: string
  workspace: string
  /** Fires as a 401 goes out — the hook a test uses to land a new token on disk. */
  onReject?: () => void
}

/**
 * A mock daemon that gates everything but /health on `state.expectedToken`,
 * rejecting with the runtime's REAL `sessions_unauthorized` 401 body
 * (http-server.ts:581) so the client's retry trigger is exercised against the
 * exact shape it matches on.
 */
async function gatedMock(state: GatedState): Promise<{
  url: string
  port: number
  server: Server
  requests: Array<{ url: string; method: string; authorization: string | undefined }>
}> {
  const requests: Array<{ url: string; method: string; authorization: string | undefined }> = []
  const server = createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      const raw = req.headers.authorization
      const authorization = typeof raw === "string" ? raw : undefined
      requests.push({ url: req.url ?? "/", method: req.method ?? "GET", authorization })
      const json = (status: number, body: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(body))
      }
      // /health is the daemon's public, ungated liveness probe — and how the
      // client learns which workspace to read runtime.json from.
      if (req.url === "/health") {
        json(200, { status: "ok", workspace: state.workspace, registered: [] })
        return
      }
      if (authorization !== `Bearer ${state.expectedToken}`) {
        state.onReject?.()
        json(401, {
          error: "sessions_unauthorized",
          message: "Invalid bearer token.",
          receivedAuthHeader: authorization !== undefined,
        })
        return
      }
      json(200, { id: "s2", kind: "agent-cli", status: "starting", command: "c", pid: 2, startedAt: "t", workspaceSlug: "ws" })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, port, server, requests }
}

describe.skipIf(!canBindLoopback)("DaemonClient — bearer refresh across a daemon restart", () => {
  let home: string
  let workspace: string
  let daemon: Awaited<ReturnType<typeof gatedMock>>
  let state: GatedState
  let prevAgentprotoHome: string | undefined

  beforeEach(async () => {
    const { mkdir } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    home = await mkdtemp(join(tmpdir(), "agentproto-vscode-home-"))
    workspace = await mkdtemp(join(tmpdir(), "agentproto-vscode-ws-"))
    await mkdir(join(home, ".agentproto", "daemons"), { recursive: true })
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    state = { expectedToken: "boot-2-token", workspace }
    daemon = await gatedMock(state)
    // A machine that exports AGENTPROTO_HOME must not make these tests read its real home: cleared here, put back below.
    prevAgentprotoHome = process.env["AGENTPROTO_HOME"]
    delete process.env["AGENTPROTO_HOME"]
  })

  afterEach(async () => {
    if (prevAgentprotoHome === undefined) delete process.env["AGENTPROTO_HOME"]
    else process.env["AGENTPROTO_HOME"] = prevAgentprotoHome
    // Guard: if beforeEach failed (e.g. the mock daemon could not bind),
    // daemon is undefined — don't turn one root failure into a cascade.
    if (daemon) await new Promise<void>(resolve => daemon.server.close(() => resolve()))
    const { rm } = await import("node:fs/promises")
    await rm(home, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  function client(tokenPath = ""): DaemonClient {
    return new DaemonClient({ daemonUrl: daemon.url, tokenPath, pollIntervalMs: 5000 }, fetch, home)
  }

  async function writeJson(path: string, value: unknown): Promise<void> {
    const { writeFile } = await import("node:fs/promises")
    await writeFile(path, JSON.stringify(value), "utf8")
  }

  async function registryPath(): Promise<string> {
    const { join } = await import("node:path")
    return join(home, ".agentproto", "daemons", `${daemon.port}.json`)
  }

  async function workspaceMetaPath(): Promise<string> {
    const { join } = await import("node:path")
    return join(workspace, ".agentproto", "runtime.json")
  }

  it("re-resolves and replays once when the daemon rebooted behind a cached token", async () => {
    const registry = await registryPath()
    await writeJson(registry, { token: "boot-1-token", pid: process.pid, port: daemon.port })
    const c = client()
    // Prime the cache on the pre-restart token, as a long-lived extension host does.
    expect(await c.resolveToken()).toBe("boot-1-token")
    // The daemon reboots: fresh token in RAM, and rewritten on disk.
    state.onReject = () =>
      writeFileSync(
        registry,
        JSON.stringify({ token: "boot-2-token", pid: process.pid, port: daemon.port }),
        "utf8",
      )

    const session = await c.spawnAgent({ adapter: "claude-code" })

    expect(session.id).toBe("s2")
    expect(daemon.requests.map(r => r.authorization)).toEqual([
      "Bearer boot-1-token",
      "Bearer boot-2-token",
    ])
  })

  it("surfaces the 401 and retries EXACTLY once when the re-resolved token is also rejected", async () => {
    // No pid on this entry: a pid-less registry file must stay trusted.
    await writeJson(await registryPath(), { token: "stale-token", port: daemon.port })

    await expect(client().spawnAgent({ adapter: "claude-code" })).rejects.toThrow(/401/)

    const gated = daemon.requests.filter(r => r.url === "/sessions/agent")
    expect(gated).toHaveLength(2)
    expect(gated.map(r => r.authorization)).toEqual(["Bearer stale-token", "Bearer stale-token"])
  })

  it("prefers the port-keyed registry over a workspace runtime.json holding another daemon's token", async () => {
    await writeJson(await registryPath(), {
      token: "boot-2-token",
      pid: process.pid,
      port: daemon.port,
    })
    // A short-lived second daemon on the same workspace root clobbered the
    // (not port-keyed) workspace file with a token that isn't ours.
    await writeJson(await workspaceMetaPath(), {
      token: "other-daemon-token",
      pid: process.pid,
      port: daemon.port + 1,
    })
    const c = client()

    expect(await c.resolveToken()).toBe("boot-2-token")
    expect((await c.spawnAgent({ adapter: "claude-code" })).id).toBe("s2")
  })

  it("falls back to the workspace runtime.json when it names the daemon's own port", async () => {
    await writeJson(await workspaceMetaPath(), {
      token: "boot-2-token",
      pid: process.pid,
      port: daemon.port,
    })

    expect(await client().resolveToken()).toBe("boot-2-token")
  })

  it("a workspace runtime.json without a token gives none; the registry entry of the port still wins", async () => {
    await writeJson(await workspaceMetaPath(), { pid: process.pid, port: daemon.port })
    expect(await client().resolveToken()).toBeUndefined()
    await writeJson(await registryPath(), { token: "boot-2-token", pid: process.pid, port: daemon.port })
    expect(await client().resolveToken()).toBe("boot-2-token")
  })

  it("an entry that names another port is not this daemon's, even under this port's file name", async () => {
    await writeJson(await registryPath(), { token: "boot-2-token", pid: process.pid, port: daemon.port + 1 })
    expect(await client().resolveToken()).toBeUndefined()
  })

  it("two daemons: the entry of another port is never read for this one", async () => {
    const { join } = await import("node:path")
    await writeJson(join(home, ".agentproto", "daemons", `${daemon.port + 1}.json`), { token: "other-daemon", pid: process.pid, port: daemon.port + 1 })
    expect(await client().resolveToken()).toBeUndefined()
  })

  it("follows AGENTPROTO_HOME, and the default home is then not read", async () => {
    const { mkdir, mkdtemp: mk, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const own = await mk(join(tmpdir(), "agentproto-vscode-own-"))
    await mkdir(join(own, "daemons"), { recursive: true })
    await writeJson(join(own, "daemons", `${daemon.port}.json`), { token: "boot-2-token", pid: process.pid, port: daemon.port })
    await writeJson(await registryPath(), { token: "default-home-token", pid: process.pid, port: daemon.port })
    const before = process.env["AGENTPROTO_HOME"]
    process.env["AGENTPROTO_HOME"] = own
    try {
      expect(await client().resolveToken()).toBe("boot-2-token")
    } finally {
      if (before === undefined) delete process.env["AGENTPROTO_HOME"]
      else process.env["AGENTPROTO_HOME"] = before
      await rm(own, { recursive: true, force: true })
    }
  })

  const machine = { addresses: ["192.168.1.20"], hostname: "Studio.local" }
  const at = (url: string, fetchImpl: typeof fetch = fetch): DaemonClient => new DaemonClient({ daemonUrl: url, tokenPath: "", pollIntervalMs: 5000 }, fetchImpl, home, machine)

  it("a remote address on the port of a local daemon: /health is never asked and the workspace file is never read", async () => {
    await writeJson(await workspaceMetaPath(), { token: "local-token", pid: process.pid, port: daemon.port })
    let asked = 0
    const fetchImpl = (async () => { asked++; return new Response(JSON.stringify({ workspace }), { status: 200 }) }) as typeof fetch
    expect(await at(`http://203.0.113.9:${daemon.port}`, fetchImpl).resolveToken()).toBeUndefined()
    expect(asked).toBe(0)
  })

  it("the workspace fallback needs a live pid", async () => {
    await writeJson(await workspaceMetaPath(), { token: "stale", pid: 2 ** 22 + 12345, port: daemon.port })
    expect(await client().resolveToken()).toBeUndefined()
  })

  it("a daemon bound to every interface: the machine's addresses and name are accepted, and only those; a loopback bind refuses the network address", async () => {
    const down = (async () => new Response("{}", { status: 500 })) as typeof fetch
    await writeJson(await registryPath(), { token: "wide", pid: process.pid, port: daemon.port, bind: "0.0.0.0" })
    expect(await at(`http://192.168.1.20:${daemon.port}`, down).resolveToken()).toBe("wide")
    expect(await at(`http://studio.local:${daemon.port}`, down).resolveToken()).toBe("wide")
    expect(await at(`http://192.168.1.99:${daemon.port}`, down).resolveToken()).toBeUndefined()
    await writeJson(await registryPath(), { token: "narrow", pid: process.pid, port: daemon.port, bind: "127.0.0.1" })
    expect(await at(`http://192.168.1.20:${daemon.port}`, down).resolveToken()).toBeUndefined()
  })

  it("a wildcard-bound daemon is found at the URL built from its bind; a daemon bound to one address is never found at loopback", async () => {
    const down = (async () => new Response("{}", { status: 500 })) as typeof fetch
    await writeJson(await registryPath(), { token: "wide", pid: process.pid, port: daemon.port, bind: "0.0.0.0" })
    expect(await at(`http://0.0.0.0:${daemon.port}`, down).resolveToken()).toBe("wide")
    await writeJson(await registryPath(), { token: "one-address", pid: process.pid, port: daemon.port, bind: "192.168.1.20" })
    expect(await at(`http://127.0.0.1:${daemon.port}`, down).resolveToken()).toBeUndefined()
  })

  it("keeps config.tokenPath ahead of both the registry and the workspace file", async () => {
    const { join } = await import("node:path")
    const explicit = join(home, "explicit.json")
    // No port field: an explicit override is the user's word, not port-matched.
    await writeJson(explicit, { token: "boot-2-token" })
    await writeJson(await registryPath(), { token: "registry-token", pid: process.pid, port: daemon.port })
    await writeJson(await workspaceMetaPath(), { token: "workspace-token", pid: process.pid, port: daemon.port })
    const c = client(explicit)

    expect(await c.resolveToken()).toBe("boot-2-token")
    expect((await c.spawnAgent({ adapter: "claude-code" })).id).toBe("s2")
  })

  it("ignores a registry entry whose daemon is gone instead of replaying its token", async () => {
    // A daemon that died without cleaning up leaves its entry behind.
    await writeJson(await registryPath(), { token: "dead-daemon-token", pid: 0x7fffffff, port: daemon.port })
    await writeJson(await workspaceMetaPath(), { token: "boot-2-token", pid: process.pid, port: daemon.port })

    expect(await client().resolveToken()).toBe("boot-2-token")
  })
})

describe.skipIf(!canBindLoopback)("DaemonClient — llmEndpointReloadPacks", () => {
  it("reads the status baseUrl, POSTs /v1/packs/reload directly, and returns the result", async () => {
    let base = ""
    const daemon = await mockDaemon(req => {
      if ((req.url ?? "").split("?")[0] === "/mcp" && req.method === "POST") {
        const rpc = req.body as { params?: { name?: string } }
        if (rpc.params?.name === "llm_endpoint_status") {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      running: true,
                      pid: 1,
                      port: 18090,
                      baseUrl: base,
                      healthy: true,
                      startedAt: "t",
                      status: "running",
                    }),
                  },
                ],
              },
            },
          }
        }
        return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } } }
      }
      if (req.url === "/v1/packs/reload" && req.method === "POST") {
        return {
          status: 200,
          body: {
            object: "packs.reload",
            reloaded: true,
            source: "/ws/packs.local.json",
            local_pack_ids: ["mine"],
            pack_ids: ["default", "mine"],
            count: 2,
          },
        }
      }
      return { status: 404 }
    })
    base = daemon.url
    try {
      const client = new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
      const result = await client.llmEndpointReloadPacks()
      expect(result.count).toBe(2)
      expect(result.local_pack_ids).toEqual(["mine"])
      expect(result.pack_ids).toContain("default")
      // It resolved the status via MCP, then reached the proxy route directly.
      expect(daemon.requests.some(r => r.url === "/v1/packs/reload" && r.method === "POST")).toBe(true)
    } finally {
      daemon.server.close()
    }
  })

  it("throws with the field-scoped errors when the reload is rejected (HTTP 400)", async () => {
    let base = ""
    const daemon = await mockDaemon(req => {
      if ((req.url ?? "").split("?")[0] === "/mcp" && req.method === "POST") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ running: true, pid: 1, port: 18090, baseUrl: base, healthy: true, startedAt: "t", status: "running" }),
                },
              ],
            },
          },
        }
      }
      if (req.url === "/v1/packs/reload") {
        return {
          status: 400,
          body: {
            error: {
              type: "invalid_request_error",
              message: "Invalid packs.local.json",
              errors: ["/ws/packs.local.json: packs.bad.models.z.provider: required non-empty string"],
            },
          },
        }
      }
      return { status: 404 }
    })
    base = daemon.url
    try {
      const client = new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
      await expect(client.llmEndpointReloadPacks()).rejects.toThrow(/packs\.bad\.models\.z\.provider/)
    } finally {
      daemon.server.close()
    }
  })

  it("throws when the router is not running (no base URL)", async () => {
    const daemon = await mockDaemon(req => {
      if ((req.url ?? "").split("?")[0] === "/mcp" && req.method === "POST") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ running: false, pid: null, port: null, baseUrl: null, healthy: false, startedAt: null, status: "never-started" }) },
              ],
            },
          },
        }
      }
      return { status: 404 }
    })
    try {
      const client = new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
      await expect(client.llmEndpointReloadPacks()).rejects.toThrow(/not running/)
      expect(daemon.requests.every(r => r.url !== "/v1/packs/reload")).toBe(true)
    } finally {
      daemon.server.close()
    }
  })
})

describe.skipIf(!canBindLoopback)("DaemonClient — llmEndpointTestUpstream", () => {
  it("reads the status baseUrl, POSTs /v1/upstreams/:p/test directly, and returns the verdict", async () => {
    let base = ""
    const daemon = await mockDaemon(req => {
      if ((req.url ?? "").split("?")[0] === "/mcp" && req.method === "POST") {
        const rpc = req.body as { params?: { name?: string } }
        if (rpc.params?.name === "llm_endpoint_status") {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      running: true,
                      pid: 1,
                      port: 18090,
                      baseUrl: base,
                      healthy: true,
                      startedAt: "t",
                      status: "running",
                    }),
                  },
                ],
              },
            },
          }
        }
        return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } } }
      }
      if (req.url === "/v1/upstreams/anthropic/test" && req.method === "POST") {
        return { status: 200, body: { provider: "anthropic", ok: true, status: 200, detail: "authenticated ok" } }
      }
      return { status: 404 }
    })
    base = daemon.url
    try {
      const client = new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
      const result = await client.llmEndpointTestUpstream("anthropic")
      expect(result).toEqual({ provider: "anthropic", ok: true, status: 200, detail: "authenticated ok" })
      // It resolved the status via MCP, then reached the proxy route directly.
      expect(daemon.requests.some(r => r.url === "/v1/upstreams/anthropic/test" && r.method === "POST")).toBe(true)
    } finally {
      daemon.server.close()
    }
  })

  it("throws when the router is not running (no base URL)", async () => {
    const daemon = await mockDaemon(req => {
      if ((req.url ?? "").split("?")[0] === "/mcp" && req.method === "POST") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ running: false, pid: null, port: null, baseUrl: null, healthy: false, startedAt: null, status: "never-started" }) },
              ],
            },
          },
        }
      }
      return { status: 404 }
    })
    try {
      const client = new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
      await expect(client.llmEndpointTestUpstream("anthropic")).rejects.toThrow(/not running/)
      expect(daemon.requests.every(r => !r.url.startsWith("/v1/upstreams/"))).toBe(true)
    } finally {
      daemon.server.close()
    }
  })
})

// Inline mkdtemp to avoid a top-level import the linter would reorder.
async function mkdtemp(prefix: string): Promise<string> {
  const { mkdtemp } = await import("node:fs/promises")
  const { join } = await import("node:path")
  return mkdtemp(prefix)
}

describe.skipIf(!canBindLoopback)("DaemonClient.listApps over the daemon's MCP result cap", () => {
  // Mirrors packages/mcp-server/src/to-mcp-tool.ts capResult: a result body
  // over MCP_RESULT_MAX_BYTES is replaced by the { truncated: true } marker.
  const CAP = 100_000
  let daemon: Awaited<ReturnType<typeof mockDaemon>>
  let registry: Array<{ appId: string; dir: string; description: string }>
  let pagingSupported: boolean
  /** Current daemons send the marker as an error result (capResult). */
  let markerAsError: boolean

  function app(i: number, bytes = 4_000): { appId: string; dir: string; description: string } {
    return { appId: `app-${String(i).padStart(2, "0")}`, dir: `/apps/${i}`, description: "x".repeat(bytes) }
  }

  beforeEach(async () => {
    registry = Array.from({ length: 26 }, (_, i) => app(i))
    pagingSupported = true
    markerAsError = false
    daemon = await mockDaemon(req => {
      const rpc = req.body as { method: string; params: { name: string; arguments: { limit?: number; cursor?: string } } }
      if (rpc?.method !== "tools/call" || rpc.params.name !== "app_list") return { status: 404, body: { error: "not_found" } }
      const { limit, cursor } = rpc.params.arguments
      if ((limit !== undefined || cursor !== undefined) && !pagingSupported) {
        return { status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: 'Invalid arguments: Unrecognized key "limit"' } } }
      }
      let payload: unknown = registry
      if (limit !== undefined || cursor !== undefined) {
        const start = cursor ? Number(cursor) : 0
        const end = start + (limit ?? 50)
        payload = {
          items: registry.slice(start, end),
          total: registry.length,
          ...(end < registry.length ? { nextCursor: String(end) } : {}),
        }
      }
      let text = JSON.stringify(payload)
      let over = false
      if (Buffer.byteLength(text, "utf8") > CAP) {
        over = true
        text = JSON.stringify({ truncated: true, totalBytes: Buffer.byteLength(text, "utf8"), hint: "use limit/cursor/fields" })
      }
      return {
        status: 200,
        body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(over && markerAsError ? { isError: true } : {}) } },
      }
    })
  })

  afterEach(async () => {
    if (daemon) await new Promise<void>(resolve => daemon.server.close(() => resolve()))
  })

  function client(): DaemonClient {
    return new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
  }

  function appListArgs(): Array<Record<string, unknown>> {
    // Only the app_list calls: the client also makes body-less probes.
    return daemon.requests
      .map(r => r.body as { method?: string; params?: { name?: string; arguments: Record<string, unknown> } } | undefined)
      .filter(b => b?.method === "tools/call" && b.params?.name === "app_list")
      .map(b => b!.params!.arguments)
  }

  it("pages a registry whose unpaged body is over the cap instead of reading the stub as empty", async () => {
    const apps = await client().listApps()
    expect(apps.map(a => a.appId)).toEqual(registry.map(a => a.appId))
    expect(appListArgs()).toEqual([
      { full: true, limit: APP_LIST_PAGE_SIZE },
      { full: true, limit: APP_LIST_PAGE_SIZE, cursor: "10" },
      { full: true, limit: APP_LIST_PAGE_SIZE, cursor: "20" },
    ])
  })

  it("halves the page size when one page still trips the cap", async () => {
    registry[3] = app(3, 80_000)
    const apps = await client().listApps()
    expect(apps.map(a => a.appId)).toEqual(registry.map(a => a.appId))
    expect(appListArgs()[1]).toEqual({ full: true, limit: Math.ceil(APP_LIST_PAGE_SIZE / 2) })
  })

  it("halves the page size when the marker arrives as an error result (current daemons)", async () => {
    markerAsError = true
    registry[3] = app(3, 80_000)
    const apps = await client().listApps()
    expect(apps.map(a => a.appId)).toEqual(registry.map(a => a.appId))
    expect(appListArgs()[1]).toEqual({ full: true, limit: Math.ceil(APP_LIST_PAGE_SIZE / 2) })
  })

  it("throws McpResultTruncatedError when a single app's error-form marker cannot be paged smaller", async () => {
    markerAsError = true
    registry[0] = app(0, 120_000)
    await expect(client().listApps()).rejects.toBeInstanceOf(McpResultTruncatedError)
  })

  it("throws McpResultTruncatedError when a single app is over the cap", async () => {
    registry[0] = app(0, 120_000)
    await expect(client().listApps()).rejects.toBeInstanceOf(McpResultTruncatedError)
  })

  it("falls back to the unpaged call on a daemon that predates limit/cursor", async () => {
    pagingSupported = false
    registry = registry.slice(0, 3)
    const apps = await client().listApps()
    expect(apps.map(a => a.appId)).toEqual(["app-00", "app-01", "app-02"])
    expect(appListArgs()).toEqual([{ full: true, limit: APP_LIST_PAGE_SIZE }, { full: true }])
  })

  it("throws rather than resolving to [] when an unpageable daemon truncates", async () => {
    pagingSupported = false
    await expect(client().listApps()).rejects.toBeInstanceOf(McpResultTruncatedError)
  })
})

describe.skipIf(!canBindLoopback)("DaemonClient list readers over the daemon's MCP result cap", () => {
  // bundle_list / auth_profile_list used to read `result.bundles ?? []`: past
  // MCP_RESULT_MAX_BYTES the daemon's { truncated: true } marker became "no
  // bundles". They now page; a page over the cap is halved.
  const CAP = 100_000
  let daemon: Awaited<ReturnType<typeof mockDaemon>>
  let markerAsError = false
  const bundles = Array.from({ length: 40 }, (_, i) => ({ id: `bundle-${String(i).padStart(2, "0")}`, note: "x".repeat(4_000) }))
  const profiles = Array.from({ length: 40 }, (_, i) => ({ id: `profile-${String(i).padStart(2, "0")}`, note: "x".repeat(4_000) }))

  beforeEach(async () => {
    markerAsError = false
    daemon = await mockDaemon(req => {
      const rpc = req.body as { method: string; params: { name: string; arguments: { limit?: number; cursor?: string } } }
      if (rpc?.method !== "tools/call") return { status: 404, body: { error: "not_found" } }
      const table = rpc.params.name === "bundle_list" ? { key: "bundles", rows: bundles } : rpc.params.name === "auth_profile_list" ? { key: "profiles", rows: profiles } : undefined
      if (!table) return { status: 404, body: { error: "not_found" } }
      const { limit, cursor } = rpc.params.arguments
      let payload: unknown = { [table.key]: table.rows }
      if (limit !== undefined || cursor !== undefined) {
        const start = cursor ? Number(cursor) : 0
        const end = start + (limit ?? 50)
        payload = { items: table.rows.slice(start, end), total: table.rows.length, ...(end < table.rows.length ? { nextCursor: String(end) } : {}) }
      }
      let text = JSON.stringify(payload)
      let over = false
      if (Buffer.byteLength(text, "utf8") > CAP) {
        over = true
        text = JSON.stringify({ truncated: true, totalBytes: Buffer.byteLength(text, "utf8"), hint: "use limit/cursor/fields" })
      }
      return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(over && markerAsError ? { isError: true } : {}) } } }
    })
  })

  afterEach(async () => {
    if (daemon) await new Promise<void>(resolve => daemon.server.close(() => resolve()))
  })

  function client(): DaemonClient {
    return new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 })
  }

  it.each([false, true])("listBundles() returns every bundle instead of [] (marker as error: %s)", async errorForm => {
    markerAsError = errorForm
    const rows = await client().listBundles()
    expect(rows.map(b => b.id)).toEqual(bundles.map(b => b.id))
  })

  it.each([false, true])("listAuthProfiles() returns every profile instead of [] (marker as error: %s)", async errorForm => {
    markerAsError = errorForm
    const rows = await client().listAuthProfiles()
    expect(rows.map(p => p.id)).toEqual(profiles.map(p => p.id))
  })
})

// The table every copy of the rule must answer the same way (scripts/lib/local-address-cases.json).
const LOCAL_TABLE = JSON.parse(readFileSync(join(process.cwd(), "..", "..", "scripts", "lib", "local-address-cases.json"), "utf8")) as {
  machine: { addresses: string[]; hostname: string }
  hosts: string[]
  binds: Record<string, string>
}

describe("isLocalAddress: the table shared by the four clients (VS Code)", () => {
  for (const [bind, row] of Object.entries(LOCAL_TABLE.binds)) {
    it(`bind ${bind}`, () => {
      const got = LOCAL_TABLE.hosts.map(host => (isLocalAddress(host, bind === "absent" ? undefined : bind, LOCAL_TABLE.machine) ? "Y" : "N")).join("")
      expect(got).toBe(row)
    })
  }
})

describe.skipIf(!canBindLoopback)("DaemonClient: answering a permission as the owner", () => {
  const ENV = ["AGENTPROTO_HOME", "AGENTPROTO_SESSION_ID"] as const
  const saved: Record<string, string | undefined> = {}
  let home: string
  let daemon: Awaited<ReturnType<typeof mockDaemon>>

  beforeEach(async () => {
    for (const k of ENV) saved[k] = process.env[k]
    home = mkdtempSync(join(tmpdir(), "vscode-owner-"))
    process.env["AGENTPROTO_HOME"] = home
    delete process.env["AGENTPROTO_SESSION_ID"]
    ensureOperatorCredentialFile()
    daemon = await mockDaemon(() => ({ status: 200, body: { ok: true, permissions: [] } }))
  })
  afterEach(async () => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    await new Promise<void>(resolve => daemon.server.close(() => resolve()))
    rmSync(home, { recursive: true, force: true })
  })

  const client = (): DaemonClient => new DaemonClient({ daemonUrl: daemon.url, tokenPath: "", pollIntervalMs: 5000 }, fetch, home)

  it("signs the answer for this exact request, and no other call", async () => {
    await client().listPermissions()
    await client().respondPermission("perm-1", { decision: "approve" })
    const list = daemon.requests.find(r => r.method === "GET" && r.url === "/permissions")
    const answer = daemon.requests.find(r => r.method === "POST")
    expect(list!.headers[OPERATOR_CREDENTIAL_HEADER]).toBeUndefined()
    const proof = String(answer!.headers[OPERATOR_CREDENTIAL_HEADER])
    const binding = {
      method: "POST",
      host: "127.0.0.1",
      port: Number(new URL(daemon.url).port),
      target: "/permissions/perm-1",
      bodySha256: sha256Hex(JSON.stringify({ decision: "approve" })),
    }
    expect(checkOperatorProof(keyOfSecret(readOperatorCredential()!), proof, binding)).toEqual({ kind: "operator" })
  })

  it("does not sign from inside a daemon session", async () => {
    process.env["AGENTPROTO_SESSION_ID"] = "sess_1"
    await client().respondPermission("perm-1", { decision: "approve" })
    expect(daemon.requests.find(r => r.method === "POST")!.headers[OPERATOR_CREDENTIAL_HEADER]).toBeUndefined()
  })
})
