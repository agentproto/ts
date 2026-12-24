/** The other paths to an app served on its own origin: exposed tools and resources, installs, tunnel paths, purge, screens, a setting that cannot be read. */
import { mkdirSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IncomingMessage } from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"

import { createAppRegistry, type AppRegistry, type InstalledApp } from "../../registry.js"
import { registerExposedAppTools } from "../../exposed-tools.js"
import { performInstall } from "../../tools.js"
import { isolationInputOf } from "../../../http/edge.js"
import { runWithProof } from "../../../operator-proof/context.js"
import type { CallerProof } from "../../../operator-proof/caller.js"
import { APP_DOORS, appDoorRefusal, installIsolation, installRunApps, isolatedPanelRefusal, runWithReach } from "../reach.js"
import { labelOfApp, readIsolationSetting } from "../settings.js"
import { writeAppDataMarker } from "../../data-markers.js"

const PORT = 4711
const ISO = "@t/browser"
const own = (id: string) => `http://${labelOfApp(id)}.localhost:${PORT}`
const evil = "http://evil.example"
const operator: CallerProof = { kind: "operator" }
const session: CallerProof = { kind: "session", sessionId: "s1" }
const anonymous: CallerProof = { kind: "anonymous" }
const req = (origin?: string) => ({ headers: origin === undefined ? {} : { origin }, socket: { localPort: PORT } }) as unknown as IncomingMessage
const asRequest = <T>(origin: string | undefined, proof: CallerProof, fn: () => T): T =>
  runWithReach(req(origin), () => runWithProof({ current: () => proof }, fn))

let dir: string
let registry: AppRegistry
let restore: (() => void) | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "doors-more-"))
  registry = createAppRegistry()
})
afterEach(async () => {
  restore?.(); restore = undefined
  await rm(dir, { recursive: true, force: true })
})
const isolate = (ids: unknown = [ISO], extra: { required?: readonly string[] } = {}) => {
  restore = installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated: ids }), ...extra }))
}
const addApp = (appId: string, appDir: string, more: Partial<InstalledApp> = {}) =>
  registry.upsertApp({ appId, dir: appDir, agents: [], workflows: [], unvalidatedAgentTools: [], ...more } as unknown as InstalledApp)

describe("1. what an app exposes under its own name", () => {
  const URI = "ui://bureau/screenshot"
  const exposing = (appId: string) => addApp(appId, dir, { exposes: { agents: [], workflows: [], prefix: "bureau", tools: [{ id: "imported:bureau/browser_screenshot", access: "read", description: "Capture.", mcpName: "bureau_screenshot", inputSchema: { type: "object", properties: {} } }], resources: [URI] } } as never)
  async function connect(): Promise<Client> {
    const server = new McpServer({ name: "gateway", version: "0" })
    await registerExposedAppTools(server, {
      appRegistry: registry, mode: "read",
      callImportedTool: async () => ({ content: [{ type: "text", text: "captured" }] }),
      listImportedTools: async () => [{ name: "browser_screenshot" }],
      readImportedResource: async (_a, uri) => ({ contents: [{ uri, mimeType: "text/html", text: "<html></html>" }] }),
    })
    const [c, s] = InMemoryTransport.createLinkedPair()
    await server.connect(s)
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(c)
    return client
  }
  it("the tool and the resource of an isolated app: refused to a page, with no proof, to an app token; served to an operator and a session", async () => {
    exposing(ISO); isolate()
    const client = await connect()
    const call = () => client.callTool({ name: "bureau_screenshot", arguments: {} })
    const read = () => client.readResource({ uri: URI })
    for (const [name, origin, proof, ok] of [["page, operator", evil, operator, false], ["page, session", evil, session, false], ["no proof", undefined, anonymous, false], ["operator", undefined, operator, true], ["session", undefined, session, true]] as const) {
      const r = (await asRequest(origin, proof, call)) as { isError?: boolean; content: { text: string }[] }
      expect(r.isError === true, `tool ${name}`).toBe(!ok)
      if (!ok) expect(r.content[0]!.text).toMatch(/app_isolated/)
      const resource = asRequest(origin, proof, read)
      if (ok) await expect(resource, `resource ${name}`).resolves.toBeDefined()
      else await expect(resource, `resource ${name}`).rejects.toThrow(/app_isolated/)
    }
  })
  it("an app that is not isolated, or no app isolated: answered as before", async () => {
    exposing(ISO)
    for (const ids of [[], ["@t/other"]]) {
      isolate(ids)
      const client = await connect()
      const r = (await asRequest(evil, anonymous, () => client.callTool({ name: "bureau_screenshot", arguments: {} }))) as { isError?: boolean }
      expect(r.isError === true).toBe(false)
      await expect(asRequest(evil, anonymous, () => client.readResource({ uri: URI }))).resolves.toBeDefined()
      restore?.()
    }
  })
})

describe("2. a package that carries the id of an isolated app", () => {
  async function emit(id: string, appDir: string): Promise<void> {
    await defineApp({ id, name: "Pkg", agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker agent.", model: "claude-sonnet-5" }), body: "You do the thing." }] }).emit(appDir)
  }
  const install = (appDir: string) => performInstall(appDir, registry, async () => [], async () => null, { skipDaemonChecks: true, workspacesConfigPath: join(dir, "workspaces.json") })
  it("is installed or updated by a proven operator with no Origin only; the old name counts too", async () => {
    for (const [pkgId, listed] of [["@t/browser", "@t/browser"], ["@agentik/session-chat", "@agentproto/session-chat"], ["@agentproto/session-chat", "@agentik/session-chat"]] as const) {
      const appDir = join(dir, `pkg-${pkgId.replace(/\W/g, "_")}-${listed.replace(/\W/g, "_")}`)
      await emit(pkgId, appDir)
      isolate([listed])
      for (const [name, origin, proof] of [["page+operator", evil, operator], ["session", undefined, session], ["anonymous", undefined, anonymous], ["own origin", own(listed), operator]] as const) {
        const r = await asRequest(origin, proof, () => install(appDir))
        expect(r.ok, `${pkgId} as ${listed}: ${name}`).toBe(false)
        if (!r.ok) expect(r.error).toMatch(/app_isolated/)
      }
      const ok = await asRequest(undefined, operator, () => install(appDir))
      if (!ok.ok) expect(ok.error).not.toMatch(/app_isolated/)
      restore?.()
    }
  })
  it("a refused install builds nothing: the package's UI build command does not run before the refusal", async () => {
    const appDir = join(dir, "pkg-build")
    await mkdir(join(appDir, ".agentproto"), { recursive: true })
    await writeFile(join(appDir, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "${ISO}"\nname: Pkg\nui:\n  path: dist/ui.html\n  build:\n    command: "node -e \\"require('fs').writeFileSync('built.txt','x')\\""\n---\n`)
    isolate()
    const r = await asRequest(evil, operator, () => install(appDir))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/app_isolated/)
    await expect(readFile(join(appDir, "built.txt"), "utf8")).rejects.toThrow()
  })
  it("an internal reinstall (a repair at boot) is let through only from the folder the app is installed from", async () => {
    const appDir = join(dir, "pkg-a"); const other = join(dir, "pkg-b")
    await emit(ISO, appDir); await emit(ISO, other)
    addApp(ISO, appDir); isolate()
    const same = await install(appDir)
    if (!same.ok) expect(same.error).not.toMatch(/app_isolated/)
    const elsewhere = await install(other)
    expect(elsewhere.ok).toBe(false)
    if (!elsewhere.ok) expect(elsewhere.error).toMatch(/app_isolated/)
  })
  it("a panel marked as required is never taken by an installed app, an operator included; the others are not touched", async () => {
    const appDir = join(dir, "pkg-panel")
    await emit("@t/panel", appDir)
    isolate([], { required: ["@t/panel"] })
    const r = await asRequest(undefined, operator, () => install(appDir))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/panel served on its own address/)
    restore?.(); isolate([])
    const free = await asRequest(undefined, operator, () => install(appDir))
    if (!free.ok) expect(free.error).not.toMatch(/app_isolated/)
  })
})

describe("3. app_tunnel on the folder of an isolated app", () => {
  it("is refused to everyone however the folder is written: trailing slash, relative path, link, a parent, a folder inside it", async () => {
    const appDir = join(dir, "apps", "browser"); await mkdir(join(appDir, "ui"), { recursive: true })
    addApp(ISO, appDir); isolate()
    await symlink(appDir, join(dir, "link"))
    const spellings = [appDir, `${appDir}/`, `${appDir}/../browser`, join(dir, "link"), join(dir, "apps"), dir, join(appDir, "ui")]
    for (const dirArg of spellings) {
      for (const proof of [operator, session, anonymous]) {
        expect(asRequest(undefined, proof, () => appDoorRefusal("app_tunnel", { dir: dirArg }))?.code, dirArg).toBe("app_isolated")
      }
    }
    const away = join(dir, "elsewhere"); await mkdir(away)
    expect(appDoorRefusal("app_tunnel", { dir: away })).toBeUndefined()
    expect(appDoorRefusal("app_tunnel", { targetPort: 3000 })).toBeUndefined()
  })
})

describe("4. app_data_purge", () => {
  it("a retired folder belongs to the app its marker names; with none, a page is refused while an app is isolated", async () => {
    const retired = join(dir, "retired"); await mkdir(retired)
    const unmarked = join(dir, "unmarked"); await mkdir(unmarked)
    isolate()
    writeAppDataMarker(retired, ISO, "root-1")
    // With a marker for an isolated app: judged as that app.
    const withMarker = asRequest(evil, operator, () => appDoorRefusal("app_data_purge", { path: retired }))
    const noMarkerFromPage = asRequest(evil, operator, () => appDoorRefusal("app_data_purge", { path: unmarked }))
    expect(noMarkerFromPage?.code).toBe("app_isolated")
    expect(asRequest(undefined, operator, () => appDoorRefusal("app_data_purge", { path: unmarked }))).toBeUndefined()
    expect(asRequest(undefined, session, () => appDoorRefusal("app_data_purge", { path: unmarked }))).toBeUndefined()
    expect(withMarker?.code).toBe("app_isolated")
    expect(asRequest(undefined, operator, () => appDoorRefusal("app_data_purge", { path: retired }))).toBeUndefined()
    restore?.(); isolate([])
    expect(asRequest(evil, anonymous, () => appDoorRefusal("app_data_purge", { path: unmarked }))).toBeUndefined()
  })
})

describe("5. the screen of an isolated app", () => {
  it("app_ui_<slug> and its resource follow the same rule as the tools", () => {
    isolate()
    expect(isolatedPanelRefusal("app_ui_browser")?.code).toBe("app_isolated")
    expect(asRequest(evil, operator, () => appDoorRefusal("app_ui_browser", {}))?.code).toBe("app_isolated")
    expect(asRequest(undefined, anonymous, () => appDoorRefusal("app_ui_browser", {}))?.code).toBe("app_isolated")
    expect(asRequest(undefined, operator, () => appDoorRefusal("app_ui_browser", {}))).toBeUndefined()
    expect(asRequest(undefined, session, () => appDoorRefusal("app_ui_browser", {}))).toBeUndefined()
    expect(asRequest(evil, anonymous, () => appDoorRefusal("app_ui_other", {}))).toBeUndefined()
  })
})

describe("8. a setting that cannot be read", () => {
  it("closes the tools of every app, an operator included, but the operator can still list, read the health and uninstall to put it right", () => {
    const run = registry.createRun({ appId: "@t/x", sessions: [] }).appRunId
    restore = installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated: "nope" }) }))
    for (const [tool, args] of [["app_tool_call", { appId: "@t/x" }], ["app_data_read", { appId: "@t/x" }], ["app_run", { appId: "@t/x" }], ["app_apply", { appId: "@t/x" }]] as const) {
      expect(asRequest(undefined, operator, () => appDoorRefusal(tool, args))?.code, tool).toBe("app_isolated")
    }
    for (const [tool, args] of [["app_uninstall", { appId: "@t/x" }], ["app_unapply", { appId: "@t/x" }], ["app_stop", { appRunId: run }]] as const) {
      expect(asRequest(undefined, operator, () => appDoorRefusal(tool, args)), `${tool}, operator`).toBeUndefined()
      expect(asRequest(evil, operator, () => appDoorRefusal(tool, args))?.code, `${tool}, page`).toBe("app_isolated")
      expect(asRequest(undefined, session, () => appDoorRefusal(tool, args))?.code, `${tool}, session`).toBe("app_isolated")
    }
    for (const tool of ["app_list", "app_list_applied", "app_catalog", "daemon_health"]) {
      expect(asRequest(evil, anonymous, () => appDoorRefusal(tool, { appId: "@t/x" })), tool).toBeUndefined()
      expect(tool in APP_DOORS || tool === "daemon_health").toBe(true)
    }
  })
})

describe("6. workflows that belong to an isolated app, started or read by name or by file", () => {
  it("a run named for the app, a workflow the app owns, a file inside its folder, and a run it owns are judged on that app", () => {
    const appDir = join(dir, "apps", "browser"); mkdirSyncish(appDir)
    addApp(ISO, appDir, { workflows: [{ id: "browse-flow", path: join(appDir, "WORKFLOW.md") }] } as never); isolate()
    installRunApps(id => (id === "wfrun_1" ? ISO : undefined))
    try {
      const cases: Array<[string, Record<string, unknown>]> = [
        ["workflow_start", { workflowId: "anything", appId: ISO, stages: [] }],
        ["workflow_start", { workflowId: "browse-flow", stages: [] }],
        ["workflow_run_file", { path: join(appDir, "WORKFLOW.md") }],
        ["workflow_run_file", { path: join(dir, "elsewhere", "WORKFLOW.md"), appId: ISO }],
        ...["workflow_status", "workflow_artifact_get", "workflow_publish", "workflow_cancel", "workflow_retry", "workflow_escalation_resolve"].map(t => [t, { runId: "wfrun_1" }] as [string, Record<string, unknown>]),
      ]
      for (const [tool, args] of cases) {
        for (const [name, origin, proof] of [["page", evil, operator], ["no proof", undefined, anonymous]] as const) {
          expect(asRequest(origin, proof, () => appDoorRefusal(tool, args))?.code, `${tool} ${name}`).toBe("app_isolated")
        }
        expect(asRequest(undefined, operator, () => appDoorRefusal(tool, args)), `${tool} operator`).toBeUndefined()
      }
      // A workflow of no isolated app is not touched, and the run of another app neither.
      expect(asRequest(evil, anonymous, () => appDoorRefusal("workflow_start", { workflowId: "other-flow", stages: [] }))).toBeUndefined()
      expect(asRequest(evil, anonymous, () => appDoorRefusal("workflow_status", { runId: "wfrun_2" }))).toBeUndefined()
    } finally { installRunApps(undefined) }
  })
})
function mkdirSyncish(p: string): void { mkdirSync(p, { recursive: true }) }
