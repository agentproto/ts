/**
 * AIP-53 owner opening, imported tools the operator agreed to (`apps.ownerOpening.importedOpen`), over the real HTTP surface.
 * An imported tool is open only when the daemon's configuration lists its exact `imported:<alias>/<tool>` for the app, the alias is bound to
 * that app in the imports file, the app lists the tool in `ui.tools` and has not closed it. The manifest can only remove.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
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

const entry = (alias: string, appId?: string, id = alias) => ({ id, alias, addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id, type: "stdio", command: "x", args: [] }, ...(appId ? { appId } : {}) })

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

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "agentproto-owner-imported-"))
    process.env.AGENTPROTO_HOME = home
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
    const registry = createAppRegistry()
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
        callImportedTool: async (alias, tool, args) => { importedCalls.push({ alias, tool, args }); return answer() },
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

  it("answers a tool the operator listed, with its arguments, and nothing else", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      expect(await outcome(await call(base, key, "imported:media/list", { limit: 3 }))).toBe("ran")
      expect(importedCalls).toEqual([{ alias: "media", tool: "list", args: { limit: 3 } }])
      expect(await outcome(await call(base, key, "imported:media/read", { id: "a" }))).toBe("ran")
      // A tool of the same import that is not listed, a near name, a tool of another alias.
      for (const tool of ["imported:media/write", "imported:media/secret", "imported:media/list2", "imported:media/lis", "imported:media/List", "imported:other/list"]) {
        expect(await outcome(await call(base, key, tool)), tool).toBe("host_only")
      }
      expect(importedCalls).toHaveLength(2)
      // The audit line says why: not agreed, or not even in ui.tools (a near name the app never listed).
      expect(reasons()).toEqual(["host_only:closed_imported", "host_only:closed_imported", "host_only:closed_imported", "host_only:closed_not_in_ui_tools", "host_only:closed_not_in_ui_tools", "host_only:closed_imported"])
    })
  })

  it("stays closed with no agreement, whatever the manifest says", async () => {
    importedOpen = undefined
    remote = { open: ["imported:media/list"] }
    await withServer(async base => {
      const key = await openKey(base)
      expect(await outcome(await call(base, key, "imported:media/list"))).toBe("host_only")
      expect(importedCalls).toEqual([])
      expect(reasons()).toEqual(["host_only:closed_imported"])
    })
  })

  it("an agreement for another app, or a wrong form, opens nothing for this one", async () => {
    importedOpen = { [OTHER]: { alias: "media", tools: ["list"] } }
    await withServer(async base => {
      const key = await openKey(base)
      expect(await outcome(await call(base, key, "imported:media/list"))).toBe("host_only")
    })
    importedOpen = { [APP]: { alias: "media", tools: ["list", "*"] } }
    await withServer(async base => {
      // The whole opening is closed by a wrong form: not even the key can be issued.
      const res = await post(base, `/apps/${APP}/open/telegram/exchange`, { initData: proof() })
      expect(res.status).toBeGreaterThanOrEqual(400)
    })
    expect(importedCalls).toEqual([])
  })

  it("the manifest cannot widen the agreement: ui.remote.open adds nothing, an unlisted ui.tools entry is closed", async () => {
    remote = { open: ["imported:media/write", "imported:media/list2"] }
    uiTools = uiTools.filter(t => t !== "imported:media/read")
    await withServer(async base => {
      const key = await openKey(base)
      expect(await outcome(await call(base, key, "imported:media/write"))).toBe("host_only")
      expect(await outcome(await call(base, key, "imported:media/list2"))).toBe("host_only")
      // Agreed by the operator, but the app does not list it in ui.tools.
      expect(await outcome(await call(base, key, "imported:media/read"))).toBe("host_only")
      expect(await outcome(await call(base, key, "imported:media/list"))).toBe("ran")
    })
  })

  it("ui.remote.close removes an agreed tool", async () => {
    remote = { close: ["imported:media/list"] }
    await withServer(async base => {
      const key = await openKey(base)
      expect(await outcome(await call(base, key, "imported:media/list"))).toBe("host_only")
      expect(await outcome(await call(base, key, "imported:media/read"))).toBe("ran")
      expect(reasons()).toEqual(["host_only:closed_closed_by_app"])
    })
  })

  it("an alias the app does not own stays closed: unbound, owned by another app, absent, or ambiguous", async () => {
    for (const list of [
      [entry("media")],
      [entry("media", OTHER)],
      [entry("other", OTHER)],
      [entry("media", APP), entry("dup", OTHER, "media")],
    ]) {
      imports = list
      await withServer(async base => {
        const key = await openKey(base)
        expect(await outcome(await call(base, key, "imported:media/list")), JSON.stringify(list)).toBe("host_only")
      })
    }
    expect(importedCalls).toEqual([])
  })

  it("the host's closed set wins: the tools that call imports by name stay closed with an agreement and a ui.tools entry", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      for (const tool of ["mcp_imported_call", "mcp_imported_tool_list"]) expect(await outcome(await call(base, key, tool, { alias: "media", toolName: "list" })), tool).toBe("host_only")
      expect(await outcome(await call(base, key, "app_tool_call", { tool: "mcp_imported_call", args: {} }))).toBe("host_only")
      expect(importedCalls).toEqual([])
    })
  })

  it("an envelope is judged on the inner tool, with the same agreement", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      expect(await outcome(await call(base, key, "app_tool_call", { tool: "imported:media/list", args: {} }))).toBe("ran")
      expect(await outcome(await call(base, key, "app_tool_call", { tool: "imported:media/write", args: {} }))).toBe("host_only")
    })
  })

  it("an agreement removed while a key lives refuses the next call", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      expect(await outcome(await call(base, key, "imported:media/list"))).toBe("ran")
      importedOpen = undefined
      expect(await outcome(await call(base, key, "imported:media/list"))).toBe("host_only")
      importedOpen = { [APP]: { alias: "media", tools: ["read"] } }
      expect(await outcome(await call(base, key, "imported:media/list"))).toBe("host_only")
      expect(await outcome(await call(base, key, "imported:media/read"))).toBe("ran")
      expect(importedCalls.map(c => c.tool)).toEqual(["list", "read"])
    })
  })

  it("an answer over the bound is replaced, and a credential in a URL is removed", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      answer = () => ({ content: [{ type: "text", text: "see https://u:pw@h.example/x?token=zzz&page=2" }] })
      const clean = await (await call(base, key, "imported:media/list")).text()
      expect(clean).not.toContain("pw@")
      expect(clean).not.toContain("zzz")
      answer = () => ({ content: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }] })
      const big = await call(base, key, "imported:media/list")
      expect(big.status).toBe(502)
      expect(await big.json()).toEqual({ ok: false, error: "result_too_large" })
    })
  })

  it("an imported tool's answer comes back without the link token or the button value it holds", async () => {
    const mac = "c3".repeat(32)
    const payload = Buffer.from(JSON.stringify({ v: 1, kind: "session" })).toString("base64url")
    const values = [`${payload}.${mac}`, `obv1.${payload}.${mac}`]
    await withServer(async base => {
      const key = await openKey(base)
      answer = () => ({ content: [{ type: "text", text: `see ${values.join(" ")} end` }], structuredContent: { [values[0]!]: values[1] } })
      const body = await (await call(base, key, "imported:media/list")).text()
      expect(body).not.toContain(mac)
      expect(body).toContain("see [removed] [removed] end")
    })
  })
})
