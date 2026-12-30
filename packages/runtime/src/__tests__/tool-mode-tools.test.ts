/**
 * `tool_modes_get` / `tool_modes_set` over the MCP transport. Every test
 * injects a temp-dir config path: nothing here ever touches the real
 * `~/.agentproto/config.json`.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerToolModeTools, toolModesGet, toolModesSet, type ToolModeToolsDeps } from "../tool-mode/mcp-tools.js"
import { loadConfig, saveConfig, type AgentprotoConfig } from "../config/config.js"
import { toolModesFromConfig, type ToolApprover, type ToolExecutionMode } from "../tool-mode/index.js"

function parse(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const t = content?.find(c => c.type === "text")?.text
  if (!t) throw new Error("tool returned no text content")
  return JSON.parse(t)
}

let dir: string
let configPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agp-tool-mode-tools-"))
  configPath = join(dir, "config.json")
  await saveConfig({}, configPath)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function makeDeps(events?: ToolModeToolsDeps["events"]): ToolModeToolsDeps {
  return {
    loadCfg: () => loadConfig(configPath),
    saveCfg: next => saveConfig(next, configPath),
    configPath: () => configPath,
    ...(events ? { events } : {}),
  }
}

async function setupClient(deps: ToolModeToolsDeps): Promise<Client> {
  const server = new McpServer({ name: "tool-mode-tools-test", version: "0.0.0" })
  registerToolModeTools(server, deps)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "tool-mode-tools-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return client
}

async function holdLock(path: string): Promise<{ release: () => Promise<void> }> {
  const { withConfigLock } = await import("../config/config-lock.js")
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const inside = new Promise<void>(resolve => { entered = resolve })
  const holder = withConfigLock(path, async () => { entered(); await gate })
  await inside
  return { release: async () => { release(); await holder } }
}

describe("tool_modes_get", () => {
  it("reads the pinned modes; an unpinned mode reads as none; a stored human alias reads as approve", async () => {
    await writeFile(configPath, JSON.stringify({ tools: { modes: { "app:example-books/post-entry": { mode: "human" } } } }))
    const client = await setupClient(makeDeps())
    const all = parse(await client.callTool({ name: "tool_modes_get", arguments: {} }))
    expect(all.modes).toEqual({ "app:example-books/post-entry": { mode: "approve", approver: "human" } })
    const one = parse(await client.callTool({ name: "tool_modes_get", arguments: { target: "app:example-books/post-entry" } }))
    expect(one.modes).toEqual({ "app:example-books/post-entry": { mode: "approve", approver: "human" } })
    const missing = parse(await client.callTool({ name: "tool_modes_get", arguments: { target: "app:example-books/post-entry2" } }))
    expect(missing.modes).toEqual({})
    await client.close()
  })
})

describe("tool_modes_set", () => {
  it("pins, changes and unpins one target; the change is on disk immediately", async () => {
    const client = await setupClient(makeDeps())
    expect(parse(await client.callTool({ name: "tool_modes_set", arguments: { target: "app:example-books/post-entry", mode: "approve" } }))).toMatchObject({ ok: true, mode: "approve" })
    expect(parse(await client.callTool({ name: "tool_modes_set", arguments: { target: "action:example-books:create", mode: "bypass" } }))).toMatchObject({ ok: true })
    const onDisk = JSON.parse(await readFile(configPath, "utf8"))
    expect(onDisk.tools.modes).toEqual({ "app:example-books/post-entry": { mode: "approve" }, "action:example-books:create": { mode: "bypass" } })
    expect(parse(await client.callTool({ name: "tool_modes_set", arguments: { target: "app:example-books/post-entry", unset: true } }))).toMatchObject({ ok: true, unset: true })
    expect(JSON.parse(await readFile(configPath, "utf8")).tools.modes).toEqual({ "action:example-books:create": { mode: "bypass" } })
    await client.close()
  })

  it("the deprecated human alias is accepted and stored as approve", async () => {
    const client = await setupClient(makeDeps())
    expect(parse(await client.callTool({ name: "tool_modes_set", arguments: { target: "app:example-books/post-entry", mode: "human" } }))).toMatchObject({ ok: true, mode: "approve" })
    expect(JSON.parse(await readFile(configPath, "utf8")).tools.modes).toEqual({ "app:example-books/post-entry": { mode: "approve" } })
    await client.close()
  })

  it("the real write waits for the configuration lock: nothing reaches the file while another writer holds it", async () => {
    const held = await holdLock(configPath)
    const pending = toolModesSet({ target: "app:example-books/post-entry", mode: "approve" }, { configPath: () => configPath })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(JSON.parse(await readFile(configPath, "utf8")).tools).toBeUndefined()
    await held.release()
    expect(await pending).toMatchObject({ ok: true, mode: "approve" })
    expect(JSON.parse(await readFile(configPath, "utf8")).tools.modes).toEqual({ "app:example-books/post-entry": { mode: "approve" } })
  })

  it("approver rides on approve and is stored; it is refused on auto and bypass", async () => {
    const deps = makeDeps()
    expect(await toolModesSet({ target: "app:example-books/post-entry", mode: "approve", approver: "agent" }, deps)).toMatchObject({ ok: true, mode: "approve" })
    expect(JSON.parse(await readFile(configPath, "utf8")).tools.modes).toEqual({ "app:example-books/post-entry": { mode: "approve", approver: "agent" } })
    expect(await toolModesSet({ target: "app:example-books/post-entry", mode: "auto", approver: "agent" }, deps)).toMatchObject({ ok: false, error: "invalid_input" })
    expect(await toolModesSet({ target: "app:example-books/post-entry", mode: "bypass", approver: "any" }, deps)).toMatchObject({ ok: false, error: "invalid_input" })
    // A value no approver names: the surface must refuse it, so the input is
    // cast past the type the write path accepts.
    expect(await toolModesSet({ target: "app:example-books/post-entry", mode: "approve", approver: "everyone" as unknown as ToolApprover }, deps)).toMatchObject({ ok: false, error: "invalid_input" })
    // The refusals wrote nothing: the disk still holds the one approve line.
    expect(JSON.parse(await readFile(configPath, "utf8")).tools.modes).toEqual({ "app:example-books/post-entry": { mode: "approve", approver: "agent" } })
  })

  it("pins an imported MCP tool target `<alias>/<tool>` too", async () => {
    const client = await setupClient(makeDeps())
    expect(parse(await client.callTool({ name: "tool_modes_set", arguments: { target: "payments/create_transfer", mode: "approve", approver: "human" } }))).toMatchObject({ ok: true, mode: "approve" })
    expect(JSON.parse(await readFile(configPath, "utf8")).tools.modes).toEqual({ "payments/create_transfer": { mode: "approve", approver: "human" } })
    const one = parse(await client.callTool({ name: "tool_modes_get", arguments: { target: "payments/create_transfer" } }))
    expect(one.modes).toEqual({ "payments/create_transfer": { mode: "approve", approver: "human" } })
    await client.close()
  })

  it("refuses an unknown target shape, an unknown mode, and a call with both mode and unset", async () => {
    const deps = makeDeps()
    const badTarget = await toolModesSet({ target: "workflow:review/publish", mode: "approve" }, deps)
    expect(badTarget).toMatchObject({ ok: false, error: "invalid_target" })
    const badMode = await toolModesSet({ target: "app:example-books/post-entry", mode: "always" as ToolExecutionMode }, deps)
    expect(badMode).toMatchObject({ ok: false, error: "invalid_mode" })
    const both = await toolModesSet({ target: "app:example-books/post-entry", mode: "approve", unset: true }, deps)
    expect(both).toMatchObject({ ok: false, error: "invalid_input" })
    expect((await toolModesGet({}, deps)).modes).toEqual({})
  })

  it("refuses a session caller: the modes belong to the daemon's owner", async () => {
    const deps = makeDeps()
    const session = { credentialSessionId: "s1", isHostSpawned: () => true }
    const refused = await toolModesSet({ target: "app:example-books/post-entry", mode: "bypass" }, deps, session)
    expect(refused).toMatchObject({ ok: false, error: "operator_only" })
    // Nothing was written.
    expect((await toolModesGet({}, deps)).modes).toEqual({})
  })
})

describe("toolModesGet / toolModesSet", () => {
  it("expose the same record the config file holds", async () => {
    await toolModesSet({ target: "app:example-books/post-entry", mode: "bypass" }, makeDeps())
    const read = await toolModesGet({}, makeDeps())
    expect(read.modes).toEqual({ "app:example-books/post-entry": { mode: "bypass" } })
    expect(read.path).toBe(configPath)
    expect(toolModesFromConfig(await loadConfig(configPath))).toEqual({ "app:example-books/post-entry": { mode: "bypass" } })
  })
})
