/**
 * `GET /routines` REST route — answers from the AIP-41 registrar's
 * `list()` (routine DEFINITIONS from `.routines/*`). Exercises the real
 * REST layer via `startHttpServer`, same pattern as
 * user-presets-http-routes.test.ts.
 */

import { describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"

import { RoutineError } from "../routines/routine-error.js"
import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { RoutineRegistrar } from "../automation/routine-registrar.js"

function makeMockRegistrar(definitions: unknown[] = [], overrides: Partial<RoutineRegistrar> = {}): RoutineRegistrar {
  return {
    reconcile: async () => ({ registered: [], skipped: [], removed: [], errors: [] }),
    trigger: async () => ({ ok: true, summary: "mock" }),
    list: () => definitions as ReturnType<RoutineRegistrar["list"]>,
    eventBindings: () => [],
    setAppRoutineEnabled: async () => ({ registered: [], skipped: [], removed: [], errors: [] }),
    settled: () => true,
    appsOfRoutine: () => [],
    appsOfJob: () => [], routineOfJob: () => undefined,
    actingApp: () => undefined,
    ...overrides,
  }
}

describe("/routines REST route", () => {
  async function withServer(
    fn: (base: string) => Promise<void>,
    opts: { withRegistrar?: boolean; definitions?: unknown[]; overrides?: Partial<RoutineRegistrar> } = {},
  ): Promise<void> {
    const { withRegistrar = true, definitions = [] } = opts
    const port = await freePort()
    const routineRegistrar = withRegistrar ? makeMockRegistrar(definitions, opts.overrides) : undefined

    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      ...(routineRegistrar ? { routineRegistrar } : {}),
    })
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
    }
  }

  it("GET /routines returns registrar definitions", async () => {
    const definitions = [{ id: "daily-brief", enabled: true, schedule: { kind: "cron", cron: "0 9 * * *" } }]
    await withServer(
      async base => {
        const listRes = await fetch(`${base}/routines`)
        expect(listRes.status).toBe(200)
        const body = (await listRes.json()) as { routines: unknown[] }
        expect(body.routines).toEqual(definitions)
      },
      { definitions },
    )
  })

  it("POST /routine-defs/:ref/enabled switches an app routine, validates the body and maps unknown refs to 404", async () => {
    const calls: Array<[string, boolean]> = []
    await withServer(
      async base => {
        const ref = encodeURIComponent("@acme/batch-runner/nightly")
        const ok = await fetch(`${base}/routine-defs/${ref}/enabled`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
        expect(ok.status).toBe(200)
        expect(await ok.json()).toMatchObject({ ref: "@acme/batch-runner/nightly", enabled: true })
        const bad = await fetch(`${base}/routine-defs/${ref}/enabled`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: "yes" }),
        })
        expect(bad.status).toBe(400)
        const unknown = await fetch(`${base}/routine-defs/nope%2Fx/enabled`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
        expect(unknown.status).toBe(404)
        expect(calls).toEqual([["@acme/batch-runner/nightly", true], ["nope/x", true]])
      },
      {
        overrides: {
          setAppRoutineEnabled: async (ref, enabled) => {
            calls.push([ref, enabled])
            if (ref.startsWith("nope")) throw new RoutineError("ROUTINE_NOT_FOUND", "Unknown routine.")
            return { registered: [], skipped: [], removed: [], errors: [] }
          },
        },
      },
    )
  })

  it.each([
    ["ROUTINE_NOT_FOUND", 404],
    ["ROUTINE_FINGERPRINT_MISMATCH", 409],
    ["ROUTINE_UNRESOLVED", 422],
    ["ROUTINE_INVALID", 400],
  ] as const)("maps %s to HTTP %i independently of the message", async (code, status) => {
    await withServer(
      async base => {
        const response = await fetch(`${base}/routine-defs/agent:coach%2Fweekly/enabled`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
        expect(response.status).toBe(status)
        expect(await response.json()).toEqual({ error: code, message: "Cannot enable this routine." })
      },
      {
        overrides: {
          setAppRoutineEnabled: async () => {
            throw new RoutineError(code, "Cannot enable this routine.")
          },
        },
      },
    )
  })

  it("GET /routines 404s when no registrar is wired", async () => {
    await withServer(
      async base => {
        const res = await fetch(`${base}/routines`)
        expect(res.status).toBe(404)
      },
      { withRegistrar: false },
    )
  })
})

// ── tiny stubs (mirror user-presets-http-routes.test.ts) ──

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
