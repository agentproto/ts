/** The terminal WebSocket can write into a session: an accepted upgrade is counted once, a refused one is not. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import WebSocket from "ws"

import { createRuntimeEvents } from "../../events.js"
import { startHttpServer } from "../../http/http-server.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../../sessions/sessions.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import { reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

const ptyFactory: PtyFactory = (): PtyProcess => ({ pid: 987_657_781, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} })

const sockets: WebSocket[] = []
afterEach(() => {
  for (const s of sockets.splice(0)) s.terminate()
  resetReservedActCounts()
})

describe("terminal WebSocket upgrade", () => {
  it("counts an accepted connection once, under session_drive, and a refused one not at all", async () => {
    resetReservedActCounts()
    const registry = createSessionsRegistry({ persist: false, spawnPty: ptyFactory })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await (await import("@agentproto/mcp-server")).createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: registry,
      resolveAgentAdapter: (async () => {
        throw new Error("not used")
      }) as never,
      ptyEnabled: true,
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const desc = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24 })
      const open = (id: string): Promise<"open" | "refused"> =>
        new Promise(resolve => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/sessions/${id}/pty?cols=80&rows=24`)
          sockets.push(ws)
          ws.once("open", () => resolve("open"))
          ws.once("error", () => resolve("refused"))
          ws.once("unexpected-response", () => resolve("refused"))
        })
      expect(await open("no-such-session")).toBe("refused")
      expect(reservedActsReport().reservedActs.session_drive!.calls).toBe(0)
      expect(await open(desc.id)).toBe("open")
      const r = reservedActsReport().reservedActs.session_drive!
      expect(r.calls).toBe(1)
      expect(r.via).toEqual({ "GET /sessions/:id/pty (upgrade)": 1 })
      expect(r.byProof).toEqual({ anonymous: 1 })
    } finally {
      for (const s of sockets.splice(0)) s.terminate()
      await http.stop()
      registry.shutdown()
    }
  })

  it("when session_drive is closed, a bare upgrade is refused before it is accepted and a signed one opens", async () => {
    const home = mkdtempSync(join(tmpdir(), "op-pty-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    ensureOperatorCredentialFile()
    writeFileSync(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: { refuse: ["session_drive"] } } } }))
    resetAnonymousOperatorPolicy()
    resetReservedActCounts()
    const registry = createSessionsRegistry({ persist: false, spawnPty: ptyFactory })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await (await import("@agentproto/mcp-server")).createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: registry,
      resolveAgentAdapter: (async () => {
        throw new Error("not used")
      }) as never,
      ptyEnabled: true,
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const desc = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24 })
      const url = `ws://127.0.0.1:${port}/sessions/${desc.id}/pty?cols=80&rows=24`
      const open = (headers: Record<string, string>): Promise<"open" | number> =>
        new Promise(resolve => {
          const ws = new WebSocket(url, { headers })
          sockets.push(ws)
          ws.once("open", () => resolve("open"))
          ws.once("error", () => resolve(0))
          ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0))
        })
      expect(await open({})).toBe(403)
      expect(reservedActsReport().reservedActs.session_drive!.calls).toBe(0)
      expect(await open(operatorCredentialHeaders({ url, method: "GET", env: {} }))).toBe("open")
      expect(reservedActsReport().reservedActs.session_drive!.byProof).toEqual({ operator: 1 })
    } finally {
      for (const x of sockets.splice(0)) x.terminate()
      await http.stop()
      registry.shutdown()
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      resetAnonymousOperatorPolicy()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
