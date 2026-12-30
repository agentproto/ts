import { globSync, readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"

import { parkHeld } from "../../__tests__/helpers/held-permission.js"
import type { PairingRecord, PairingRegistry, PendingDecisionResult } from "../../devices/pairing-registry.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { httpReservedActOf } from "../http-routes.js"
import { refusedActs, resetAnonymousOperatorPolicy } from "../policy.js"
import { gateActOf, reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

const CODE = "abcdef01"
const PAIRED_ORIGIN = "paired:01234567"
const VERSION = "2026-07-28"

let home: string | undefined
let gateway: GatewayHandle | undefined

afterEach(async () => {
  await gateway?.stop()
  gateway = undefined
  if (home) await rm(home, { recursive: true, force: true })
  home = undefined
  vi.unstubAllEnvs()
  resetAnonymousOperatorPolicy()
})

async function start(anonymousOperator?: unknown) {
  home = await mkdtemp(join(tmpdir(), "pairing-confirmation-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
  await writeFile(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator } } }))
  ensureOperatorCredentialFile()
  resetAnonymousOperatorPolicy()
  resetReservedActCounts()

  // Start with a pending handshake fixture. The real gateway, tool, HTTP
  // route and proof checks run without a rendezvous server or a device link.
  const pairings: PairingRecord[] = []
  const fingerprint = CODE.padEnd(32, "0")
  const timestamp = new Date().toISOString()
  const rendezvousUrl = "wss://relay.example.test/v1"
  const pending = {
    id: fingerprint,
    fingerprint,
    code: CODE,
    name: "Phone",
    createdAt: timestamp,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    rendezvousUrl,
  }
  const registry: PairingRegistry = {
    async createOffer() { throw new Error("No offer needed for the pending fixture") },
    async list() { return pairings },
    async listPending() { return pairings.length === 0 ? [pending] : [] },
    confirmPending: vi.fn(async (target: string): Promise<PendingDecisionResult> => {
      if (target !== CODE || pairings.length > 0) return { ok: false, reason: "not_found", message: "No pending pairing" }
      pairings.push({ fingerprint, name: pending.name, clientPub: "", pairRoot: "", createdAt: timestamp, lastSeen: timestamp, rendezvousUrl })
      return { ok: true }
    }),
    async declinePending() { return { ok: false, reason: "not_found", message: "No pending pairing" } },
    async rename() { return false },
    async revoke() { return false },
    isOnline() { return false },
    async startAutoconnect() {},
    async shutdown() {},
  }
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
  gateway = await createGateway({ workspace: home, port, specs: [], boot: false, persist: false, pairingRegistry: registry })
  return { gw: gateway, registry }
}

async function confirmTool(gw: GatewayHandle, headers: Record<string, string>) {
  return fetch(`${gw.url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "pair_confirm",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "pair_confirm",
        arguments: { target: CODE },
        _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
      },
    }),
  })
}

async function confirmHttp(gw: GatewayHandle, headers: Record<string, string>) {
  return fetch(`${gw.url}/pairings/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ target: CODE }),
  })
}

describe("pairing confirmation", () => {
  it.each([["host_exec_and_auth"], ["unclassified"]])("a list that refuses %s keeps both doors refused", async act => {
    const { gw, registry } = await start({ refuse: [act] })
    expect(JSON.parse(await (await confirmTool(gw, {})).text()).result).toMatchObject({ isError: true })
    expect((await confirmHttp(gw, { origin: gw.url })).status).toBe(403)
    expect(registry.confirmPending).not.toHaveBeenCalled()
  }, 30_000)

  it("a last valid list saved before the act existed keeps it refused when the config cannot be read", async () => {
    home = await mkdtemp(join(tmpdir(), "pairing-confirmation-"))
    vi.stubEnv("AGENTPROTO_HOME", home)
    await writeFile(join(home, "anonymous-operator-state.json"), JSON.stringify({ refuse: ["host_exec_and_auth"] }))
    resetAnonymousOperatorPolicy({ read: async () => ({ state: "unreadable", problem: "broken" }) })
    expect([...(await refusedActs())].sort()).toEqual(["device_pairing", "host_exec_and_auth"])
  })

  it("a list that refuses local_read and unclassified keeps both confirmation doors refused; config_write leaves them unchanged", async () => {
    const strict = await start({ refuse: ["local_read", "unclassified"] })
    expect(JSON.parse(await (await confirmTool(strict.gw, {})).text()).result).toMatchObject({ isError: true })
    const httpRefused = await confirmHttp(strict.gw, { origin: strict.gw.url })
    expect(httpRefused.status).toBe(403)
    expect(await httpRefused.text()).toContain("operator_proof_required")
    expect(strict.registry.confirmPending).not.toHaveBeenCalled()

    for (const door of ["tool", "http"] as const) {
      await gateway?.stop()
      gateway = undefined
      if (home) {
        await rm(home, { recursive: true, force: true })
        home = undefined
      }
      const open = await start({ refuse: ["config_write"] })
      const response = door === "tool" ? await confirmTool(open.gw, {}) : await confirmHttp(open.gw, { origin: open.gw.url })
      expect(response.status, door).toBe(200)
      await response.text()
      expect(await open.registry.list(), door).toHaveLength(1)
    }
  }, 30_000)

  it.each([
    ["an unproved tool call", "tool", false],
    ["an unproved HTTP call", "http", false],
    ["a proven session tool call", "tool", true],
    ["a proven session HTTP call", "http", true],
  ] as const)("refuses %s and keeps state pending", async (_label, door, session) => {
    const { gw, registry } = await start()
    const held = await parkHeld(gw.sessions, { toolName: "send_message", cwd: gw.workspace })
    const headers: Record<string, string> = session ? { [SESSION_TOKEN_HEADER]: mintSessionToken(held.sessionId) } : {}
    if (door === "http") headers.origin = gw.url
    const response = await (door === "tool" ? confirmTool : confirmHttp)(gw, headers)
    const text = await response.text()
    if (door === "http") expect.soft(response.status).toBe(403)
    else expect.soft(JSON.parse(text).result).toMatchObject({ isError: true })
    expect.soft(text).toContain("operator_proof_required")
    expect.soft(text).toContain("agentproto pair confirm <code>")
    expect.soft(await registry.list()).toEqual([])
    expect.soft(await registry.listPending()).toMatchObject([{ code: CODE }])
    expect.soft(registry.confirmPending).not.toHaveBeenCalled()
    expect.soft(gw.sessions.listPendingPermissions().some(p => p.id === held.pending.id)).toBe(true)
    expect(reservedActsReport().anonymousOperatorRefusals.device_pairing?.byProof).toMatchObject({ [session ? "session" : "anonymous"]: 1 })
  }, 30_000)

  it.each([
    ["the local CLI", undefined],
    ["a paired device", PAIRED_ORIGIN],
  ] as const)("accepts confirmation signed for %s", async (_label, origin) => {
    const { gw, registry } = await start()
    const body = JSON.stringify({ target: CODE })
    const proof = operatorCredentialHeaders({ url: `${gw.url}/pairings/confirm`, method: "POST", body, env: {}, ...(origin ? { origin } : {}) })
    const response = await confirmHttp(gw, { authorization: `Bearer ${gw.token}`, ...proof })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, confirmed: CODE })
    expect(await registry.list()).toHaveLength(1)
  }, 30_000)

  it("accepts a permission answer signed for a paired device", async () => {
    const { gw } = await start()
    const held = await parkHeld(gw.sessions, { toolName: "send_message", cwd: gw.workspace })
    const url = `${gw.url}/permissions/${held.pending.id}`
    const body = JSON.stringify({ decision: "approve" })
    const proof = operatorCredentialHeaders({ url, method: "POST", body, env: {}, origin: PAIRED_ORIGIN })
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${gw.token}`, ...proof }, body })
    expect(response.status).toBe(200)
    expect(gw.sessions.listPendingPermissions().some(p => p.id === held.pending.id)).toBe(false)
  }, 30_000)

  it.each([
    ["tool", "allow"],
    ["http", "allow"],
    ["http", { refuse: ["permission_answer"] }],
  ] as const)("reopens %s confirmation with policy %j", async (door, policy) => {
    const { gw, registry } = await start(policy)
    const response = await (door === "tool" ? confirmTool(gw, {}) : confirmHttp(gw, { origin: gw.url }))
    expect(response.status).toBe(200)
    await response.text()
    expect(await registry.list()).toHaveLength(1)
  }, 30_000)

  it("classifies every production caller of confirmPending", () => {
    const root = fileURLToPath(new URL("../../../../../", import.meta.url))
    const callers = globSync(["packages/*/src/**/*.{ts,tsx,js,mts,cts}", "adapters/*/src/**/*.{ts,tsx,js,mts,cts}"], { cwd: root })
      .filter(file => !file.includes("/__tests__/") && !/\.(?:test|spec)\.[^.]+$/.test(file))
      .flatMap(file => {
        const source = readFileSync(join(root, file), "utf8")
        return Array.from(source.matchAll(/(?:\.\s*confirmPending\b|\[\s*["']confirmPending["']\s*\])/g), () => file)
      })
      .sort()
    expect(callers).toEqual([
      "packages/runtime/src/devices/pairing-tools.ts",
      "packages/runtime/src/http/routes/pairings.ts",
    ])
    expect(gateActOf("pair_confirm")).toBe("device_pairing")
    expect(httpReservedActOf("POST", "/pairings/confirm")).toMatchObject({ act: "device_pairing", ownerOnly: true })
  })
})
