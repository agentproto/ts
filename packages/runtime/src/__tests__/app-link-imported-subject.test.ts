/**
 * A link-session token that reaches an `imported:` tool through `ui.toolScope` is a call from a phone, not the operator at the machine: the guard
 * judges it as `app-link:<account>` (`owner-opening:<account>` for a token obtained with an owner key, which also needs the operator's agreement),
 * the alias must be the app's, and an `ask` is refused, never opened.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { initDataRoot } from "../apps/data-markers.js"
import { createAppRegistry } from "../apps/registry.js"
import { performAppToolCall } from "../apps/tools.js"
import { importedLinkGate } from "../apps/imported-link-gate.js"
import { publicLinkClaims, validateGenericLinkClaims } from "../apps/link-token.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"

const APP = "@acme/viewer"
const OTHER = "@acme/other"
const entry = (alias: string, appId?: string) => ({ id: alias, alias, addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id: alias, type: "stdio", command: "x", args: [] }, ...(appId ? { appId } : {}) })
const HOLD = { id: "r", plane: "semantic", match: { tool: "imported:media/list" }, action: "hold" }

describe("link token claims", () => {
  it("keeps the daemon-owned names out of what a mint can set", () => {
    expect(validateGenericLinkClaims({ ownerKeyBound: "1" })).toMatch(/reserved/)
    expect(publicLinkClaims({ instance: "i", ownerKeyBound: "1", ownerKeyRef: "x" })).toEqual({ instance: "i" })
  })
})

describe("imported tools under a link token", () => {
  let tmp: string
  let registry: SessionsRegistry
  let engine: ApprovalsEngine
  let proxy: McpProxyRegistry
  let upstream: ReturnType<typeof vi.fn>
  let oldHome: string | undefined
  let apps = createAppRegistry()
  let subjects: Array<string | undefined>
  let imports: unknown[]
  let hooks: unknown[]

  const setup = (extraTools: string[] = []): void => {
    writeFileSync(join(tmp, "home", "imported-mcps.json"), JSON.stringify({ version: 1, imports }))
    writeFileSync(join(tmp, "ws", ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: hooks }))
    const dir = join(tmp, "app")
    mkdirSync(dir, { recursive: true })
    const tools = ["imported:media/list", ...extraTools]
    apps.upsertApp({ appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools, toolScope: Object.fromEntries(tools.map(t => [t, { instance: "$link.instance" }])) } } as never)
  }
  const agree = (tools: string[]): void => writeFileSync(join(tmp, "home", "config.json"), JSON.stringify({ apps: { ownerOpening: { enabled: true, telegramIds: ["42"], telegramBotIds: ["7"], importedOpen: { [APP]: { alias: "media", tools } } } } }))

  beforeEach(() => {
    apps = createAppRegistry()
    subjects = []
    imports = [entry("media", APP)]
    hooks = []
    tmp = mkdtempSync(join(tmpdir(), "link-imported-"))
    oldHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(tmp, "home")
    mkdirSync(join(tmp, "ws", ".agentproto"), { recursive: true })
    const bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    engine = createApprovalsEngine({ homeDir: join(tmp, "approvals"), sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
    proxy = new McpProxyRegistry()
    upstream = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }))
    vi.spyOn(proxy as never, "connectIfNeeded" as never).mockImplementation((async () => ({ entry: {}, client: { callTool: upstream }, tools: [], lastError: null })) as never)
    proxy.setCallGuard(createImportedCallGuard({ registry, workspace: join(tmp, "ws"), timeoutMs: 1_000, approvals: engine }))
    initDataRoot(join(tmp, "home", "app-data"))
  })
  afterEach(() => {
    if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = oldHome
    engine.dispose()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  const callImportedTool = async (alias: string, tool: string, args: Record<string, unknown>, _sid?: string, subject?: string): Promise<unknown> => {
    subjects.push(subject)
    const out = await proxy.callTool(alias, tool, args, subject ? { ownerOpening: subject } : undefined)
    if (!out.ok) throw new Error(out.error)
    return out.result
  }
  const GUEST = { instance: "i1", telegramUserId: "42" }
  const OWNER_KEY = { ...GUEST, ownerKeyBound: "1" }
  const call = (tool: string, claims?: Record<string, string>) => performAppToolCall(apps, { appId: APP, tool, args: {} }, { callImportedTool }, claims)
  const text = (r: unknown) => JSON.stringify(r)

  it("a tool pinned on $link.instance with no rule passes, as the app link", async () => {
    setup()
    expect(text(await call("imported:media/list", GUEST))).toContain("done")
    expect(subjects).toEqual(["app-link:42"])
  })

  it("an ask rule is refused with no approval opened, and the message does not speak of an owner's key", async () => {
    hooks = [HOLD]
    setup()
    const res = text(await call("imported:media/list", GUEST))
    expect(res).toContain("nothing was sent")
    expect(res).not.toContain("owner's key")
    expect(upstream).not.toHaveBeenCalled()
    expect(engine.list({ status: "pending" })).toEqual([])
  })

  it("an alias bound to another app, or to none, is refused", async () => {
    for (const list of [[entry("media", OTHER)], [entry("media")], []]) {
      imports = list
      setup()
      expect(text(await call("imported:media/list", GUEST))).toContain("is not bound to app")
    }
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each(["mcp_imported_call", "mcp_app_tool_call"])("%s is refused under a link token even when toolScope lists it", async tool => {
    setup([tool])
    expect(text(await call(tool, GUEST))).toContain("not in app")
    expect(upstream).not.toHaveBeenCalled()
  })

  it("an agreement in a file that names a key twice beside an access section is no agreement", async () => {
    setup()
    agree(["list"])
    const path = join(tmp, "home", "config.json")
    const good = readFileSync(path, "utf8")
    expect(text(await call("imported:media/list", OWNER_KEY))).toContain("done")
    writeFileSync(path, `{"access":{},"access":{},${good.slice(1)}`)
    expect(text(await call("imported:media/list", OWNER_KEY))).toContain("not agreed by the operator")
  })

  it("a token obtained with an owner key also needs the operator's agreement", async () => {
    setup()
    expect(text(await call("imported:media/list", OWNER_KEY))).toContain("not agreed by the operator")
    agree(["list2"])
    expect(text(await call("imported:media/list", OWNER_KEY))).toContain("not agreed by the operator")
    agree(["list"])
    expect(text(await call("imported:media/list", OWNER_KEY))).toContain("done")
    expect(subjects).toEqual(["owner-opening:42"])
  })

  it("with no link token the call is the operator's: four arguments, and the same rule opens an approval", async () => {
    hooks = [HOLD]
    setup()
    expect(importedLinkGate({ appId: APP, tool: "imported:media/list" }, undefined, undefined)).resolves.toEqual({ subject: undefined })
    const pending = call("imported:media/list")
    for (let i = 0; i < 100 && engine.list({ status: "pending" }).length === 0; i++) await new Promise(r => setTimeout(r, 5))
    expect(engine.list({ status: "pending" })).toHaveLength(1)
    await engine.decideByChannel(engine.list({ status: "pending" })[0]!.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "t" })
    await pending
    expect(subjects).toEqual([undefined])
  })
})
