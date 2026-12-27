/**
 * `capability_discover` over the real tool surface: zero, one and two
 * providers, a bundle reached through the skill it carries, the ten-finding
 * cap, and an import the bundle names that the daemon no longer has.
 *
 * Temp HOME, so `bundles.json`, the imported-MCP file and the skill registry
 * all resolve inside the sandbox.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerSessionTools } from "../session-tools.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createBundle, type Bundle } from "../bundles.js"
import { saveImportedMcps } from "../mcp/imports.js"

function parse(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

let prevHome: string | undefined
let home: string

beforeEach(async () => {
  prevHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-capability-tools-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  await rm(home, { recursive: true, force: true })
})

async function open() {
  const server = new McpServer({ name: "capability-tools-test-server", version: "0.0.0" })
  registerSessionTools(server, {
    registry: createSessionsRegistry({ persist: false }),
    workspace: process.cwd(),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "capability-tools-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client, close: async () => client.close() }
}

function bundle(id: string, extra: Partial<Bundle> = {}): Bundle {
  return { id, label: id, mcpImports: [], skills: [], ...extra }
}

describe("capability_discover — what serves a need", () => {
  it("finds nothing, says so, and says how to connect one", async () => {
    const { client, close } = await open()

    const answer = parse(await client.callTool({ name: "capability_discover", arguments: { query: "mail" } }))

    expect(answer.findings).toEqual([])
    expect(answer.total).toBe(0)
    expect(answer.truncated).toBe(false)
    // No provider: the answer names the shortest path to one.
    expect(answer.next).toContain("mcp_import")
    expect(answer.next).toContain("bundle_create")
    expect(answer.next).toContain("provides")

    await close()
  })

  it("returns the one bundle that claims the capability", async () => {
    await createBundle(bundle("mail-read", { label: "Mail, read-only", provides: [{ capability: "mail", access: "read" }] }))
    const { client, close } = await open()

    const answer = parse(await client.callTool({ name: "capability_discover", arguments: { query: "mail" } }))

    expect(answer.findings).toHaveLength(1)
    expect(answer.findings[0]).toMatchObject({
      kind: "bundle",
      id: "mail-read",
      capability: "mail",
      access: "read",
      matchedOn: "capability",
    })
    // A provider exists, so there is nothing left to connect.
    expect(answer.next).toBeUndefined()

    await close()
  })

  it("returns both bundles that claim the same capability at two access levels", async () => {
    await createBundle(bundle("mail-read", { provides: [{ capability: "mail", access: "read" }] }))
    await createBundle(bundle("mail-draft", { provides: [{ capability: "mail", access: "write" }] }))
    const { client, close } = await open()

    const answer = parse(await client.callTool({ name: "capability_discover", arguments: { query: "Mail" } }))

    expect(answer.findings.map((f: any) => [f.id, f.access])).toEqual([
      ["mail-read", "read"],
      ["mail-draft", "write"],
    ])
    expect(answer.total).toBe(2)

    await close()
  })
})

describe("capability_discover — a plain-language request", () => {
  it("reaches a bundle through the skill it carries", async () => {
    const source = join(home, "src-mail-triage")
    await mkdir(source, { recursive: true })
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: mail-triage\ndescription: Draft a reply to everyone on a mail thread, with attachments.\n---\n\nRead the thread, then draft.\n",
    )
    const unopened = await open()
    const imported = parse(await unopened.client.callTool({ name: "skill_import", arguments: { path: source } }))
    await unopened.close()
    expect(imported.id).toBe("mail-triage")
    // The bundle claims no capability at all: the skill alone is the link.
    await createBundle(bundle("mail-desk", { label: "Mail desk", skills: ["mail-triage"] }))

    const { client, close } = await open()
    const answer = parse(
      await client.callTool({ name: "capability_discover", arguments: { query: "prepare a reply to everyone" } }),
    )

    const kinds = answer.findings.map((f: any) => `${f.kind}:${f.id}`)
    expect(kinds).toContain("bundle:mail-desk")
    expect(kinds).toContain("skill:mail-triage")
    expect(answer.findings.find((f: any) => f.kind === "bundle")).toMatchObject({
      matchedOn: "skill",
      capability: null,
      access: null,
    })
    // Nothing with `provides` answers it, so the answer still says how to declare one.
    expect(answer.next).toContain("provides")
    // A finding is a name, never a tool definition.
    const serialized = JSON.stringify(answer)
    expect(serialized).not.toContain("inputSchema")
    expect(serialized).not.toContain('"properties"')

    await close()
  })
})

describe("capability_discover — bounds and host facts", () => {
  it("caps the answer at ten findings and says it truncated", async () => {
    for (let index = 0; index < 12; index += 1) {
      await createBundle(bundle(`mail-${index}`, { provides: [{ capability: "mail", access: "read" }] }))
    }
    const { client, close } = await open()

    const answer = parse(await client.callTool({ name: "capability_discover", arguments: { query: "mail" } }))

    expect(answer.findings).toHaveLength(10)
    expect(answer.total).toBe(12)
    expect(answer.truncated).toBe(true)

    await close()
  })

  it("reports an import the bundle names but the daemon no longer has", async () => {
    await saveImportedMcps({
      version: 1,
      imports: [
        {
          id: "manual:mailer",
          alias: "mailer",
          addedAt: new Date().toISOString(),
          snapshot: {
            id: "manual:mailer",
            source: "workspace",
            scope: "global",
            name: "mailer",
            type: "http",
            url: "http://127.0.0.1:1/mcp",
          },
        },
      ],
    })
    await createBundle(
      bundle("mail-live", { mcpImports: ["manual:mailer"], provides: [{ capability: "mail", access: "read" }] }),
    )
    // The import is removed under the bundle's feet.
    await saveImportedMcps({ version: 1, imports: [] })
    const { client, close } = await open()

    const answer = parse(await client.callTool({ name: "capability_discover", arguments: { query: "mail" } }))

    expect(answer.findings[0].servers).toEqual([{ import: "manual:mailer", state: "missing", toolCount: null }])

    await close()
  })
})
