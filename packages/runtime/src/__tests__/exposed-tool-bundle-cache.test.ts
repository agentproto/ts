import fs, { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { registerExposedAppTools, type RegisterExposedAppToolsOptions } from "../apps/exposed-tools.js"
import { createAppRegistry } from "../apps/registry.js"

const appId = "@test/cards"
const readName = "cards_read"
const writeName = "cards_write"
let root: string
let registry: ReturnType<typeof createAppRegistry>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "exposed-cards-"))
  registry = createAppRegistry()
})

afterEach(async () => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  await rm(root, { recursive: true, force: true })
})

function install(dir = root) {
  registry.upsertApp({
    appId,
    dir,
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
    exposes: {
      agents: [],
      workflows: [],
      prefix: "cards",
      tools: [
        { id: "read", description: "Read a card.", access: "read" },
        { id: "write", description: "Write a card.", access: "write" },
      ],
    },
  })
}

function cardPath(dir = root) {
  return join(dir, ".agentproto", "tools", "read", "TOOL.md")
}

async function writeCard(field: string, dir = root, path = cardPath(dir)) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `---
schema: agentproto/tool/v1
id: read
name: Read
description: Read a card.
version: 1.0.0
inputs:
  type: object
  properties:
    ${field}: { type: string }
---
`)
}

async function writeDriver(dir = root) {
  const path = join(dir, ".agentproto", "drivers", "read", "DRIVER.md")
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `---
schema: agentproto/driver/v1
id: read
name: Read
description: Read a card.
version: 1.0.0
kind: builtin
implements:
  - tool: read
    version: "*"
---
`)
  return path
}

async function list(options: Partial<RegisterExposedAppToolsOptions> = {}) {
  const server = new McpServer({ name: "test", version: "0" })
  const client = new Client({ name: "test", version: "0" })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const names = await registerExposedAppTools(server, { appRegistry: registry, mode: "read", ...options })
  if (names.length === 0) return []
  await server.connect(serverSide)
  await client.connect(clientSide)
  try {
    return (await client.listTools()).tools
  } finally {
    await client.close()
    await server.close()
  }
}

async function fields() {
  const tools = await list()
  return Object.keys(tools.find(tool => tool.name === readName)?.inputSchema.properties ?? {})
}

it("sees an app installed after the first request", async () => {
  await writeCard("name")
  expect(await list()).toEqual([])
  install()
  expect(await fields()).toEqual(["name"])
})

it("sees an app updated to a new directory", async () => {
  await writeCard("name")
  install()
  expect(await fields()).toEqual(["name"])
  const next = join(root, "next")
  await writeCard("date", next)
  install(next)
  expect(await fields()).toEqual(["date"])
})

it("applies the app exposure switch on the next request", async () => {
  install()
  expect((await list()).map(tool => tool.name)).toEqual([readName])
  expect(await list({ mode: "off" })).toEqual([])
})

it("stops advertising an installed app when its tool exposure is removed", async () => {
  await writeCard("name")
  install()
  expect(await fields()).toEqual(["name"])
  const app = registry.getApp(appId)!
  registry.upsertApp({ ...app, exposes: { agents: [], workflows: [] } })
  expect(await list()).toEqual([])
})

it("drops a removed app on the next request", async () => {
  await writeCard("name")
  install()
  expect(await fields()).toEqual(["name"])
  registry.removeApp(appId)
  expect(await list()).toEqual([])
})

it("sees an in-place edit with the same size, inode and mtime", async () => {
  install()
  await writeCard("name")
  const time = new Date("2025-01-01T00:00:00Z")
  await utimes(cardPath(), time, time)
  const before = await stat(cardPath())
  expect(await fields()).toEqual(["name"])
  await writeCard("date")
  await utimes(cardPath(), time, time)
  const after = await stat(cardPath())
  expect([after.size, after.ino, after.mtimeMs]).toEqual([before.size, before.ino, before.mtimeMs])
  expect(await fields()).toEqual(["date"])
})

it("sees a card replaced by a different inode at the same size and mtime", async () => {
  install()
  await writeCard("name")
  const time = new Date("2025-01-01T00:00:00Z")
  await utimes(cardPath(), time, time)
  expect(await fields()).toEqual(["name"])
  const next = join(root, "next.md")
  await writeCard("date", root, next)
  await utimes(next, time, time)
  await rename(next, cardPath())
  expect(await fields()).toEqual(["date"])
})

it("sees a new card", async () => {
  install()
  expect(await fields()).toEqual(["args"])
  await writeCard("name")
  expect(await fields()).toEqual(["name"])
})

it("sees a removed card", async () => {
  install()
  await writeCard("name")
  expect(await fields()).toEqual(["name"])
  await rename(dirname(cardPath()), join(root, "removed"))
  expect(await fields()).toEqual(["args"])
})

it("shares concurrent loads and reads no cards on the next request", async () => {
  install()
  await writeCard("name")
  const driver = await writeDriver()
  const reads = vi.spyOn(fs, "readFile")
  syncBuiltinESMExports()
  const cardReads = (path: string) => reads.mock.calls.filter(([file]) => file === path).length
  expect(await Promise.all([fields(), fields()])).toEqual([["name"], ["name"]])
  expect(cardReads(cardPath())).toBe(1)
  expect(cardReads(driver)).toBe(1)
  reads.mockClear()
  expect(await fields()).toEqual(["name"])
  expect(cardReads(cardPath())).toBe(0)
  expect(cardReads(driver)).toBe(0)
})

it("filters each caller separately after warming the cache", async () => {
  install()
  await writeCard("name")
  const granted = await list({ caller: { optIn: [writeName] } })
  expect(granted.map(tool => tool.name)).toEqual([readName, writeName])
  expect((await list()).map(tool => tool.name)).toEqual([readName])
})

it("keeps the existing fallback for an unreadable card and recovers after repair", async () => {
  install()
  await writeCard("name")
  expect(await fields()).toEqual(["name"])
  const file = cardPath()
  await rename(file, join(root, "saved.md"))
  await mkdir(file)
  expect(await fields()).toEqual(["args"])
  await rm(file, { recursive: true })
  await rename(join(root, "saved.md"), file)
  expect(await fields()).toEqual(["name"])
})

it("invalidates the bundle when a driver changes, disappears or comes back", async () => {
  install()
  await writeCard("name")
  expect(await fields()).toEqual(["name"])
  const path = await writeDriver()
  expect(await fields()).toEqual(["name"])
  await writeFile(path, "invalid manifest")
  expect(await fields()).toEqual(["args"])
  await rm(dirname(path), { recursive: true })
  expect(await fields()).toEqual(["name"])
})
