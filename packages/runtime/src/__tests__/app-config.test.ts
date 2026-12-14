/**
 * "Example followed, real config ignored" (AIP-53 `data.config`):
 *   - the example ships in the app's CODE dir and must exist to install;
 *   - the real config is resolved in the DATA dir, seeded from the example
 *     on first initialization without overwriting an existing file;
 *   - `app_list` reports the app as "config not filled" (configPending)
 *     until the real file diverges from the shipped example.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { performInstall, registerAppTools } from "../apps/tools.js"
import { createAppRegistry } from "../apps/registry.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"
import { initDataRoot } from "../apps/data-markers.js"
import { isAppConfigPending, seedAppConfigExample } from "../config/app-config.js"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "app-config-"))
})
afterEach(async () => {
  resetAppDataPlan()
  await rm(root, { recursive: true, force: true })
})

const EXAMPLE_JSON = JSON.stringify({ example: true }, null, 2) + "\n"

async function emitConfigApp(
  appDir: string,
  opts: { example?: boolean } = {},
): Promise<void> {
  const config = { example: "config.example.json", file: "config.json" }
  await defineApp({
    id: "@t/config-app",
    name: "Config App",
    data: { dir: "data", config },
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "worker",
          description: "A worker agent.",
          model: "claude-sonnet-5",
        }),
        body: "You do the thing.",
      },
    ],
  }).emit(appDir)
  // A `data` block needs a readable dictionary for a NEW install (AIP-53).
  await mkdir(join(appDir, ".agentproto"), { recursive: true })
  await writeFile(
    join(appDir, ".agentproto", "DATA.md"),
    "---\nentries:\n  - { path: config.json, durability: durable }\n---\n",
    "utf8",
  )
  if (opts.example !== false) {
    await writeFile(join(appDir, "config.example.json"), EXAMPLE_JSON, "utf8")
  }
}

function parseToolJson(result: unknown): {
  items?: Array<Record<string, unknown>>
} {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  const parsed: unknown = JSON.parse(text)
  if (Array.isArray(parsed)) {
    return { items: parsed as Array<Record<string, unknown>> }
  }
  return parsed as { items?: Array<Record<string, unknown>> }
}

describe("app config helpers", () => {
  it("is pending while the real file is missing or still the example", async () => {
    const appDir = join(root, "app")
    await emitConfigApp(appDir)
    const dataDir = join(root, "data")
    const app = {
      dataConfig: { example: "config.example.json", file: "config.json" },
      dir: appDir,
    }

    expect(isAppConfigPending(app, dataDir)).toBe(true)

    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, "config.json"), EXAMPLE_JSON, "utf8")
    expect(isAppConfigPending(app, dataDir)).toBe(true)

    await writeFile(join(dataDir, "config.json"), '{"filled":true}', "utf8")
    expect(isAppConfigPending(app, dataDir)).toBe(false)

    expect(isAppConfigPending({ dataConfig: undefined, dir: appDir }, dataDir)).toBe(false)
  })

  it("rejects an unsafe data.config path (absolute or ..)", () => {
    const agent = defineAgent({
      schema: "agent/v1",
      id: "worker",
      description: "A worker agent.",
      model: "claude-sonnet-5",
    })
    expect(() =>
      defineApp({
        id: "@t/unsafe-config",
        name: "Unsafe",
        data: { dir: "data", config: { example: "../escape.json", file: "config.json" } },
        agents: [{ agent, body: "You do the thing." }],
      }),
    ).toThrow(/data\.config/)
    expect(() =>
      defineApp({
        id: "@t/unsafe-config",
        name: "Unsafe",
        data: { dir: "data", config: { example: "config.example.json", file: "/etc/passwd" } },
        agents: [{ agent, body: "You do the thing." }],
      }),
    ).toThrow(/data\.config/)
  })

  it("seeds the example without overwriting an existing real file", async () => {
    const appDir = join(root, "app")
    await emitConfigApp(appDir)
    const dataDir = join(root, "data")

    const config = { example: "config.example.json", file: "config.json" }
    expect(seedAppConfigExample({ dir: appDir, dataDir, config })).toBe(true)
    expect(await readFile(join(dataDir, "config.json"), "utf8")).toBe(EXAMPLE_JSON)

    await writeFile(join(dataDir, "config.json"), '{"mine":1}', "utf8")
    expect(seedAppConfigExample({ dir: appDir, dataDir, config })).toBe(false)
    expect(await readFile(join(dataDir, "config.json"), "utf8")).toBe('{"mine":1}')
  })
})

describe("install", () => {
  it("refuses an install whose declared config has no example in code", async () => {
    const appDir = join(root, "app")
    await emitConfigApp(appDir, { example: false })
    const res = await performInstall(appDir, createAppRegistry(), async () => [], async () => null, {
      skipDaemonChecks: true,
      workspacesConfigPath: join(root, "workspaces.json"),
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain("config.example.json")
  })

  it("records data.config and seeds the real file into the data dir on first init", async () => {
    const appDir = join(root, "app")
    await emitConfigApp(appDir)
    initDataRoot(root)
    setAppDataPlan({ dataRoot: root })

    const registry = createAppRegistry()
    const res = await performInstall(appDir, registry, async () => [], async () => null, {
      skipDaemonChecks: true,
      workspacesConfigPath: join(root, "workspaces.json"),
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.record.dataConfig).toEqual({
      example: "config.example.json",
      file: "config.json",
    })
    const dataDir = res.record.dataDir
    expect(dataDir).toBeDefined()
    const realPath = join(dataDir!, "config.json")
    expect(existsSync(realPath)).toBe(true)
    expect(await readFile(realPath, "utf8")).toBe(EXAMPLE_JSON)

    // A reinstall must not overwrite a filled-in config.
    await writeFile(realPath, '{"filled":true}', "utf8")
    const again = await performInstall(appDir, registry, async () => [], async () => null, {
      skipDaemonChecks: true,
      workspacesConfigPath: join(root, "workspaces.json"),
    })
    expect(again.ok).toBe(true)
    expect(await readFile(realPath, "utf8")).toBe('{"filled":true}')
  })

  it("app_list signals configPending until the real config is filled in", async () => {
    const appDir = join(root, "app")
    await emitConfigApp(appDir)
    initDataRoot(root)
    setAppDataPlan({ dataRoot: root })

    const appRegistry = createAppRegistry()
    const installed = await performInstall(appDir, appRegistry, async () => [], async () => null, {
      skipDaemonChecks: true,
      workspacesConfigPath: join(root, "workspaces.json"),
    })
    expect(installed.ok).toBe(true)
    if (!installed.ok) return
    const realPath = join(installed.record.dataDir!, "config.json")
    expect(isAppConfigPending(installed.record, installed.record.dataDir!)).toBe(true)

    const server = new McpServer({ name: "app-config-test", version: "0" })
    registerAppTools(server, {
      registry: createSessionsRegistry({ persist: false }),
      listRegisteredToolIds: async () => [],
      appRegistry,
      resolveAgentAdapter: async () => null,
      workspacesConfigPath: join(root, "workspaces.json"),
    })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "app-config-test-client", version: "0" })
    await client.connect(ct)

    const first = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
    expect(first.items?.[0]?.configPending).toBe(true)
    expect(first.items?.[0]?.configFile).toBe("config.json")

    await writeFile(realPath, '{"filled":true}', "utf8")
    const second = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
    expect(second.items?.[0]?.configPending).toBeUndefined()
  })
})
