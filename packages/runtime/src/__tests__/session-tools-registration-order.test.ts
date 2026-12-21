/**
 * Pins what `registerSessionTools` registers: every tool name, in
 * registration order, with its description, input schema and annotations.
 * A split of the registrar into per-family files must leave this untouched.
 *
 * `SESSION_TOOLS_LISTING_OUT=<file>` dumps the full listing (one tool per
 * line) so two revisions can be diffed.
 */

import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerSessionTools } from "../session-tools.js"
import { createSessionsRegistry } from "../sessions/sessions.js"

const EXPECTED_COUNT = 116
const EXPECTED_SHA256 = "876035ac7e84a21d5c9bd0c1c80f0eef176498c537f6ba58e7b6dd70f6d603c2"

describe("registerSessionTools registration listing", () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (closers.length) await closers.pop()!()
  })

  it("registers the same tools, in the same order, with the same schemas", async () => {
    const registry = createSessionsRegistry({})
    const { server } = await createMcpServer({ specs: [], name: "test", version: "0" })
    registerSessionTools(server, { registry, workspace: process.cwd() } as never)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "test-client", version: "0" })
    await client.connect(clientTransport)
    closers.push(() => client.close())
    closers.push(async () => registry.shutdown())

    const { tools } = await client.listTools()
    const lines = tools.map(t =>
      JSON.stringify({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
      }),
    )
    if (process.env.SESSION_TOOLS_LISTING_OUT) {
      writeFileSync(process.env.SESSION_TOOLS_LISTING_OUT, lines.join("\n") + "\n")
      writeFileSync(
        process.env.SESSION_TOOLS_LISTING_OUT + ".names",
        tools.map(t => t.name).join("\n") + "\n",
      )
    }
    const sha = createHash("sha256").update(lines.join("\n")).digest("hex")
    expect({ count: tools.length, sha }).toEqual({ count: EXPECTED_COUNT, sha: EXPECTED_SHA256 })
  })
})
