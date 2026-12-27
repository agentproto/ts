/**
 * MCP-transport coverage for the bundle tools that carry `provides`:
 * `bundle_create`, `bundle_update` and the `bundle_list` capability filter.
 *
 * The store-level rules live in `bundles.test.ts`; this file is about the
 * SERVED shape, which is where an optional field can silently become
 * required (a schema without `.optional()` still lists it as required).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerSessionTools } from "../session-tools.js"
import { createSessionsRegistry } from "../sessions/sessions.js"

function parse(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

const isError = (result: Awaited<ReturnType<Client["callTool"]>>): boolean =>
  (result as { isError?: boolean }).isError === true

let prevHome: string | undefined
let home: string

beforeEach(async () => {
  prevHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-bundle-tools-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  await rm(home, { recursive: true, force: true })
})

async function open(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = new McpServer({ name: "bundle-tools-test-server", version: "0.0.0" })
  registerSessionTools(server, { registry: createSessionsRegistry({ persist: false }), workspace: home })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "bundle-tools-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client, close: async () => client.close() }
}

describe("bundle tools — provides", () => {
  it("creates and updates a bundle without provides (the field stays optional)", async () => {
    const { client, close } = await open()

    const created = await client.callTool({ name: "bundle_create", arguments: { id: "plain", label: "Plain" } })
    expect(isError(created), JSON.stringify(created)).toBe(false)
    expect(parse(created).provides).toBeUndefined()

    const updated = await client.callTool({ name: "bundle_update", arguments: { id: "plain", label: "Plain 2" } })
    expect(isError(updated), JSON.stringify(updated)).toBe(false)
    expect(parse(updated)).toMatchObject({ id: "plain", label: "Plain 2" })

    await close()
  })

  it("stores provides, and bundle_list keeps the bundles that declare the capability", async () => {
    const { client, close } = await open()

    for (const [id, label, access] of [
      ["mail-read", "Mail (read)", "read"],
      ["mail-draft", "Mail (drafts)", "write"],
    ] as const) {
      const res = await client.callTool({
        name: "bundle_create",
        arguments: { id, label, provides: [{ capability: "mail", access }] },
      })
      expect(isError(res), JSON.stringify(res)).toBe(false)
      expect(parse(res).provides).toEqual([{ capability: "mail", access }])
    }
    await client.callTool({ name: "bundle_create", arguments: { id: "unlabelled", label: "Unlabelled" } })

    const all = parse(await client.callTool({ name: "bundle_list", arguments: {} }))
    expect(all.bundles.map((b: { id: string }) => b.id)).toEqual(["mail-read", "mail-draft", "unlabelled"])

    const mail = parse(await client.callTool({ name: "bundle_list", arguments: { capability: "mail" } }))
    expect(mail.bundles.map((b: { id: string }) => b.id)).toEqual(["mail-read", "mail-draft"])
    expect(mail.bundles[0]).toMatchObject({ id: "mail-read", dangling: [] })

    const none = parse(await client.callTool({ name: "bundle_list", arguments: { capability: "files" } }))
    expect(none.bundles).toEqual([])

    await close()
  })

  it("refuses the same capability twice through the tool", async () => {
    const { client, close } = await open()
    const res = await client.callTool({
      name: "bundle_create",
      arguments: {
        id: "twice",
        label: "Twice",
        provides: [
          { capability: "mail", access: "read" },
          { capability: "mail", access: "write" },
        ],
      },
    })
    expect(isError(res)).toBe(true)
    expect(JSON.stringify(res)).toContain("twice")
    await close()
  })
})
