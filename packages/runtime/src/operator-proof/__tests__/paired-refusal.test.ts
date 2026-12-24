/**
 * A call that reaches the daemon through a paired device's channel (`paired`) passes every closed act, so the
 * phone keeps working, and cannot change the setting that closes them.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createMcpServer } from "@agentproto/mcp-server"
import { createRuntimeEvents } from "../../events.js"
import { loadConfig, saveConfig } from "../../config/config.js"
import { startHttpServer } from "../../http/http-server.js"
import { REFUSABLE_ACT_IDS } from "../acts.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { currentCallerProof } from "../context.js"
import { refuseIf } from "../decision.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import { withRequestProof } from "../request.js"
import { reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

const ORIGIN = "paired:01234567"
let home: string
let prev: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "op-paired-"))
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

describe("paired calls", () => {
  it("pass every act the operator can close; an anonymous call to the same act does not", () => {
    for (const act of REFUSABLE_ACT_IDS) {
      expect(refuseIf(act, { kind: "paired", origin: ORIGIN }), act).toBeUndefined()
      expect(refuseIf(act, { kind: "anonymous" }), act).toBeDefined()
    }
  })

  it("over HTTP: a paired call to a closed act is served and counted as paired; a bare one is refused; `local` and `foo` labels are invalid", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: { refuse: [...REFUSABLE_ACT_IDS] } } } }))
    const seen: string[] = []
    // Written like a real route: an async handler reads the body with `for await`, then asks for the proof. An event callback ("end") does not
    // inherit the context the proof runs under on every Node version, and no real reader asks for the proof from one.
    const server = createServer(withRequestProof(async (req, res) => {
      for await (const _chunk of req) { /* the body is read before the proof is asked for */ }
      seen.push(currentCallerProof()?.kind ?? "none")
      res.writeHead(200)
      res.end("{}")
    }))
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/permissions/p`
      const body = '{"decision":"allow"}'
      const call = async (headers: Record<string, string>) => (await fetch(url, { method: "POST", body, headers })).status
      expect(await call(operatorCredentialHeaders({ url, method: "POST", body, env: {}, origin: ORIGIN }))).toBe(200)
      expect(seen).toEqual(["paired"])
      expect(await call({})).toBe(403)
      const proof = operatorCredentialHeaders({ url, method: "POST", body, env: {}, origin: ORIGIN })["x-agentproto-operator-credential"]!
      const [, t, , tag] = proof.split(".")
      for (const label of ["local", "foo"]) expect(await call({ "x-agentproto-operator-credential": `v2.${t}.${label}.${tag}` })).toBe(403)
      await new Promise(r => setTimeout(r, 30))
      expect(reservedActsReport().reservedActs.permission_answer!.byProof).toMatchObject({ paired: 1 })
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })

  it("cannot change the setting: PATCH /config with a paired proof is refused and the file keeps its value; the local operator can", async () => {
    const cfgPath = join(home, "config.json")
    await saveConfig({}, cfgPath)
    const port = await new Promise<number>(resolve => {
      const s = createServer()
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port
        s.close(() => resolve(p))
      })
    })
    const http = await startHttpServer({
      port,
      token: "tok",
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      configTools: { loadCfg: () => loadConfig(cfgPath), saveCfg: next => saveConfig(next, cfgPath), configPath: () => cfgPath, bootConfig: {}, events: createRuntimeEvents() },
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const target = `http://127.0.0.1:${port}/config`
      const body = JSON.stringify({ key: "defaults.identity.anonymousOperator", value: { refuse: ["session_drive"] } })
      const patch = (origin?: string) =>
        fetch(target, { method: "PATCH", body, headers: { authorization: "Bearer tok", "content-type": "application/json", ...operatorCredentialHeaders({ url: target, method: "PATCH", body, env: {}, ...(origin ? { origin } : {}) }) } })
      const paired = await patch(ORIGIN)
      expect(await paired.text()).toMatch(/operator/i)
      expect(JSON.stringify(await loadConfig(cfgPath))).not.toContain("anonymousOperator")
      const local = await patch()
      expect(local.status).toBe(200)
      await local.text()
      expect(JSON.stringify(await loadConfig(cfgPath))).toContain("session_drive")
    } finally {
      await http.stop()
    }
  })
})
