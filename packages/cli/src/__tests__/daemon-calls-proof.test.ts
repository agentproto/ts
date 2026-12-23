/** The CLI's direct calls to the local daemon carry the operator proof: counted `operator`, not `anonymous`. */
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import WebSocket from "ws"

import { createGateway, createRuntimeEvents, createSessionsRegistry, startHttpServer, type GatewayHandle } from "@agentproto/runtime"
import { ensureOperatorCredentialFile } from "@agentproto/runtime/operator-credential"

import { daemonWsHeaders } from "../commands/_daemon-helpers.js"
import { mcpToolCall } from "../commands/workflow.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

type Identity = { reservedActs: Record<string, { byProof: Record<string, number>; via: Record<string, number> }>; callerProofs: Record<string, number> }
const identityOf = async (url: string): Promise<Identity> => (await (await fetch(`${url}/identity`)).json()) as Identity

let home: string
let prev: { home?: string; session?: string }
const dirs: string[] = []
let gw: GatewayHandle | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "op-cli-home-"))
  dirs.push(home)
  prev = { home: process.env.AGENTPROTO_HOME, session: process.env.AGENTPROTO_SESSION_ID }
  process.env.AGENTPROTO_HOME = home
  delete process.env.AGENTPROTO_SESSION_ID
  ensureOperatorCredentialFile()
})
afterEach(async () => {
  await gw?.stop().catch(() => {})
  gw = undefined
  if (prev.home === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev.home
  if (prev.session === undefined) delete process.env.AGENTPROTO_SESSION_ID
  else process.env.AGENTPROTO_SESSION_ID = prev.session
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

describe("direct CLI calls to the daemon", () => {
  it("mcpToolCall reaches a real /mcp as the operator", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "op-cli-ws-"))
    dirs.push(workspace)
    gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
    await mcpToolCall({ url: gw.url }, "permissions_respond", { id: "nope", decision: "deny" }).catch(() => {})
    const id = await identityOf(gw.url)
    expect(id.callerProofs.operator).toBeGreaterThanOrEqual(1)
    expect(id.callerProofs.anonymous ?? 0).toBe(0)
    expect(id.reservedActs.permission_answer!.byProof.operator).toBeGreaterThanOrEqual(1)
  })

  it("a terminal attach upgrade is signed for its exact URL, again at each reconnection, and counted operator", async () => {
    const registry = createSessionsRegistry({
      persist: false,
      spawnPty: () => ({ pid: 7782, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} }),
    })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await (await import("@agentproto/mcp-server")).createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (i: string) => i },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: registry,
      resolveAgentAdapter: (async () => {
        throw new Error("not used")
      }) as never,
      ptyEnabled: true,
      identity: { mode: () => "shadow" },
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const desc = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24 })
      const wsUrl = `ws://127.0.0.1:${port}/sessions/${desc.id}/pty?cols=80&rows=24&answers=0`
      for (let i = 0; i < 2; i++) {
        const ws = new WebSocket(wsUrl, { headers: daemonWsHeaders(wsUrl) })
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve())
          ws.once("error", reject)
        })
        ws.terminate()
      }
      const act = (await identityOf(http.url)).reservedActs.session_drive!
      expect(act.via["GET /sessions/:id/pty (upgrade)"]).toBe(2)
      expect(act.byProof).toEqual({ operator: 2 })
    } finally {
      await http.stop()
      registry.shutdown()
    }
  })
})
