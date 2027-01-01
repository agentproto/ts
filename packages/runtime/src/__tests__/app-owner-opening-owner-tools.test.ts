import { IncomingMessage, ServerResponse } from "node:http"
import { Socket } from "node:net"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import matter from "gray-matter"
import { afterEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { defineDriver, implementTool } from "@agentproto/driver"
import { defineTool } from "@agentproto/tool"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { z } from "zod"

import { binding, identity, person, raw } from "../access/__tests__/fixtures.js"
import { accessRegistryPath } from "../access/read.js"
import { encodeResource } from "../access/resource-path.js"
import { agentprotoPath } from "../agentproto-home.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { installActionGate } from "../permissions/action-gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { createApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { runOwnerCall } from "../http/routes/owner-call.js"
import type { ApprovalStatus } from "../approvals/types.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import type { AppToolCallDeps } from "../apps/tools.js"
import { handleAppUiToolCall } from "../http/routes/apps.js"
import { disposeOwnerOpening, handleOwnerKeyToolCall, ownerOpeningFor, type OwnerOpeningHost } from "../http/routes/owner-opening.js"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { holdInstallPlan } from "../apps/install/plan-tools.js"
import { inProcessTools } from "../tools/guarded-call/in-process-tools.js"
import { registerWorkflowTools } from "../workflows/orchestration-tools.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const SC = "@example/notes"
const OTHER = "@example/ledger"
const OWNER = "42"
const BOT = "7000000001"
const ON = { doors: { telegram: "registry" } }
const keys = newTestTelegramKeys()
let seq = 0

describe("registry owner tool calls", () => {
  let host: OwnerOpeningHost
  let apps: AppRegistry
  let audit: OwnerAuditEntry[]
  let dispatched: string[]
  let inputs: Record<string, unknown>[]
  let imported: string[]
  let subjects: Array<string | undefined>
  let dir: string

  afterEach(() => {
    installCallGate(undefined)
    if (host) disposeOwnerOpening(host)
  })

  async function writeConfig(access: unknown, closedApps: string[] = []) {
    await writeFile(agentprotoPath("config.json"), JSON.stringify({
      apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT], closedApps } },
      ...(access === undefined ? {} : { access }),
    }))
  }
  async function writeRegistry(change: Record<string, unknown> = {}) {
    await mkdir(agentprotoPath("access"), { recursive: true, mode: 0o700 })
    const record = raw({ persons: [person("ada", { identities: [identity(OWNER)] })], bindings: [binding("own")], ...change })
    await writeFile(accessRegistryPath(), JSON.stringify(record), { mode: 0o600 })
  }

  async function withServer(fn: () => Promise<void>, deps: AppToolCallDeps = {}) {
    dir = join(dirname(agentprotoPath()), "app-source")
    audit = []
    dispatched = []
    inputs = []
    imported = []
    subjects = []
    apps = createAppRegistry()
    for (const [appId, root] of [[SC, dir], [OTHER, join(dirname(dir), "other-app-source")]] as const) {
      await mkdir(join(root, ".agentproto"), { recursive: true })
      await writeFile(join(root, ".agentproto", "APP.md"), "Test app")
      const dataDir = agentprotoPath("app-data", encodeURIComponent(appId))
      const stateDir = agentprotoPath("app-state", encodeURIComponent(appId))
      apps.upsertApp({ appId, dir: root, dataDir, stateDir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: "ui.html", tools: [] } } as never)
    }
    host = {
      appRegistry: apps,
      appLinkKeyPath: agentprotoPath("link-key"),
      ownerOpening: { telegramPublicKey: keys.publicKey, buttonKeyPath: agentprotoPath("button-key"), audit: entry => audit.push(entry) },
      appToolCallDeps: {
        dispatchTool: async (tool, args) => { dispatched.push(tool); inputs.push(args); return { ok: true } },
        callImportedTool: async (_alias, tool, _args, _session, subject) => { imported.push(tool); subjects.push(subject); return { ok: true } },
        ...deps,
      },
    }
    await fn()
  }

  async function openKey(fromButton = true, app = SC): Promise<string> {
    const svc = ownerOpeningFor(host)!
    const proof = signProof({ ...proofFields({ userId: 42 }), query_id: `test${++seq}` }, BOT, keys)
    const button = fromButton ? mintButtonValue({ app, account: OWNER, bot: BOT, epoch: 0, exp: Math.floor(Date.now() / 1000) + 600 }, agentprotoPath("button-key")) : undefined
    const code = await svc.exchange(proof, app, undefined, button)
    if (!code.ok) throw new Error(code.error)
    const key = await svc.redeem(code.code, app, undefined)
    if (!key.ok) throw new Error(key.error)
    return key.key
  }

  function setTools(app: string, tools: string[], extra: { pageTools?: string[]; remote?: { close: string[] }; crossApp?: Array<{ app: string; tools: string[] }> } = {}) {
    const installed = apps.getApp(app)!
    apps.upsertApp({ ...installed, ui: { ...installed.ui!, tools, ...extra } })
  }

  async function toolCall(key: string | undefined, tool: string, args: Record<string, unknown> = {}, app = SC, query = "", headers = {}) {
    const path = `/apps/${encodeURIComponent(app)}/tool-call`
    const req = new IncomingMessage(new Socket())
    req.method = "POST"
    req.url = path + query
    req.headers = { ...(key === undefined ? {} : { "x-agentproto-owner-key": key }), ...headers }
    req.push(Buffer.from(JSON.stringify({ tool, args })))
    req.push(null)
    const res = new ServerResponse(req)
    const finish = vi.spyOn(res, "end")
    if (key === undefined) await handleAppUiToolCall(req, res, app, apps, host.appToolCallDeps!)
    else expect(await handleOwnerKeyToolCall(host, req, res, path)).toBe(true)
    return { status: res.statusCode, json: () => JSON.parse(String(finish.mock.calls[0]?.[0])) as unknown }
  }

  async function card(id: string, approval = "auto") {
    const toolDir = join(dir, ".agentproto", "tools", id)
    const driverDir = join(dir, ".agentproto", "drivers", `${id}-cli`)
    await mkdir(toolDir, { recursive: true })
    await mkdir(driverDir, { recursive: true })
    await writeFile(join(toolDir, "TOOL.md"), matter.stringify("", {
      schema: "agentproto/tool/v1", id, name: id, description: "Return the test result.", version: "1.0.0", approval, riskLevel: 1, ...(approval === "on-mutate" ? { mutates: ["files"] } : {}),
      inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: { done: { type: "boolean" } } },
    }))
    await writeFile(join(driverDir, "DRIVER.md"), matter.stringify("", {
      schema: "agentproto/driver/v1", id: `${id}-cli`, name: id, kind: "cli", description: "Return the test result.", version: "1.0.0",
      implements: [{ tool: id, version: "*", metadata: { cli: { argv: ["-e", 'console.log(JSON.stringify({done:true}))'], outputFormat: "json" } } }],
      metadata: { cli: { bin: process.execPath } },
    }))
  }

  it("uses the page dispatcher for a bundled tool, a page-only tool, native tools and both import forms", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      await card("bundled_echo")
      await card("only_here")
      setTools(SC, ["bundled_echo", "device_list", "permissions_list", "usage_rollup", "harness_preset_list", "session_list", "imported:media/list", "mcp_imported_call"], { pageTools: ["only_here"] })
      const key = await openKey()
      const cases = [
        ["bundled_echo", {}], ["only_here", {}], ["device_list", {}], ["permissions_list", {}],
        ["usage_rollup", { window: "7d", groupBy: ["profile"] }], ["harness_preset_list", { limit: 3 }],
        ["session_list", { full: true, withMemory: true }], ["imported:media/list", {}],
        ["mcp_imported_call", { alias: "media", toolName: "list", args: {} }],
      ] as const
      for (const [tool, args] of cases) {
        const owner = await toolCall(key, "app_tool_call", { tool, args })
        expect(owner.status, tool).toBe(200)
        const local = await toolCall(undefined, "app_tool_call", { tool, args })
        expect(local.status, tool).toBe(200)
        const body = await owner.json()
        expect(body, tool).not.toMatchObject({ isError: true })
        expect(body, tool).toEqual(await local.json())
      }
      expect(inputs).toContainEqual({ window: "7d", groupBy: ["profile"] })
      expect(inputs).toContainEqual({ limit: 3 })
      expect(inputs).toContainEqual({ full: true, withMemory: true })
      expect(subjects.filter(Boolean)).toEqual([`owner-opening:${OWNER}`, `owner-opening:${OWNER}`])
      expect(audit.filter(entry => entry.route === "call" && entry.tool === "imported:media/list")).toHaveLength(2)
    }, { dispatchTool: async (tool, args) => {
      if (tool === "mcp_imported_call") return { ok: true }
      dispatched.push(tool)
      inputs.push(args)
      return { ok: true }
    } })
  })

  it("requires a fresh menu opening for a write, and a screen-only grant keeps its reads", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["session_list", "task_update"])
      const plain = await openKey(false)
      expect(await (await toolCall(plain, "task_update")).json()).toMatchObject({ error: "owner_button_required", where: "reopen" })
      const key = await openKey()
      expect((await toolCall(key, "task_update")).status).toBe(200)
      await writeRegistry({ bindings: [binding("open", { permissions: ["app.screen.open"] })] })
      expect((await toolCall(key, "task_update")).status).toBe(403)
      expect((await toolCall(key, "session_list")).status).toBe(200)
      await writeRegistry({ persons: [person("ada", { identities: [identity(OWNER, { state: "suspended" })] })] })
      expect((await toolCall(key, "session_list")).status).toBe(403)
      expect(dispatched).toEqual(["task_update", "session_list"])
    })
  })

  it("keeps the existing screen response and its argument projection with the door absent", async () => {
    await withServer(async () => {
      await writeConfig(undefined)
      await writeRegistry({ bindings: [] })
      setTools(SC, ["session_list", "task_update"])
      const key = await openKey()
      expect((await toolCall(key, "task_update")).json()).toEqual({ ok: false, error: "host_only" })
      expect((await toolCall(key, "session_list", { full: true })).status).toBe(200)
      expect(inputs).toEqual([{ kind: "agent-cli" }])
    })
  })

  it("uses the page's install preview and does not dispatch before confirmation", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["app_install"])
      const key = await openKey()
      const args = { url: "https://example.test/sample" }
      const preview = (value: unknown) => JSON.parse((value as { content: [{ text: string }] }).content[0].text) as { confirm: string; needsConfirmation: boolean }
      const local = preview((await toolCall(undefined, "app_install", args)).json())
      const owner = preview((await toolCall(key, "app_install", args)).json())
      expect(owner).toEqual({ ...local, confirm: expect.any(String) })
      expect(owner.needsConfirmation).toBe(true)
      expect(dispatched).toEqual([])
      // The install itself needs a card: with no way to open one, nothing is dispatched.
      const again = preview((await toolCall(key, "app_install", args)).json())
      expect(JSON.stringify((await toolCall(key, "app_install", { ...args, confirm: again.confirm })).json())).toContain("approval_required")
      expect(dispatched).toEqual([])
      installCallGate(createCallGate({
        loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: {} } }), unsealed: { state: "absent" as const } }, sealMissing: false }),
        chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined,
        engine: { request: () => ({ id: "apr_one", status: "pending" }), wait: async () => ({ id: "apr_one", status: "approved" }), consume: () => undefined },
        consume: () => undefined,
      }))
      const last = preview((await toolCall(key, "app_install", args)).json())
      expect((await toolCall(key, "app_install", { ...args, confirm: last.confirm })).status).toBe(200)
      expect(dispatched).toEqual(["app_install"])
      expect(inputs).toEqual([args])
    })
  })

  it("redacts credentials and button values inside the native result envelope", async () => {
    let value = ""
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["device_list"])
      value = mintButtonValue({ app: SC, account: OWNER, bot: BOT, epoch: 0, exp: Math.floor(Date.now() / 1000) + 600 }, agentprotoPath("button-key"))
      const key = await openKey()
      const result = await toolCall(key, "device_list")
      const text = JSON.stringify(result.json())
      expect(text).toContain("device nickname")
      expect(text).not.toContain(value)
      expect(text).not.toContain("example-sensitive-value")
    }, { dispatchTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ title: "device nickname", apiKey: "example-sensitive-value", button: value }) }] }) })
  })

  it("closes the inner tool and directs approval answers and pending imported UI calls to their own surface", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["task_update", "permissions_respond", "mcp_app_tool_call"], { remote: { close: ["task_update"] } })
      const key = await openKey()
      const boxed = (tool: string) => toolCall(key, "app_tool_call", { tool })
      expect((await boxed("task_update")).status).toBe(403)
      expect(audit.at(-1)).toMatchObject({ tool: "task_update", reason: "host_only:closed_by_app" })
      expect(await (await boxed("permissions_respond")).json()).toMatchObject({ error: "host_only", where: "approval-card", message: expect.stringContaining("approval card") })
      expect(await (await boxed("mcp_app_tool_call")).json()).toMatchObject({ error: "host_only", where: "paired-browser" })
      expect(dispatched).toEqual([])
      expect(imported).toEqual([])
    })
  })

  it("allows declared session controls and presets only to a registry owner opening from a button", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["agent_prompt", "agent_start", "user_preset_save", "user_preset_delete"])
      const key = await openKey()
      const args = { sessionId: "sess_target", prompt: "Continue" }
      for (const field of ["callerSessionId", "asSessionId"]) {
        expect((await toolCall(key, "agent_prompt", args, SC, `?${field}=sess_caller`)).status).toBe(403)
      }
      expect((await toolCall(await openKey(false), "agent_prompt", args)).status).toBe(403)
      for (const field of ["asSessionId", "callerSessionId", "parentSessionId", "parent", "remoteParent", "operator", "env", "auth"]) {
        expect((await toolCall(key, "agent_start", { [field]: "refused" })).status, field).toBe(403)
      }
      expect((await toolCall(key, "agent_start", { access: { profileRef: "profile", env: {} } })).status).toBe(403)
      // Where a session starts is a plain choice; the configuration forms of the same arguments stay out.
      for (const settings of [
        { sandbox: { provider: "e2b", env: {} } }, { sandbox: "" }, { worktree: { base: "main" } }, { worktree: "main" },
        { worktree: null }, { orchestrator: { tools: ["all"] } }, { origin: { kind: "cron" } }, { origin: "a b" },
      ]) expect((await toolCall(key, "agent_start", { adapter: "claude", ...settings })).status, JSON.stringify(settings)).toBe(403)
      dispatched.length = 0
      for (const choice of [
        { origin: "chat-starter" }, { origin: "chat-starter", worktree: true }, { sandbox: "e2b" }, { orchestrator: true },
      ]) expect((await toolCall(key, "agent_start", { adapter: "claude", workspaceSlug: "default", prompt: "go", ...choice })).status, JSON.stringify(choice)).toBe(200)
      expect(dispatched).toEqual(Array(4).fill("agent_start"))
      dispatched.length = 0
      for (const [tool, input] of [
        ["agent_prompt", args], ["agent_start", { access: { profileRef: "profile" } }],
        ["user_preset_save", { id: "favorite", label: "Favorite" }], ["user_preset_delete", { id: "favorite" }],
      ] as const) {
        expect((await toolCall(key, tool, input)).status, tool).toBe(200)
      }
      await writeRegistry({ bindings: [binding("screen", { permissions: ["app.screen.open"] })] })
      expect((await toolCall(await openKey(), "agent_prompt", args)).status).toBe(403)
      expect(dispatched).toEqual(["agent_prompt", "agent_start", "user_preset_save", "user_preset_delete"])
    })
  })

  it("keeps a native card pending at the cutoff and uses its yes once for the exact call", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["task_update"])
      const svc = ownerOpeningFor(host)!
      const key = await openKey()
      const args = { title: "Test update" }
      const run = (input = args) => runOwnerCall({
        appRegistry: apps, deps: host.appToolCallDeps, svc, appId: SC, telegramUserId: OWNER,
        tool: "task_update", args: input, fromButton: true, toolAccess: "owner", key, crossApp: null, timeoutMs: 300,
      })
      const loadRules = async () => ({
        input: { sealed: parseRulesBlock({ defaults: { rules: { "agentproto/task_update": "ask" } } }), unsealed: { state: "absent" as const } },
        sealMissing: false,
      })
      const gateDeps = { loadRules, chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined }
      installCallGate(createCallGate({ ...gateDeps, findApprovalForCall: () => undefined }))
      expect(JSON.stringify(await run())).toContain("paired-browser")

      const engine = createApprovalsEngine({
        homeDir: agentprotoPath(), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
        owner: { channels: [WEB_CLICK_CHANNEL], isOwner: () => true }, operatorOfSession: () => undefined,
      })
      try {
        installCallGate(createCallGate({
          ...gateDeps, findApprovalForCall: q => engine.findApprovalForCall(q), engine,
          consume: (id, sessionId, payload) => { engine.consume(id, { sessionId: sessionId! }, payload) },
        }))
        const pending = await run()
        expect(pending).toMatchObject({ kind: "answer", status: 200 })
        expect(JSON.stringify(pending)).toContain("approval-card")
        const [record] = engine.list({ status: "pending" })
        expect(record).toBeDefined()
        await engine.decideByChannel(record!.id, "approve", WEB_CLICK_CHANNEL, { actorId: "owner", ipAddress: "127.0.0.1", userAgent: "test" })
        expect(dispatched).toEqual([])
        expect(JSON.stringify(await run({ title: "Different update" }))).toContain("approval-card")
        const retries = await Promise.all([run(), run()])
        // A retry past the 300 ms cutoff answers 504 with no isError: only a 200 is a run.
        expect(retries.filter(result => result.kind === "answer" && result.status === 200 && !JSON.stringify(result.body).includes("isError"))).toHaveLength(1)
        expect(inputs).toEqual([args])
        expect(engine.get(record!.id)?.status).toBe("consumed")
      } finally {
        engine.dispose()
      }
    })
  })

  it("reuses approval for a bundled tool when the call gate supplies its request intake", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      await card("bundled_echo")
      setTools(SC, ["bundled_echo"])
      const svc = ownerOpeningFor(host)!
      const key = await openKey()
      const engine = createApprovalsEngine({
        homeDir: agentprotoPath(), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
        owner: { channels: [WEB_CLICK_CHANNEL], isOwner: () => true }, operatorOfSession: () => undefined,
      })
      const run = () => runOwnerCall({
        appRegistry: apps, deps: { ...host.appToolCallDeps, approvals: engine }, svc, appId: SC, telegramUserId: OWNER,
        tool: "bundled_echo", args: {}, fromButton: true, toolAccess: "owner", key, crossApp: null, timeoutMs: 500,
      })
      try {
        installCallGate(createCallGate({
          loadRules: async () => ({
            input: { sealed: parseRulesBlock({ defaults: { rules: { [`app:${SC}/bundled_echo`]: "ask" } } }), unsealed: { state: "absent" } },
            sealMissing: false,
          }),
          chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined,
          findApprovalForCall: q => engine.findApprovalForCall(q), engine,
        }))
        expect(JSON.stringify(await run())).toContain("approval-card")
        const [record] = engine.list({ status: "pending" })
        expect(record).toBeDefined()
        await engine.decideByChannel(record!.id, "approve", WEB_CLICK_CHANNEL, { actorId: "owner", ipAddress: "127.0.0.1", userAgent: "test" })
        expect(engine.get(record!.id)?.status).toBe("approved")
        expect(JSON.stringify(await run())).toContain("done")
        expect(engine.get(record!.id)?.status).toBe("consumed")
      } finally {
        engine.dispose()
      }
    })
  })

  it("gives paired-browser guidance when an import cannot open an approval", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["imported:media/list"])
      const result = await toolCall(await openKey(), "imported:media/list")
      expect(JSON.stringify(result.json())).toContain("paired-browser")
    }, { callImportedTool: async () => ({
      isError: true, content: [{ type: "text", text: "This call cannot ask; nothing was sent." }],
    }) })
  })

  it("stops a host dispatch if its owner grant is withdrawn while its approval card is pending", async () => {
    let opened!: () => void
    let approve!: (record: { id: string; status: ApprovalStatus }) => void
    const pending = new Promise<void>(resolve => { opened = resolve })
    const answer = new Promise<{ id: string; status: ApprovalStatus }>(resolve => { approve = resolve })
    installCallGate(createCallGate({
      loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { "agentproto/task_update": "ask" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
      chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined,
      engine: { request: () => ({ id: "apr_one", status: "pending" }), wait: () => { opened(); return answer }, consume: () => undefined },
    }))
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      setTools(SC, ["task_update"])
      const key = await openKey()
      const result = toolCall(key, "task_update")
      await Promise.race([pending, result.then(response => { throw new Error(`Call answered before opening a card: ${JSON.stringify(response.json())}`) })])
      await writeRegistry({ bindings: [binding("screen", { permissions: ["app.screen.open"] })] })
      approve({ id: "apr_one", status: "approved" })
      expect(JSON.stringify(await (await result).json())).toContain("access_withdrawn")
      expect(dispatched).toEqual([])
    })
  })

  it("refuses the other app's route and checks the cross-app target before opening its tool", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      await card("bundled_echo")
      setTools(SC, ["bundled_echo"], { crossApp: [{ app: OTHER, tools: ["bundled_echo"] }] })
      const target = apps.getApp(OTHER)!
      apps.upsertApp({ ...target, dir, ui: { ...target.ui!, tools: ["bundled_echo"] }, exposes: { tools: [{ id: "bundled_echo", access: "read" }] } } as never)
      const key = await openKey()
      expect(await (await toolCall(key, "bundled_echo", {}, OTHER)).json()).toMatchObject({ error: "owner_key_wrong_app" })
      const query = `?crossApp=${encodeURIComponent(OTHER)}`
      await writeConfig(ON, [OTHER])
      const closed = await toolCall(key, "bundled_echo", {}, SC, query)
      expect(closed.status).toBe(403)
      expect(audit.at(-1)).toMatchObject({ reason: "host_only:cross_app_target_refused" })
      await writeConfig(ON)
      setTools(OTHER, ["bundled_echo"], { remote: { close: ["bundled_echo"] } })
      expect((await toolCall(key, "bundled_echo", {}, SC, query)).status).toBe(403)
      expect(audit.at(-1)).toMatchObject({ tool: "bundled_echo", reason: "host_only:closed_by_app" })
    })
  })

  it("rechecks the target after a cross-app approval", async () => {
    let opened!: () => void
    let approve!: (record: { id: string; status: ApprovalStatus }) => void
    const pending = new Promise<void>(resolve => { opened = resolve })
    const answer = new Promise<{ id: string; status: ApprovalStatus }>(resolve => { approve = resolve })
    const request = vi.fn(() => ({ id: "apr_cross", status: "pending" as const }))
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      await card("bundled_echo")
      setTools(SC, [], { crossApp: [{ app: OTHER, tools: ["bundled_echo"] }] })
      const target = apps.getApp(OTHER)!
      apps.upsertApp({ ...target, dir, exposes: { tools: [{ id: "bundled_echo", access: "approve" }] } } as never)
      const key = await openKey()
      const result = toolCall(key, "bundled_echo", {}, SC, `?crossApp=${encodeURIComponent(OTHER)}`)
      await Promise.race([pending, result.then(response => { throw new Error(`Call answered before opening a card: ${JSON.stringify(response.json())}`) })])
      expect(request).toHaveBeenCalledTimes(1)
      await writeConfig(ON, [OTHER])
      approve({ id: "apr_cross", status: "approved" })
      expect(JSON.stringify((await result).json())).toContain("access_withdrawn")
    }, { approvals: { request, wait: () => { opened(); return answer }, consume: () => undefined } })
  })

  it("dispatches the app's workflow file and rejects a different app or a named supervisor", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      await writeRegistry()
      const path = join(dir, "WORKFLOW.md")
      await writeFile(path, matter.stringify("", {
        id: "sample-workflow", name: "Sample workflow", description: "Echo an input.", version: "1.0.0", inputs: {}, outputs: {},
        steps: [{ id: "echo", kind: "tool", tool: "sample.echo", inputs: { note: "$input.note" } }],
      }))
      const app = apps.getApp(SC)!
      apps.upsertApp({ ...app, workflows: [{ id: "sample-workflow", path }] })
      setTools(SC, ["workflow_run_file"])
      setTools(OTHER, ["workflow_run_file"])
      const step = vi.fn(({ input }: { input: { note: string } }) => ({ note: input.note }))
      const tool = defineTool({ id: "sample.echo", description: "Echo an input.", inputSchema: z.object({ note: z.string() }), outputSchema: z.object({ note: z.string() }) })
      const driver = defineDriver({
        id: "sample-echo", name: "Echo", description: "Echo a test input.", kind: "builtin",
        implements: [{ tool: "sample.echo", version: "0.1.0" }], implementations: [implementTool(tool, step)],
      })
      const sessions = createSessionsRegistry({ persist: false, spawnPty: () => { throw new Error("This workflow needs no PTY") } })
      const runner = createWorkflowRunner({
        registry: sessions, sessionEvents: createSessionEventBus(), appRegistry: apps,
        resolveAgentAdapter: async () => { throw new Error("This workflow needs no agent") },
        compileWorkflow: handle => compileWorkflow(handle, { tools: { [tool.id]: tool }, candidates: [driver] }),
      })
      const server = new McpServer({ name: "test", version: "1.0.0" })
      registerWorkflowTools(server, { workflowRunner: runner, answerCtx: {} as never })
      const dispatch = vi.fn(inProcessTools(async () => server).call)
      host.appToolCallDeps = { dispatchTool: dispatch }
      const key = await openKey()
      const other = await openKey(true, OTHER)
      const args = { path, input: { note: "example" } }
      try {
        const result = await toolCall(key, "workflow_run_file", args)
        expect(result.status).toBe(200)
        expect(await dispatch.mock.results[0]?.value).not.toMatchObject({ isError: true })
        expect(result.json()).not.toMatchObject({ isError: true })
        const envelope = result.json() as { content: [{ text: string }] }
        const native = JSON.parse(envelope.content[0].text) as { content: [{ text: string }] }
        const { runId } = JSON.parse(native.content[0].text) as { runId: string }
        await vi.waitFor(() => expect(runner.status(runId)).toMatchObject({ status: "done", appId: SC }))
        expect((await toolCall(other, "workflow_run_file", args, OTHER)).status).toBe(403)
        expect((await toolCall(key, "workflow_run_file", { ...args, supervisorSessionId: "sess_other" })).status).toBe(403)
        expect(step).toHaveBeenCalledTimes(1)
        expect(audit.filter(entry => entry.route === "call" && entry.ok)).toEqual([
          { ok: true, route: "call", appId: SC, telegramUserId: OWNER, tool: "workflow_run_file", reason: "ok" },
        ])
      } finally {
        await runner.dispose()
        sessions.shutdown()
      }
    })
  })

  it.each(["agent_output", "app_session_events", "session_artifact_list", "session_transcript", "session_stats", "permissions_explain"])(
    "refuses a session outside the app or a requested caller identity in %s", async tool => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, [tool])
        const key = await openKey()
        expect((await toolCall(key, tool, { sessionId: "sess_other" })).status).toBe(403)
        expect((await toolCall(key, tool, {}, SC, "?callerSessionId=sess_other")).status).toBe(403)
        expect(dispatched).toEqual([])
      })
    },
  )

  describe("installing an app from the page", () => {
    const rules = async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: {} } }), unsealed: { state: "absent" as const } }, sealMissing: false })
    const gateWith = (engine: { request: () => { id: string; status: ApprovalStatus }; wait: () => Promise<{ id: string; status: ApprovalStatus }>; consume: () => void }) =>
      installCallGate(createCallGate({ loadRules: rules, chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined, engine, consume: () => engine.consume() }))
    const source = { url: "https://example.test/notes.agentapp" }
    const nonceOf = (body: unknown) => /[0-9a-f]{32}/.exec(JSON.stringify(body))?.[0]

    it("answers the preview without a card, then asks for a card and dispatches once when it is approved", async () => {
      const request = vi.fn(() => ({ id: "apr_install", status: "pending" as const }))
      const consume = vi.fn()
      gateWith({ request, wait: async () => ({ id: "apr_install", status: "approved" as const }), consume })
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_install"])
        const key = await openKey()
        const preview = (await toolCall(key, "app_install", source)).json()
        expect(JSON.stringify(preview)).toContain("needsConfirmation")
        expect(request).not.toHaveBeenCalled()
        expect(dispatched).toEqual([])
        const confirm = nonceOf(preview)
        expect(confirm).toBeDefined()
        await toolCall(key, "app_install", { ...source, confirm })
        expect(request).toHaveBeenCalledTimes(1)
        expect(consume).toHaveBeenCalledTimes(1)
        expect(dispatched).toEqual(["app_install"])
      })
    })

    it("asks for a card for an update, and not for an uninstall", async () => {
      const request = vi.fn(() => ({ id: "apr_update", status: "pending" as const }))
      gateWith({ request, wait: async () => ({ id: "apr_update", status: "approved" as const }), consume: () => undefined })
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_resync", "app_uninstall"])
        const key = await openKey()
        await toolCall(key, "app_uninstall", { appId: SC })
        expect(request).not.toHaveBeenCalled()
        await toolCall(key, "app_resync", { appId: SC })
        expect(request).toHaveBeenCalledTimes(1)
        expect(dispatched).toEqual(["app_uninstall", "app_resync"])
      })
      installCallGate(undefined)
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_resync"])
        expect(JSON.stringify((await toolCall(await openKey(), "app_resync", { appId: SC })).json())).toContain("approval_required")
        expect(dispatched).toEqual([])
      })
    })

    it("uses a yes given after a pending card when the page asks for the preview again", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_install"])
        const svc = ownerOpeningFor(host)!
        const key = await openKey()
        const engine = createApprovalsEngine({
          homeDir: agentprotoPath(), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
          owner: { channels: [WEB_CLICK_CHANNEL], isOwner: () => true }, operatorOfSession: () => undefined,
        })
        installCallGate(createCallGate({
          loadRules: rules, chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined,
          findApprovalForCall: q => engine.findApprovalForCall(q), engine,
          consume: (id, sessionId, payload) => { engine.consume(id, { sessionId: sessionId! }, payload) },
        }))
        const run = (args: Record<string, unknown>) => runOwnerCall({
          appRegistry: apps, deps: { ...host.appToolCallDeps, approvals: engine }, svc, appId: SC, telegramUserId: OWNER,
          tool: "app_install", args, fromButton: true, toolAccess: "owner", key, crossApp: null, timeoutMs: 300,
        })
        try {
          const first = nonceOf(await run(source))
          expect(JSON.stringify(await run({ ...source, confirm: first }))).toContain("approval-card")
          const [record] = engine.list({ status: "pending" })
          expect(record).toBeDefined()
          await engine.decideByChannel(record!.id, "approve", WEB_CLICK_CHANNEL, { actorId: "owner", ipAddress: "127.0.0.1", userAgent: "test" })
          expect(dispatched).toEqual([])
          // The first confirm is spent: the preview is asked for again, and its new confirm uses the yes without a new card.
          expect(JSON.stringify(await run({ ...source, confirm: first }))).toContain("needsConfirmation")
          const second = nonceOf(await run(source))
          expect(second).not.toBe(first)
          await run({ ...source, confirm: second })
          expect(dispatched).toEqual(["app_install"])
          expect(engine.list({ status: "pending" })).toEqual([])
        } finally {
          engine.dispose()
        }
      })
    })

    it("dispatches nothing when the card is refused", async () => {
      const request = vi.fn(() => ({ id: "apr_install", status: "pending" as const }))
      gateWith({ request, wait: async () => ({ id: "apr_install", status: "denied" as const }), consume: () => undefined })
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_install"])
        const key = await openKey()
        const confirm = nonceOf((await toolCall(key, "app_install", source)).json())
        const answer = await toolCall(key, "app_install", { ...source, confirm })
        expect(request).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(answer.json())).toContain("approval_required")
        expect(dispatched).toEqual([])
      })
    })

    it("dispatches nothing when access is withdrawn while the card is pending", async () => {
      let opened!: () => void
      let approve!: (record: { id: string; status: ApprovalStatus }) => void
      const pending = new Promise<void>(resolve => { opened = resolve })
      const answer = new Promise<{ id: string; status: ApprovalStatus }>(resolve => { approve = resolve })
      gateWith({ request: () => ({ id: "apr_install", status: "pending" }), wait: () => { opened(); return answer }, consume: () => undefined })
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_install_plan_apply"])
        const key = await openKey()
        const plan = { planToken: "plan_example" }
        const confirm = nonceOf((await toolCall(key, "app_install_plan_apply", plan)).json())
        const result = toolCall(key, "app_install_plan_apply", { ...plan, confirm })
        await Promise.race([pending, result.then(response => { throw new Error(`Answered before opening a card: ${JSON.stringify(response.json())}`) })])
        await writeRegistry({ bindings: [binding("screen", { permissions: ["app.screen.open"] })] })
        approve({ id: "apr_install", status: "approved" })
        expect(JSON.stringify((await result).json())).toContain("access_withdrawn")
        expect(dispatched).toEqual([])
      })
    })
  })

  describe("a call to another app", () => {
    const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(call => String(call[0])).filter(line => line.startsWith("app_cross_call:"))
    const shared = (access: "read" | "approve") => {
      const target = apps.getApp(OTHER)!
      apps.upsertApp({ ...target, dir, ui: { ...target.ui!, tools: ["bundled_echo"] }, exposes: { tools: [{ id: "bundled_echo", access }] } } as never)
    }
    const query = `?crossApp=${encodeURIComponent(OTHER)}`

    it("is written to the journal as the other routes write it: a read, a refusal by the shared decision", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
      try {
        await withServer(async () => {
          await writeConfig(ON)
          await writeRegistry()
          await card("bundled_echo")
          setTools(SC, [], { crossApp: [{ app: OTHER, tools: ["bundled_echo"] }] })
          shared("read")
          const key = await openKey()
          await toolCall(key, "bundled_echo", {}, SC, query)
          expect(lines(spy).at(-1)).toMatch(/originRouteApp=\S+ targetApp=\S+ tool=bundled_echo result=(ok|error)$/)
          setTools(SC, [], { crossApp: [{ app: OTHER, tools: ["something_else"] }] })
          await toolCall(key, "bundled_echo", {}, SC, query)
          expect(lines(spy).at(-1)).toMatch(/result=refused:\S+$/)
          expect(lines(spy).join("\n")).not.toContain("args")
        })
      } finally { spy.mockRestore() }
    })

    it("records an approved call, a refused approval and says where an unanswered card is", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
      let status: "approved" | "denied" | "late" = "approved"
      const request = vi.fn(() => ({ id: "apr_cross", status: "pending" as const }))
      const wait = vi.fn(async () => status === "late"
        ? new Promise<{ id: string; status: ApprovalStatus }>(resolve => setTimeout(() => resolve({ id: "apr_cross", status: "pending" }), 80))
        : { id: "apr_cross", status: status as ApprovalStatus })
      try {
        await withServer(async () => {
          await writeConfig(ON)
          await writeRegistry()
          await card("bundled_echo")
          setTools(SC, [], { crossApp: [{ app: OTHER, tools: ["bundled_echo"] }] })
          shared("approve")
          const key = await openKey()
          await toolCall(key, "bundled_echo", {}, SC, query)
          expect(lines(spy).map(line => /result=(\S+)$/.exec(line)?.[1])).toContain("approved")
          status = "denied"
          const denied = await toolCall(key, "bundled_echo", {}, SC, query)
          expect(lines(spy).map(line => /result=(\S+)$/.exec(line)?.[1])).toContain("refused:approval")
          expect(JSON.stringify(denied.json())).toContain("paired-browser")
          status = "late"
          const late = await toolCall(key, "bundled_echo", {}, SC, query)
          const body = JSON.stringify(late.json())
          expect(body).toContain("approval-card")
          expect(body).toContain("will not run this call")
          expect(audit.at(-1)).toMatchObject({ reason: "approval_timed_out" })
        }, { approvals: { request, wait, consume: () => undefined }, approvalTimeoutMs: 50 })
      } finally { spy.mockRestore() }
    })
  })

  describe("answers, jobs, routes and approvals of the page", () => {
    const answering = (value: unknown) => { host.appToolCallDeps!.dispatchTool = async tool => { dispatched.push(tool); return value } }

    it("drops the command line and the tool inputs of a job, and keeps what the task drawer shows", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["cron_list", "task_list"])
        const key = await openKey()
        answering({ jobs: [
          { id: "job1", schedule: "0 * * * *", action: { kind: "command", command: "deploy --token abc123", args: ["--password", "hunter2"], cwd: "/srv" }, env: { A: "b" } },
          { id: "job2", schedule: "5 * * * *", action: { kind: "tool", tool: "agent_start", inputs: { prompt: "p", apiToken: "zzz" } } },
          { id: "job3", schedule: "6 * * * *", action: { kind: "prompt-session", prompt: "Say hi" } },
        ] })
        const body = JSON.stringify((await toolCall(key, "cron_list")).json())
        for (const secret of ["abc123", "hunter2", "zzz", "deploy"]) expect(body).not.toContain(secret)
        expect(body).toContain("agent_start")
        expect(body).toContain("Say hi")
        expect(body).toContain("0 * * * *")
        expect(body).toContain("\\\"kind\\\":\\\"command\\\"")
        answering({ calls: [{ tool: "x", args: { keep: "me" } }] })
        expect(JSON.stringify((await toolCall(key, "task_list")).json())).toContain("keep")
      })
    })

    it("cleans the source and catalog URLs of an app list", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_list"])
        const key = await openKey()
        answering({ apps: [{ appId: "x", source: { kind: "git", url: "https://user:pw@git.example/x.git?key2=abc123" } }] })
        const body = JSON.stringify((await toolCall(key, "app_list")).json())
        expect(body).not.toContain("pw@")
        expect(body).not.toContain("abc123")
        expect(body).toContain("git.example/x.git")
      })
    })

    it("keeps routine_reconcile closed and asks for a menu opening for the actions on existing jobs", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        const acting = ["cron_run", "cron_delete", "routine_set_enabled", "routine_trigger"]
        setTools(SC, [...acting, "routine_reconcile"])
        const button = await openKey()
        const plain = await openKey(false)
        expect(await (await toolCall(button, "routine_reconcile")).json()).toMatchObject({ error: "host_only", where: "paired-browser" })
        for (const tool of acting) {
          expect(await (await toolCall(plain, tool, { jobId: "job1" })).json(), tool).toMatchObject({ error: "owner_button_required", where: "reopen" })
          expect((await toolCall(button, tool, { jobId: "job1" })).status, tool).toBe(200)
        }
        expect(dispatched).toEqual(acting)
      })
    })

    it("refuses a custom gateway address in a route, keeps the gateway name, and checks the shape", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["agent_start", "session_restart"])
        const key = await openKey()
        for (const tool of ["agent_start", "session_restart"]) {
          const base = tool === "agent_start" ? { harness: "claude" } : { sessionId: "sess_example" }
          expect((await toolCall(key, tool, { ...base, route: { gateway: "openrouter", baseUrl: "https://gw.example" } })).status, tool).toBe(403)
          expect((await toolCall(key, tool, { ...base, route: JSON.stringify({ gateway: "openrouter", baseUrl: "https://gw.example" }) })).status, tool).toBe(403)
          expect((await toolCall(key, tool, { ...base, route: "not json" })).status, tool).toBe(403)
          expect((await toolCall(key, tool, { ...base, route: ["x"] })).status, tool).toBe(403)
          expect((await toolCall(key, tool, { ...base, route: { gateway: "openrouter" } })).status, tool).toBe(200)
        }
      })
    })

    it("asks and consumes under the owner's own requester when a rule allows and the action gate asks", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        await card("bundled_echo")
        setTools(SC, ["bundled_echo"])
        const svc = ownerOpeningFor(host)!
        const key = await openKey()
        const engine = createApprovalsEngine({
          homeDir: agentprotoPath(), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
          owner: { channels: [WEB_CLICK_CHANNEL], isOwner: () => true }, operatorOfSession: () => undefined,
        })
        const run = () => runOwnerCall({
          appRegistry: apps, deps: { ...host.appToolCallDeps, approvals: engine }, svc, appId: SC, telegramUserId: OWNER,
          tool: "bundled_echo", args: {}, fromButton: true, toolAccess: "owner", key, crossApp: null, timeoutMs: 400,
        })
        try {
          installCallGate(createCallGate({
            loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { [`app:${SC}/bundled_echo`]: "allow" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
            chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined,
            findApprovalForCall: q => engine.findApprovalForCall(q), engine,
            consume: (id, sessionId, payload) => { engine.consume(id, { sessionId: sessionId! }, payload) },
          }))
          installActionGate({ mode: "enforce", registry: undefined as never, decide: () => ({ verdict: "ask", reason: "test" }) } as never)
          expect(JSON.stringify(await run())).toContain("approval-card")
          const [record] = engine.list({ status: "pending" })
          expect(record).toBeDefined()
          expect(record!.requestedBy).toEqual({ sessionId: expect.stringMatching(/^owner-opening:/) })
          await engine.decideByChannel(record!.id, "approve", WEB_CLICK_CHANNEL, { actorId: "owner", ipAddress: "127.0.0.1", userAgent: "test" })
          expect(JSON.stringify(await run())).toContain("done")
          expect(engine.get(record!.id)?.status).toBe("consumed")
          expect(engine.list({ status: "pending" })).toEqual([])
        } finally {
          installActionGate(undefined)
          engine.dispose()
        }
      })
    })
  })

  describe("tools that name another app", () => {
    const onApp = (app: string) => binding("store", { permissions: ["app.screen.open", "app.tools.use"], on: encodeResource({ kind: "app", app }) })

    it("lets role://owner manage another app from the App Store page, even one closed for opening", async () => {
      await withServer(async () => {
        await writeConfig(ON, [OTHER])
        await writeRegistry()
        setTools(SC, ["app_uninstall", "app_skill_get"])
        const key = await openKey()
        expect((await toolCall(key, "app_uninstall", { appId: OTHER })).status).toBe(200)
        expect((await toolCall(key, "app_skill_get", { appId: OTHER })).status).toBe(200)
        expect(dispatched).toEqual(["app_uninstall", "app_skill_get"])
      })
    })

    it("refuses an account whose grant covers the App Store only, for managing and reading another app", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry({ bindings: [onApp(SC)] })
        setTools(SC, ["app_uninstall", "app_skill_get", "app_resync"])
        const key = await openKey()
        for (const tool of ["app_uninstall", "app_skill_get", "app_resync"]) {
          expect(await (await toolCall(key, tool, { appId: OTHER })).json(), tool).toMatchObject({ error: "host_only", where: "paired-browser" })
        }
        expect(dispatched).toEqual([])
        // The route's own app is still its own.
        expect((await toolCall(key, "app_skill_get", { appId: SC })).status).toBe(200)
        expect(dispatched).toEqual(["app_skill_get"])
      })
    })

    it("runs nothing when the other app's grant is withdrawn while the update card is pending", async () => {
      let opened!: () => void
      let approve!: (record: { id: string; status: ApprovalStatus }) => void
      const pending = new Promise<void>(resolve => { opened = resolve })
      const answer = new Promise<{ id: string; status: ApprovalStatus }>(resolve => { approve = resolve })
      installCallGate(createCallGate({
        loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: {} } }), unsealed: { state: "absent" } }, sealMissing: false }),
        chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined,
        engine: { request: () => ({ id: "apr_update", status: "pending" }), wait: () => { opened(); return answer }, consume: () => undefined },
      }))
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_resync"])
        const key = await openKey()
        const result = toolCall(key, "app_resync", { appId: OTHER })
        await Promise.race([pending, result.then(response => { throw new Error(`Answered before opening a card: ${JSON.stringify(response.json())}`) })])
        await writeRegistry({ bindings: [onApp(SC)] })
        approve({ id: "apr_update", status: "approved" })
        expect(JSON.stringify((await result).json())).toContain("access_withdrawn")
        expect(dispatched).toEqual([])
      })
    })
  })

  describe("with the host's link policy on", () => {
    const withPolicy = (overrides: Record<string, unknown> = {}) => writeFile(agentprotoPath("config.json"), JSON.stringify({
      apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT], closedApps: [] }, linkPolicy: { enabled: true, overrides } },
      access: ON,
    }))

    it("refuses a page tool of an app the policy does not allow, also on a key opened before it was turned on", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["task_update"])
        const key = await openKey()
        expect((await toolCall(key, "task_update")).status).toBe(200)
        await withPolicy()
        const refused = await toolCall(key, "task_update")
        expect(refused.status).not.toBe(200)
        expect(dispatched).toEqual(["task_update"])
      })
    })

    it("keeps the page tools of an app the policy allows", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        const installed = apps.getApp(SC)!
        apps.upsertApp({ ...installed, ui: { ...installed.ui!, tools: ["task_update"], linkRoute: "telegram-allowed" } } as never)
        await withPolicy()
        const key = await openKey()
        expect((await toolCall(key, "task_update")).status).toBe(200)
      })
    })

    it("runs nothing when the policy is turned on while a card is pending", async () => {
      let opened!: () => void
      let approve!: (record: { id: string; status: ApprovalStatus }) => void
      const pending = new Promise<void>(resolve => { opened = resolve })
      const answer = new Promise<{ id: string; status: ApprovalStatus }>(resolve => { approve = resolve })
      installCallGate(createCallGate({
        loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { "agentproto/task_update": "ask" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
        chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined,
        engine: { request: () => ({ id: "apr_policy", status: "pending" }), wait: () => { opened(); return answer }, consume: () => undefined },
      }))
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        const installed = apps.getApp(SC)!
        apps.upsertApp({ ...installed, ui: { ...installed.ui!, tools: ["task_update"], linkRoute: "telegram-allowed" } } as never)
        const key = await openKey()
        const result = toolCall(key, "task_update")
        await Promise.race([pending, result.then(response => { throw new Error(`Answered before opening a card: ${JSON.stringify(response.json())}`) })])
        await withPolicy({ [SC]: "end-to-end-only" })
        approve({ id: "apr_policy", status: "approved" })
        expect(JSON.stringify((await result).json())).toContain("access_withdrawn")
        expect(dispatched).toEqual([])
      })
    })
  })

  describe("what the screen-only grant sees", () => {
    it("answers a closed tool with exactly the old body", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry({ bindings: [binding("screen", { permissions: ["app.screen.open"] })] })
        setTools(SC, [])
        const key = await openKey()
        const closed = await toolCall(key, "task_update")
        expect(closed.status).toBe(403)
        expect(closed.json()).toEqual({ ok: false, error: "host_only" })
      })
    })
  })

  describe("a preset saved from the page", () => {
    it("never brings a gateway address back in, and keeps the gateway name", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["user_preset_save", "agent_start", "session_restart"])
        const key = await openKey()
        const preset = { id: "favorite", label: "Favorite" }
        expect((await toolCall(key, "user_preset_save", { ...preset, route: { gateway: "openrouter", baseUrl: "https://gw.example" } })).status).toBe(403)
        expect((await toolCall(key, "user_preset_save", { ...preset, config: { route: { gateway: "openrouter", baseUrl: "https://gw.example" } } })).status).toBe(403)
        for (const options of [{ base_url: "https://gw.example" }, { baseUrl: "https://gw.example" }]) {
          expect((await toolCall(key, "user_preset_save", { ...preset, options })).status).toBe(403)
          expect((await toolCall(key, "user_preset_save", { ...preset, config: { options } })).status).toBe(403)
        }
        // agent_start and session_restart take no `options` from a page at all.
        expect((await toolCall(key, "agent_start", { harness: "claude", options: { baseUrl: "https://gw.example" } })).status).toBe(403)
        expect((await toolCall(key, "session_restart", { sessionId: "sess_example", options: { baseUrl: "https://gw.example" } })).status).toBe(403)
        expect((await toolCall(key, "user_preset_save", { ...preset, options: { theme: "dark" } })).status).toBe(200)
        expect((await toolCall(key, "user_preset_save", { ...preset, route: { gateway: "openrouter" } })).status).toBe(200)
        expect((await toolCall(key, "user_preset_save", preset)).status).toBe(200)
        expect((await toolCall(key, "agent_start", { presetId: "favorite", harness: "claude" })).status).toBe(200)
      })
    })
  })

  describe("a recheck right before every dispatch", () => {
    // The seam of the host answers "withdrawn" to every recheck: whatever it gates must not start, with no card in the way.
    const withdrawn = { recheckBeforeRun: async () => "owner_access_withdrawn" as string | undefined }

    it("stops a bundled tool, both import forms and a host tool that needs no card", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        await card("bundled_echo")
        setTools(SC, ["bundled_echo", "device_list", "imported:media/list", "mcp_imported_call"])
        const key = await openKey()
        for (const [tool, args] of [["bundled_echo", {}], ["device_list", {}], ["imported:media/list", {}], ["mcp_imported_call", { alias: "media", toolName: "list", args: {} }]] as const) {
          const body = JSON.stringify((await toolCall(key, "app_tool_call", { tool, args })).json())
          expect(body, tool).toContain("access_withdrawn")
          expect(body, tool).not.toContain("done")
        }
        expect(dispatched).toEqual([])
        expect(imported).toEqual([])
      }, withdrawn)
    })

    it("stops the import an app exposes to another app", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, [], { crossApp: [{ app: OTHER, tools: ["imported:media/list"] }] })
        const target = apps.getApp(OTHER)!
        apps.upsertApp({ ...target, dir, ui: { ...target.ui!, tools: ["imported:media/list"] }, exposes: { tools: [{ id: "imported:media/list", access: "read" }] } } as never)
        const key = await openKey()
        const body = JSON.stringify((await toolCall(key, "app_tool_call", { tool: "imported:media/list", args: {} }, SC, `?crossApp=${encodeURIComponent(OTHER)}`)).json())
        expect(imported).toEqual([])
        expect(body).toContain("access_withdrawn")
      }, withdrawn)
    })
  })

  describe("installing from a plan token", () => {
    const planOf = (appId: string, source: unknown = { kind: "dir" as const, dir: "/srv/ledger-source" }) => ({ root: appId, steps: [{ appId, version: "1.2.0", source, origin: "local directory", ownerOpens: ["app_data_write"], requiredBy: [], ranges: [] }], alreadyInstalled: [], optional: [], problems: [], installable: true })
    const rules = async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: {} } }), unsealed: { state: "absent" as const } }, sealMissing: false })
    const NEW_APP = "@example/not-installed-yet"
    const deny = (app: string) => binding("deny-app", { effect: "deny", role: "role://owner", on: encodeResource({ kind: "app", app }) })

    it("asks the records about the app the plan installs, not only the token", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry({ bindings: [binding("store", { permissions: ["app.screen.open", "app.tools.use"], on: encodeResource({ kind: "app", app: SC }) })] })
        setTools(SC, ["app_install_plan_apply"])
        const key = await openKey()
        const planToken = holdInstallPlan(apps, planOf(OTHER) as never)
        const refused = await toolCall(key, "app_install_plan_apply", { planToken })
        expect(refused.status).toBe(403)
        expect(audit.at(-1)).toMatchObject({ reason: "host_only:app_target_refused" })
        await writeRegistry()
        expect(JSON.stringify((await toolCall(key, "app_install_plan_apply", { planToken })).json())).not.toContain("app_target_refused")
      })
    })

    it("reads an explicit deny on an app that is not installed yet, in a plan and in a direct install, and leaves an app nobody denied", async () => {
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry({ bindings: [binding("own"), deny(NEW_APP)] })
        setTools(SC, ["app_install_plan_apply", "app_install"])
        const key = await openKey()
        const planToken = holdInstallPlan(apps, planOf(NEW_APP) as never)
        expect((await toolCall(key, "app_install_plan_apply", { planToken })).status).toBe(403)
        expect(audit.at(-1)).toMatchObject({ reason: "host_only:app_target_refused" })
        expect((await toolCall(key, "app_install", { appId: NEW_APP })).status).toBe(403)
        expect(audit.at(-1)).toMatchObject({ reason: "host_only:app_target_refused" })
        const free = holdInstallPlan(apps, planOf("@example/another-new-app") as never)
        expect(JSON.stringify((await toolCall(key, "app_install_plan_apply", { planToken: free })).json())).not.toContain("app_target_refused")
        expect(JSON.stringify((await toolCall(key, "app_install", { appId: "@example/another-new-app" })).json())).not.toContain("app_target_refused")
      })
    })

    it("shows the real card and its preview each step's app, version, where it comes from and what it asks for, and no raw source", async () => {
      const request = vi.fn((..._args: unknown[]) => ({ id: "apr_plan", status: "pending" as const }))
      installCallGate(createCallGate({
        loadRules: rules, chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined,
        engine: { request, wait: async () => ({ id: "apr_plan", status: "denied" as ApprovalStatus }), consume: () => undefined },
      }))
      await withServer(async () => {
        await writeConfig(ON)
        await writeRegistry()
        setTools(SC, ["app_install_plan_apply"])
        const key = await openKey()
        const planToken = holdInstallPlan(apps, planOf(OTHER, { kind: "git", url: "https://deploy:hunter2@git.example/s3cr3t-path-token/acme/ledger.git?private_token=zzz", sha: "abc" }) as never)
        const confirm = /[0-9a-f]{32}/.exec(JSON.stringify((await toolCall(key, "app_install_plan_apply", { planToken, allowBuild: true })).json()))?.[0]
        await toolCall(key, "app_install_plan_apply", { planToken, confirm, allowBuild: true })
        const created = request.mock.calls[0]![0] as { card: { args: unknown }; preview: { args: unknown }; payload: unknown }
        for (const shown of [created.card.args, created.preview.args]) {
          const text = JSON.stringify(shown)
          expect(text).toContain(OTHER)
          expect(text).toContain("1.2.0")
          expect(text).toContain("git.example acme/ledger")
          expect(text).toContain("app_data_write")
          expect(text).toContain('"runsBuild":true')
          for (const secret of ["hunter2", "s3cr3t-path-token", "private_token", "zzz", planToken]) expect(text, secret).not.toContain(secret)
        }
        expect(created.preview.args).toEqual(created.card.args)
        expect(JSON.stringify(created.payload)).toContain(planToken)
        expect(dispatched).toEqual([])
      })
    })
  })

  describe("a card for an owner's page call, with the default times", () => {
    async function scene(fn: (t: { run: () => ReturnType<typeof runOwnerCall>; engine: ReturnType<typeof createApprovalsEngine>; settle: (ms: number) => Promise<unknown> }) => Promise<void>) {
      try {
        await withServer(async () => {
          await writeConfig(ON)
          await writeRegistry()
          await card("bundled_echo", "always")
          setTools(SC, ["bundled_echo"])
          // The clock below is a fake one: a read of the settings must not give up because it jumps.
          host.ownerOpening!.readTimeoutMs = 24 * 60 * 60_000
          const svc = ownerOpeningFor(host)!
          const key = await openKey()
          const engine = createApprovalsEngine({
            homeDir: agentprotoPath(), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
            owner: { channels: [WEB_CLICK_CHANNEL], isOwner: () => true }, operatorOfSession: () => undefined,
          })
          installCallGate(createCallGate({
            loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: {} } }), unsealed: { state: "absent" } }, sealMissing: false }),
            chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined,
            findApprovalForCall: q => engine.findApprovalForCall(q), engine,
            consume: (id, sessionId, payload) => { engine.consume(id, { sessionId: sessionId! }, payload) },
          }))
          const run = () => runOwnerCall({
            appRegistry: apps, deps: { ...host.appToolCallDeps, approvals: engine }, svc, appId: SC, telegramUserId: OWNER,
            tool: "bundled_echo", args: {}, fromButton: true, toolAccess: "owner", key, crossApp: null,
          })
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
          try { await fn({ run, engine, settle: ms => vi.advanceTimersByTimeAsync(ms) }) } finally { engine.dispose() }
        })
      } finally { vi.useRealTimers() }
    }
    const yes = (engine: ReturnType<typeof createApprovalsEngine>, id: string) =>
      engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { actorId: "owner", ipAddress: "127.0.0.1", userAgent: "test" })
    /**
     * Lets a call do its real I/O without moving the fake clock until it either answers or is waiting on a card (a card is pending and the call has
     * armed its wait), within a real-time ceiling; only then moves the clock a second at a time until it answers.
     */
    const finish = async <T,>(result: Promise<T>, settle: (ms: number) => Promise<unknown>, engine: ReturnType<typeof createApprovalsEngine>, armed: number): Promise<T> => {
      let done = false
      void result.finally(() => { done = true }).catch(() => undefined)
      const began = performance.now()
      while (!done && !(engine.list({ status: "pending" }).length > 0 && vi.getTimerCount() > armed)) {
        if (performance.now() - began > 20_000) throw new Error("the call neither answered nor began waiting on a card within 20 s of real time")
        await new Promise(resolve => setImmediate(resolve))
      }
      for (let i = 0; i < 90 && !done; i++) {
        await new Promise(resolve => setImmediate(resolve))
        await settle(1_000)
      }
      return result
    }
    const asked = async (t: { run: () => ReturnType<typeof runOwnerCall>; engine: ReturnType<typeof createApprovalsEngine>; settle: (ms: number) => Promise<unknown> }) => {
      const armed = vi.getTimerCount()
      return JSON.stringify(await finish(t.run(), t.settle, t.engine, armed))
    }

    it("keeps the card for a yes given at five minutes: the same call then runs once, and a third asks again", async () => {
      await scene(async t => {
        expect(await asked(t)).toContain("approval-card")
        const [record] = t.engine.list({ status: "pending" })
        expect(record).toBeDefined()
        await t.settle(5 * 60_000)
        await yes(t.engine, record!.id)
        expect(JSON.stringify(await t.run())).toContain("done")
        expect(await asked(t)).toContain("approval-card")
        expect(t.engine.list({ status: "pending" })).toHaveLength(1)
      })
    }, 30_000)

    it("runs nothing on a yes given after ten minutes", async () => {
      await scene(async t => {
        expect(await asked(t)).toContain("approval-card")
        const [record] = t.engine.list({ status: "pending" })
        await t.settle(11 * 60_000)
        await yes(t.engine, record!.id).catch(() => undefined)
        const again = await asked(t)
        expect(again).toContain("approval-card")
        expect(again).not.toContain("done")
      })
    }, 30_000)

    it("answers as the cross-app path does when a named time ends before the call's limit", async () => {
      await scene(async t => {
        const named = (host.appToolCallDeps as { approvalTimeoutMs?: number })
        named.approvalTimeoutMs = 5_000
        const body = await asked(t)
        expect(body).toContain("approval-card")
        expect(body).toContain("will not run this call")
        expect(body).not.toContain("paired-browser")
      })
    }, 30_000)
  })

  describe("a cross-app call sent inside the envelope", () => {
    const query = `?crossApp=${encodeURIComponent(OTHER)}`
    const wrapped = { tool: "bundled_echo", args: {} }
    async function setup(extra: { remote?: { close: string[] } } = {}, declared = ["bundled_echo"]) {
      await writeConfig(ON)
      await writeRegistry()
      await card("bundled_echo")
      setTools(SC, [], { crossApp: [{ app: OTHER, tools: declared }] })
      const target = apps.getApp(OTHER)!
      apps.upsertApp({ ...target, dir, ui: { ...target.ui!, tools: ["bundled_echo"], ...extra }, exposes: { tools: [{ id: "bundled_echo", access: "read" }] } } as never)
      return openKey()
    }

    it("passes a declared read, refuses an undeclared one and a tool the target closes", async () => {
      await withServer(async () => {
        const key = await setup()
        expect((await toolCall(key, "app_tool_call", wrapped, SC, query)).status).toBe(200)
        setTools(SC, [], { crossApp: [{ app: OTHER, tools: ["something_else"] }] })
        expect((await toolCall(key, "app_tool_call", wrapped, SC, query)).status).toBe(403)
      })
      await withServer(async () => {
        const key = await setup({ remote: { close: ["bundled_echo"] } })
        expect((await toolCall(key, "app_tool_call", wrapped, SC, query)).status).toBe(403)
      })
    })
  })
})
