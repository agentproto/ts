import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerSessionTools } from "../session-tools.js"
import { createSessionsRegistry, type PtyFactory } from "../sessions/sessions.js"

const fakePtyFactory: PtyFactory = () => ({
  pid: 987_654_242,
  write: () => {},
  resize: () => {},
  kill: () => {},
  onData: () => {},
  onExit: () => {},
})

function firstText(result: unknown): string {
  const content = (result as { content?: unknown }).content
  const first = Array.isArray(content) ? content[0] : undefined
  return first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : ""
}

describe("session_rename newSlug", () => {
  let registry: ReturnType<typeof createSessionsRegistry>
  let client: Client

  const spawn = (slug: string) =>
    registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24, slug })
  const rename = (args: Record<string, unknown>) => client.callTool({ name: "session_rename", arguments: args })

  beforeEach(async () => {
    registry = createSessionsRegistry({ persist: false, spawnPty: fakePtyFactory })
    const server = new McpServer({ name: "rename-slug-test", version: "0" })
    registerSessionTools(server, { registry, workspace: process.cwd(), ptyEnabled: true })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    client = new Client({ name: "rename-slug-test-client", version: "0" })
    await client.connect(clientTransport)
  })

  afterEach(async () => {
    await client.close()
    registry.shutdown()
  })

  it("sets the new slug of the session addressed by sessionId, slugified", async () => {
    const a = spawn("first")
    const res = await rename({ sessionId: a.id, newSlug: "My New Handle" })
    expect(res.isError).toBeFalsy()
    expect(JSON.parse(firstText(res)).slug).toBe("my-new-handle")
    expect(registry.get(a.id)?.slug).toBe("my-new-handle")
  })

  it("`slug` still addresses the target: { slug: old, newSlug } renames the right session", async () => {
    const a = spawn("first")
    const b = spawn("second")
    const res = await rename({ slug: "first", newSlug: "renamed" })
    expect(res.isError).toBeFalsy()
    expect(registry.get(a.id)?.slug).toBe("renamed")
    expect(registry.get(b.id)?.slug).toBe("second")
  })

  it("an existing caller { slug, title } still renames the title of the session it addresses", async () => {
    const a = spawn("first")
    const res = await rename({ slug: "first", title: "A title" })
    expect(res.isError).toBeFalsy()
    expect(registry.get(a.id)?.title).toBe("A title")
    expect(registry.get(a.id)?.slug).toBe("first")
  })

  it("addresses a session by its current slug through idOrName", async () => {
    const a = spawn("first")
    const res = await rename({ idOrName: "first", newSlug: "second" })
    expect(res.isError).toBeFalsy()
    expect(registry.get(a.id)?.slug).toBe("second")
  })

  it("refuses a slug a live session holds with slug_taken, the holder and its state named, and changes nothing", async () => {
    const a = spawn("held")
    const b = spawn("other")
    const res = await rename({ sessionId: b.id, newSlug: "held", label: "not applied" })
    expect(res.isError).toBe(true)
    const body = JSON.parse(firstText(res))
    expect(body.error).toBe("slug_taken")
    expect(body.heldBy).toBe(a.id)
    expect(body.message).toContain("already used by the running session")
    expect(registry.get(b.id)?.slug).toBe("other")
    expect(registry.get(b.id)?.label).toBeUndefined()
  })

  it("refuses a slug a STOPPED session holds, which keeps it", async () => {
    const a = spawn("held")
    registry.kill(a.id)
    const b = spawn("other")
    const res = await rename({ sessionId: b.id, newSlug: "held" })
    expect(res.isError).toBe(true)
    const body = JSON.parse(firstText(res))
    expect(body.error).toBe("slug_taken")
    expect(body.message).toContain("killed session")
    expect(registry.get(a.id)?.slug).toBe("held")
    expect(registry.get(b.id)?.slug).toBe("other")
  })

  it("refuses an empty newSlug instead of clearing it", async () => {
    const a = spawn("keep")
    const res = await rename({ sessionId: a.id, newSlug: "  " })
    expect(res.isError).toBe(true)
    expect(JSON.parse(firstText(res)).error).toBe("slug_empty")
    expect(registry.get(a.id)?.slug).toBe("keep")
  })

  it("still renames a label alone and asks for something to rename", async () => {
    const a = spawn("first")
    expect((await rename({ sessionId: a.id, label: "L" })).isError).toBeFalsy()
    const none = await rename({ sessionId: a.id })
    expect(JSON.parse(firstText(none)).error).toBe("nothing_to_rename")
    expect(JSON.parse(firstText(none)).message).toContain("`newSlug`")
  })
})
