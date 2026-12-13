/**
 * AIP-53 data dictionary — the runtime half:
 *   - `app_data_write` enforces the DATA.md `entries` header (`warn` allows
 *     with a warning, `strict` refuses);
 *   - `app_data_read` never returns a `secret` entry;
 *   - `performInstall` refuses a NEW app whose declared `data` block has no
 *     readable dictionary, keeps an ALREADY-installed app with an alert, and
 *     copies `data.seed` into the data dir once, never overwriting.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineAgent } from "@agentproto/agent"
import { defineApp } from "@agentproto/app"
import { HOST_CALLER } from "../permissions/caller-scope.js"
import { registerAppDataTools } from "../apps/data.js"
import { initDataRoot } from "../apps/data-markers.js"
import { createAppRegistry } from "../apps/registry.js"
import { performInstall } from "../apps/tools.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"

function parseToolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}
function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true
}

const APP_ID = "@test/data-dictionary-app"

async function writePolicy(dir: string, appFm: string, dataMd?: string): Promise<void> {
  await mkdir(join(dir, ".agentproto"), { recursive: true })
  await writeFile(join(dir, ".agentproto", "APP.md"), `---\nschema: app/v1\n${appFm}\n---\n`, "utf8")
  if (dataMd !== undefined) await writeFile(join(dir, ".agentproto", "DATA.md"), dataMd, "utf8")
}

async function setup(dir: string): Promise<{ client: Client }> {
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({
    appId: APP_ID,
    dir,
    dataDir: join(dir, "data"),
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
  })
  const server = new McpServer({ name: "app-data-dictionary-test", version: "0.0.0" })
  registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "app-data-dictionary-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client }
}

const DATA_MD = `---
entries:
  - { path: dossiers/, durability: durable }
  - { path: keys/, durability: secret }
---
Prose.
`

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "app-data-dictionary-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("app_data_write dictionary enforcement", () => {
  it("warn (default) allows an undeclared top-level entry and reports a warning", async () => {
    await writePolicy(dir, "data:\n  dictionary: .agentproto/DATA.md", DATA_MD)
    const { client } = await setup(dir)
    const result = await client.callTool({
      name: "app_data_write",
      arguments: { appId: APP_ID, path: "data/other/x.json", content: { a: 1 } },
    })
    expect(isError(result)).toBe(false)
    const body = parseToolJson(result)
    expect(body.warning).toContain("not declared")
    expect(existsSync(join(dir, "data", "other", "x.json"))).toBe(true)
  })

  it("strict refuses an undeclared top-level entry and writes nothing", async () => {
    await writePolicy(dir, "data:\n  dictionary: .agentproto/DATA.md\n  enforce: strict", DATA_MD)
    const { client } = await setup(dir)
    const result = await client.callTool({
      name: "app_data_write",
      arguments: { appId: APP_ID, path: "data/other/x.json", content: { a: 1 } },
    })
    expect(isError(result)).toBe(true)
    expect(existsSync(join(dir, "data", "other", "x.json"))).toBe(false)
  })

  it("strict allows a declared entry", async () => {
    await writePolicy(dir, "data:\n  dictionary: .agentproto/DATA.md\n  enforce: strict", DATA_MD)
    const { client } = await setup(dir)
    const result = await client.callTool({
      name: "app_data_write",
      arguments: { appId: APP_ID, path: "data/dossiers/x.json", content: { a: 1 } },
    })
    expect(isError(result)).toBe(false)
    expect(existsSync(join(dir, "data", "dossiers", "x.json"))).toBe(true)
  })

  it("an app with no data block is unchecked, exactly as before", async () => {
    await writePolicy(dir, "name: plain")
    const { client } = await setup(dir)
    const result = await client.callTool({
      name: "app_data_write",
      arguments: { appId: APP_ID, path: "data/anything/x.txt", content: { text: "ok" } },
    })
    expect(isError(result)).toBe(false)
    expect(parseToolJson(result).warning).toBeUndefined()
  })
})

describe("app_data_read secret entries", () => {
  it("refuses a path under a secret entry", async () => {
    await writePolicy(dir, "data:\n  dictionary: .agentproto/DATA.md", DATA_MD)
    const { client } = await setup(dir)
    await mkdir(join(dir, "data", "keys"), { recursive: true })
    await writeFile(join(dir, "data", "keys", "api.json"), JSON.stringify({ token: "s3cret" }), "utf8")
    const result = await client.callTool({
      name: "app_data_read",
      arguments: { appId: APP_ID, path: "data/keys/api.json" },
    })
    expect(isError(result)).toBe(true)
    expect(JSON.stringify(result)).toContain("APP_DATA_SECRET")
  })

  it("refuses to list a secret subtree, but its name is visible in the parent listing", async () => {
    await writePolicy(dir, "data:\n  dictionary: .agentproto/DATA.md", DATA_MD)
    const { client } = await setup(dir)
    await mkdir(join(dir, "data", "keys"), { recursive: true })
    await writeFile(join(dir, "data", "keys", "api.json"), "{}", "utf8")
    const refused = await client.callTool({
      name: "app_data_list",
      arguments: { appId: APP_ID, dir: "keys" },
    })
    expect(isError(refused)).toBe(true)
    const parent = parseToolJson(
      await client.callTool({ name: "app_data_list", arguments: { appId: APP_ID } }),
    )
    expect(parent.entries.map((e: { name: string }) => e.name)).toContain("keys")
  })

  it("still serves a durable entry", async () => {
    await writePolicy(dir, "data:\n  dictionary: .agentproto/DATA.md", DATA_MD)
    const { client } = await setup(dir)
    await mkdir(join(dir, "data", "dossiers"), { recursive: true })
    await writeFile(join(dir, "data", "dossiers", "x.json"), '{"ok":true}', "utf8")
    const result = await client.callTool({
      name: "app_data_read",
      arguments: { appId: APP_ID, path: "data/dossiers/x.json" },
    })
    expect(isError(result)).toBe(false)
    expect(parseToolJson(result).content).toEqual({ ok: true })
  })
})

async function emitApp(appDir: string, options: { data?: boolean; seed?: boolean } = {}): Promise<void> {
  await defineApp({
    id: "@test/install-fixture",
    name: "Install fixture",
    version: "1.0.0",
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "solo", description: "Solo.", model: "claude-sonnet-5" }) }],
    ...(options.data ? { data: { dictionary: ".agentproto/DATA.md", ...(options.seed ? { seed: "seed" } : {}) } } : {}),
  }).emit(appDir)
  if (options.data) {
    await mkdir(join(appDir, ".agentproto"), { recursive: true })
    await writeFile(join(appDir, ".agentproto", "DATA.md"), DATA_MD, "utf8")
  }
  if (options.seed) {
    await mkdir(join(appDir, "seed"), { recursive: true })
    await writeFile(join(appDir, "seed", "corpus.json"), '{"v":1}', "utf8")
  }
}

describe("performInstall data dictionary + seed", () => {
  let root: string
  let registry: ReturnType<typeof createAppRegistry>

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "app-data-install-"))
    const dataRoot = join(root, "data-root")
    initDataRoot(dataRoot)
    setAppDataPlan({ dataRoot })
    registry = createAppRegistry()
  })
  afterEach(async () => {
    resetAppDataPlan()
    await rm(root, { recursive: true, force: true })
  })

  const install = (appDir: string) =>
    performInstall(appDir, registry, async () => [], undefined, {
      skipDaemonChecks: true,
      workspacesConfigPath: join(root, "workspaces.json"),
    })

  it("installs an app without a data block as before", async () => {
    const appDir = join(root, "plain-app")
    await emitApp(appDir)
    const result = await install(appDir)
    expect(result.ok).toBe(true)
  })

  it("refuses a NEW app that declares data with no readable dictionary", async () => {
    const appDir = join(root, "new-no-dict")
    await emitApp(appDir, { data: true })
    await rm(join(appDir, ".agentproto", "DATA.md"))
    const result = await install(appDir)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain("data dictionary")
  })

  it("keeps an ALREADY-installed app and alerts when its dictionary is gone", async () => {
    const appDir = join(root, "reinstall")
    await emitApp(appDir, { data: true })
    const first = await install(appDir)
    expect(first.ok).toBe(true)
    await rm(join(appDir, ".agentproto", "DATA.md"))
    const second = await install(appDir)
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.warnings?.[0]).toContain("not readable")
  })

  it("copies seed once and never overwrites an existing path on replay", async () => {
    const appDir = join(root, "seeded")
    await emitApp(appDir, { data: true, seed: true })
    const first = await install(appDir)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const dataDir = first.record.dataDir!
    const seeded = join(dataDir, "corpus.json")
    await expect(readFile(seeded, "utf8")).resolves.toBe('{"v":1}')

    // Replay: change the source, reinstall. The existing copy is untouched.
    await writeFile(join(appDir, "seed", "corpus.json"), '{"v":2}', "utf8")
    const second = await install(appDir)
    expect(second.ok).toBe(true)
    await expect(readFile(seeded, "utf8")).resolves.toBe('{"v":1}')
  })
})
