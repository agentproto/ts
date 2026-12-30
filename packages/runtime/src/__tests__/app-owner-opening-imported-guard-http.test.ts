/**
 * AIP-53 owner opening, imported tools the operator agreed to (`apps.ownerOpening.importedOpen`), over the real HTTP surface.
 * An imported tool is open only when the daemon's configuration lists its exact `imported:<alias>/<tool>` for the app, the alias is bound to
 * that app in the imports file, the app lists the tool in `ui.tools` and has not closed it. The manifest can only remove.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { initDataRoot } from "../apps/data-markers.js"
import { createAppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import { readOwnerOpeningSetting, type OwnerOpeningSetting } from "../apps/owner-opening/settings.js"
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createCallGate, installCallGate } from "../approvals/call-gate/index.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { applyAppImportBinding, releaseAppImportBinding } from "../apps/import-binding.js"
import { addImport, removeImport, loadImportedMcps, saveImportedMcps } from "../mcp/imports.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"
import { testButtonValue } from "./helpers/owner-button-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const APP = "@acme/viewer"
const OTHER = "@acme/other"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
const noopConversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id })
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })
const mcpServerFactory = async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server
const fakePtyFactory = (): PtyFactory => (): PtyProcess => ({ pid: 1, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} })

let seq = 0
const proof = (): string => signProof({ ...proofFields({ userId: 42 }), query_id: `imp${++seq}` }, BOT, keys)

let LOG = ""
const FAKE = fileURLToPath(new URL("./app-owner-opening-fake-mcp.mjs", import.meta.url))
const snap = (id: string) => ({ id, name: id, source: "manual", scope: "manual", type: "stdio", command: process.execPath, args: [FAKE, id, LOG] }) as never
const entry = (alias: string, appId?: string, id = alias) => ({ id, alias, addedAt: "2026-01-01T00:00:00.000Z", resolve: "snapshot", snapshot: snap(id), ...(appId ? { appId } : {}) })
const ran = (): Array<{ server: string; tool: string; args: Record<string, unknown> }> => existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : []

describe("owner opening: imported tools the operator agreed to", () => {
  let home: string
  const savedHome = process.env.AGENTPROTO_HOME
  let importedOpen: unknown
  let uiTools: string[]
  let remote: Record<string, unknown>
  let imports: unknown[]
  let importedCalls: Array<{ alias: string; tool: string; args: Record<string, unknown> }>
  let audit: OwnerAuditEntry[]
  let answer: () => unknown
  let proxy: McpProxyRegistry
  let engine: ApprovalsEngine
  let guard: Record<string, unknown>
  let hooks: unknown[]
  let rules: unknown
  let registryRef: ReturnType<typeof createAppRegistry>

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "agentproto-owner-imported-"))
    process.env.AGENTPROTO_HOME = home
    LOG = join(home, "calls.jsonl"); guard = {}; hooks = []; rules = undefined
    importedOpen = { [APP]: { alias: "media", tools: ["list", "read"] } }
    uiTools = ["imported:media/list", "imported:media/read", "imported:media/list2", "imported:media/write", "imported:media/secret", "imported:other/list", "mcp_imported_call"]
    remote = {}
    imports = [entry("media", APP), entry("other", OTHER)]
    importedCalls = []
    answer = () => ({ content: [{ type: "text", text: "ok" }] })
  })
  afterEach(async () => {
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    await rm(home, { recursive: true, force: true })
  })

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    initDataRoot(join(home, "app-data")) // the operator's one-time step: an app's calls need an initialized data root
    await writeFile(join(home, "imported-mcps.json"), JSON.stringify({ version: 1, imports }))
    audit = []
    const ws = join(home, "ws"); mkdirSync(join(ws, ".agentproto"), { recursive: true })
    if (hooks.length) writeFileSync(join(ws, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: hooks }))
    const bus = createSessionEventBus()
    engine = createApprovalsEngine({ homeDir: join(home, "approvals"), sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
    const gate = rules === undefined ? undefined : createCallGate({ loadRules: async () => ({ input: { sealed: parseRulesBlock(rules), unsealed: { state: "absent" } } as never, sealMissing: false }), chainOf: () => ({ agent: {}, launchers: [] }) as never, attestedOperatorOf: () => undefined, findApprovalForCall: q => engine.findApprovalForCall(q), findRefusal: q => engine.findRefusal(q) })
    installCallGate(gate as never)
    proxy = new McpProxyRegistry()
    proxy.setCallGuard(createImportedCallGuard({ registry: { get: () => undefined } as never, workspace: ws, approvals: engine, toolModes: {}, ...guard }))
    const registry = createAppRegistry(); registryRef = registry
    const dir = await mkdtemp(join(tmpdir(), "agentproto-owner-imported-app-"))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body>app</body></html>")
    registry.upsertApp({ appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: uiTools, remote } } as never)
    const sessions = createSessionsRegistry({ persist: false, spawnPty: fakePtyFactory() })
    const port = await freePort()
    const opts: RuntimeHttpServerOptions = {
      port,
      auth: { mode: "bearer", token: "tunnel-bearer-secret" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      sessions,
      resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
      ptyEnabled: true,
      appRegistry: registry,
      appToolCallDeps: {
        dispatchTool: async () => ({ ok: true }),
        callImportedTool: async (alias, tool, args, _sid, owner) => { importedCalls.push({ alias, tool, args }); void answer; const out = await proxy.callTool(alias, tool, args, owner ? { ownerOpening: owner } : undefined); if (!out.ok) throw new Error(out.error); return out.result },
      },
      // The setting is read through the same strict reader as the configuration file, and afresh at every call.
      ownerOpening: {
        readSetting: async (): Promise<OwnerOpeningSetting> => readOwnerOpeningSetting({ ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT], ...(importedOpen !== undefined ? { importedOpen } : {}) } }),
        telegramPublicKey: keys.publicKey,
        audit: e => audit.push(e),
        postLimits: { perClient: 1000, refusedOverall: 100000 },
      },
    }
    const http = await startHttpServer(opts)
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      installCallGate(undefined as never); engine.dispose(); await (proxy as never as { shutdown?: () => Promise<void>; closeAll?: () => Promise<void> }).shutdown?.()
      await http.stop()
      sessions.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  }

  const post = (base: string, path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) })
  async function openKey(base: string): Promise<string> {
    const ex = (await (await post(base, `/apps/${APP}/open/telegram/exchange`, { initData: proof(), button: testButtonValue(APP) })).json()) as { code: string }
    return ((await (await post(base, `/apps/${APP}/open/telegram/key`, { code: ex.code })).json()) as { key: string }).key
  }
  const call = (base: string, key: string, tool: string, args: Record<string, unknown> = {}) =>
    fetch(`${base}/apps/${APP}/tool-call`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": key }, body: JSON.stringify({ tool, args }) })
  /** "ran" for a call that reached the import, or the status and error code. */
  async function outcome(res: Response): Promise<string> {
    if (res.status === 403) return (JSON.parse(await res.text()) as { error: string }).error
    if (res.status !== 200) return `${res.status}`
    return (await res.text()).includes("call_failed") ? "call_failed" : "ran"
  }
  const reasons = (): string[] => audit.filter(e => !e.ok && e.route === "call").map(e => e.reason ?? "")

  const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
  const HOLD = { id: "hold", plane: "semantic", match: { tool: "imported:media/list" }, action: "approve" }
  it("control: agreed tool runs through the real proxy", async () => {
    await withServer(async base => { const key = await openKey(base); expect(await outcome(await call(base, key, "imported:media/list", { id: "1" }))).toBe("ran"); expect(ran()).toHaveLength(1) })
  })
  it("a hooks rule that asks: the key must be refused with no approval opened", async () => {
    hooks = [HOLD]
    await withServer(async base => {
      const key = await openKey(base)
      const p = call(base, key, "imported:media/list", { id: "1" })
      await wait(800)
      const pending = engine.list({ status: "pending" })
      // The key's right is withdrawn while the request waits; then the operator says yes.
      importedOpen = undefined
      if (pending[0]) await engine.decideByChannel(pending[0].id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "t", actorId: "owner" } as never).catch(() => undefined)
      const r = await Promise.race([p.then(outcome), wait(4000).then(() => "still waiting")])
      expect(pending.length).toBe(0)
      expect(r).not.toBe("still waiting")
      // The refusal is in the audit, with a fixed word.
      expect(audit.some(e => e.route === "call" && !e.ok && e.tool === "imported:media/list" && e.reason === "imported_guard_needs_approval")).toBe(true)
    })
  }, 20000)
  const CASES: Array<[string, Record<string, unknown>, string]> = [
    ["agreed tool, explicit allow", { "media/list": "allow" }, "ran"],
    ["star allow, tool deny", { "*": "allow", "media/list": "deny" }, "refused"],
    ["star allow, tool ask", { "*": "allow", "media/list": { decision: "ask", approver: ["owner"] } }, "refused"],
    ["tool ask only", { "media/list": { decision: "ask", approver: ["owner"] } }, "refused"],
    ["native deny id", { "*": "allow", "agentproto/imported:media/list": "deny" }, "any"],
  ]
  for (const [name, block, want] of CASES) it(`approvals.rules: ${name}`, async () => {
    rules = { defaults: { rules: block } }
    await withServer(async base => {
      const key = await openKey(base)
      const r = await Promise.race([call(base, key, "imported:media/list", { id: "1" }).then(outcome), wait(1500).then(() => "still waiting")])
      const pending = engine.list({ status: "pending" })
      if (want === "ran") expect(r).toBe("ran")
      if (want === "refused") { expect(ran()).toHaveLength(0); expect(pending.length).toBe(0); expect(r).not.toBe("still waiting") }
      // A refusal by a rule, `deny` included, is audited as the guard's refusal, not as a failed call.
      if (want === "refused") expect(audit.some(e => e.route === "call" && !e.ok && e.tool === "imported:media/list" && e.reason === (name.endsWith("deny") ? "imported_guard_refused" : "imported_guard_needs_approval"))).toBe(true)
    })
  }, 20000)
  it("a `bypass` line, reserved to the owner, does not serve the key", async () => {
    guard = { toolModes: { "media/list": { mode: "bypass" } } }; hooks = [HOLD]
    await withServer(async base => {
      const key = await openKey(base)
      const r = await Promise.race([call(base, key, "imported:media/list", { id: "1" }).then(outcome), wait(2500).then(() => "still waiting")])
      expect(ran()).toHaveLength(0)
    })
  }, 20000)

})
