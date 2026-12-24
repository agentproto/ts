/** Review points of the refusal setting: unknown keys, channel routes counted, upgrade refusal body, state file writes, PATCH /config, held-body limit. */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import WebSocket from "ws"

import { createMcpServer } from "@agentproto/mcp-server"
import { createRuntimeEvents } from "../../events.js"
import { loadConfig, saveConfig } from "../../config/config.js"
import { validateConfig } from "../../config/config-schema.js"
import { startHttpServer } from "../../http/http-server.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { refusedActs, resetAnonymousOperatorPolicy } from "../policy.js"
import { MAX_HELD_BODY_BYTES } from "../request-gate.js"
import { withRequestProof } from "../request.js"
import { reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

let home: string
let prev: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "op-refuse-review-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
})
afterEach(() => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  rmSync(home, { recursive: true, force: true })
})
const writeSetting = (value: unknown): void =>
  writeFileSync(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: value } } }))

describe("an unknown key next to `refuse`", () => {
  it("is a problem like a strict schema: the acts already refused stay refused", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    let t = 0
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeSetting({ refuse: ["permission_answer", "config_write"] })
    expect([...(await refusedActs())].sort()).toEqual(["config_write", "permission_answer"])
    writeSetting({ refuse: ["permission_answer"], extra: 1 })
    expect([...(await refusedActs())].sort()).toEqual(["config_write", "permission_answer"])
    vi.restoreAllMocks()
  })
})

describe("a malformed value in the whole-config schema", () => {
  it("does not stop the config from loading nor the other keys from applying, and the safe fallback keeps the last valid acts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const cfgPath = join(home, "config.json")
    let t = 0
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeFileSync(cfgPath, JSON.stringify({ daemon: { label: "box-1" }, defaults: { identity: { anonymousOperator: { refuse: ["config_write"] } } } }))
    expect([...(await refusedActs())]).toEqual(["config_write"])
    expect(validateConfig(await loadConfig(cfgPath)).ok).toBe(true)
    writeFileSync(cfgPath, JSON.stringify({ daemon: { label: "box-1" }, defaults: { identity: { anonymousOperator: { refuse: ["bogus"], extra: 1 } } } }))
    const cfg = await loadConfig(cfgPath)
    expect(cfg.daemon?.label).toBe("box-1")
    expect(validateConfig(cfg).ok).toBe(false)
    expect([...(await refusedActs())]).toEqual(["config_write"])
    vi.restoreAllMocks()
  })
})

describe("the state file", () => {
  it("is written only when the effective set changed, and again when it was removed in between", async () => {
    let t = 0
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    const file = join(home, "anonymous-operator-state.json")
    writeSetting({ refuse: ["config_write"] })
    await refusedActs()
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ refuse: ["config_write"] })
    const first = statSync(file).mtimeMs
    await new Promise(r => setTimeout(r, 15))
    await refusedActs()
    await refusedActs()
    expect(statSync(file).mtimeMs).toBe(first)
    rmSync(file)
    await refusedActs()
    expect(existsSync(file)).toBe(true)
    writeSetting({ refuse: ["config_write", "permission_answer"] })
    await refusedActs()
    expect(JSON.parse(readFileSync(file, "utf8")).refuse.sort()).toEqual(["config_write", "permission_answer"])
    // a new run writes at the first pass even though the file already holds the same set
    resetAnonymousOperatorPolicy({ now: () => (t += 2000) })
    writeFileSync(file, "stale")
    await refusedActs()
    expect(JSON.parse(readFileSync(file, "utf8")).refuse.sort()).toEqual(["config_write", "permission_answer"])
  })
})

describe("routes seen by the gate", () => {
  let server: Server
  beforeEach(async () => {
    server = createServer(withRequestProof((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200); res.end("{}") }) }))
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    writeSetting({ refuse: ["approval_card_decision", "permission_answer"] })
  })
  afterEach(async () => {
    await new Promise<void>(r => server.close(() => r()))
  })
  const url = (p: string): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}${p}`

  it("a channel decision route stays counted under approval_card_decision and is never refused", async () => {
    const res = await fetch(url("/approvals/a1/decision/telegram"), { method: "POST", body: "{}" })
    expect(res.status).toBe(200)
    await res.text()
    await new Promise(r => setTimeout(r, 20))
    const act = reservedActsReport().reservedActs.approval_card_decision!
    expect(act.calls).toBe(1)
    expect(act.via["POST /approvals/:id/decision/:channel"] ?? Object.keys(act.via)[0]).toBeDefined()
    expect(act.byProof).toEqual({ anonymous: 1 })
  })

  it("a body over the held limit gets 413 before the route, only for a closed act", async () => {
    const url2 = url("/permissions/p")
    const proof = operatorCredentialHeaders({ url: url2, method: "POST", body: "{}", env: {} })
    const { connect } = await import("node:net")
    const status = await new Promise<number>((resolve, reject) => {
      const sock = connect((server.address() as AddressInfo).port, "127.0.0.1", () => {
        sock.write(`POST /permissions/p HTTP/1.1\r\nHost: 127.0.0.1:${(server.address() as AddressInfo).port}\r\nContent-Length: ${MAX_HELD_BODY_BYTES + 1024}\r\nx-agentproto-operator-credential: ${proof["x-agentproto-operator-credential"]}\r\n\r\n`)
        const chunk = Buffer.alloc(1024 * 1024, 120)
        let sent = 0
        const pump = (): void => {
          while (sent < MAX_HELD_BODY_BYTES + 1024 && sock.writable) {
            const piece = chunk.subarray(0, Math.min(chunk.length, MAX_HELD_BODY_BYTES + 1024 - sent))
            sent += piece.length
            if (!sock.write(piece)) return void sock.once("drain", pump)
          }
        }
        pump()
      })
      let data = ""
      sock.on("data", c => {
        data += c
        const m = /^HTTP\/1\.1 (\d+)/.exec(data)
        if (m) {
          sock.destroy()
          resolve(Number(m[1]))
        }
      })
      sock.on("error", () => (data ? undefined : reject(new Error("no answer"))))
    })
    expect(status).toBe(413)
    await new Promise(r => setTimeout(r, 30))
    const act = reservedActsReport().reservedActs.permission_answer!
    expect(act.calls).toBe(0)
    expect(act.wouldBeRefused).toBe(0)
  })
})

describe("the real server", () => {
  it("PATCH /config cannot change the setting without operator proof, and the same signed call can; a refused terminal upgrade names its act", async () => {
    const cfgPath = join(home, "config.json")
    await saveConfig({}, cfgPath)
    const port = await new Promise<number>(resolve => {
      const s = createServer()
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port
        s.close(() => resolve(p))
      })
    })
    const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) })
    const http = await startHttpServer({
      port,
      token: "tok",
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: registry,
      ptyEnabled: true,
      configTools: { loadCfg: () => loadConfig(cfgPath), saveCfg: next => saveConfig(next, cfgPath), configPath: () => cfgPath, bootConfig: {}, events: createRuntimeEvents() },
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const target = `http://127.0.0.1:${port}/config`
      const body = JSON.stringify({ key: "defaults.identity.anonymousOperator", value: { refuse: ["session_drive"] } })
      const patch = (signed: boolean) =>
        fetch(target, { method: "PATCH", body, headers: { authorization: "Bearer tok", "content-type": "application/json", ...(signed ? operatorCredentialHeaders({ url: target, method: "PATCH", body, env: {} }) : {}) } })
      const bare = await patch(false)
      const bareText = await bare.text()
      expect(JSON.stringify(await loadConfig(cfgPath))).not.toContain("anonymousOperator")
      expect(bareText).toMatch(/operator/i)
      const ok = await patch(true)
      expect(ok.status).toBe(200)
      await ok.text()
      expect((await loadConfig(cfgPath)).defaults).toMatchObject({ identity: { anonymousOperator: { refuse: ["session_drive"] } } })
      // the upgrade refusal names the act
      const desc = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24 })
      const got = await new Promise<{ status: number; body: string }>(resolve => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/sessions/${desc.id}/pty?cols=80&rows=24`, { headers: { authorization: "Bearer tok" } })
        ws.once("unexpected-response", (_req, res) => {
          let b = ""
          res.on("data", c => (b += c))
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }))
        })
        ws.once("open", () => resolve({ status: 101, body: "" }))
        ws.once("error", () => undefined)
      })
      expect(got.status).toBe(403)
      expect(JSON.parse(got.body)).toMatchObject({ error: "operator_proof_required", act: "session_drive" })
    } finally {
      await http.stop()
      registry.shutdown()
    }
  })
})
