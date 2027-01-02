/** `agentproto mcp search`, against a fake source and a local fake server. */
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import type { LibraryEntry, LibraryHit, LibrarySource } from "@agentproto/runtime/mcp-library"
import { afterEach, describe, expect, it } from "vitest"
import { formatHit, mcpSearch, parseSearchArgs } from "../commands/mcp-search.js"

let server: Server | undefined
afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined })

async function openServer(): Promise<number> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", c => chunks.push(c))
    req.on("end", () => {
      const m = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { id?: number; method?: string }
      res.writeHead(m.method === "notifications/initialized" ? 202 : 200, { "content-type": "application/json" })
      res.end(m.method === "notifications/initialized" ? "" : JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [] } }))
    })
  })
  await new Promise<void>(r => server!.listen(0, "127.0.0.1", r))
  return (server.address() as AddressInfo).port
}

const entry = (port: number): LibraryEntry => ({ source: "fake", name: "com.example/tool", title: "Tool\u202e", description: "does things", url: `http://tool.example:${port}/mcp`, transport: "http", publisher: "example.com", publisherConfirmed: true, needsHeader: false })
const probe = { resolve: async () => ["127.0.0.1"], admits: () => true, retryDelayMs: 0, timeoutMs: 1500 }

describe("mcp search", () => {
  it("parses words, --json and --limit, and needs three characters", () => {
    expect(parseSearchArgs(["my", "tool", "--json", "--limit", "3"])).toEqual({ query: "my tool", json: true, limit: 3 })
    expect(parseSearchArgs(["ab"])).toMatchObject({ error: expect.any(String) })
    expect(parseSearchArgs(["abc", "--limit", "0"])).toMatchObject({ error: expect.any(String) })
  })

  it("shows who published a server that answered, and says a failed source instead of 'nothing found'", async () => {
    const port = await openServer()
    const out: string[] = []
    const good: LibrarySource = { id: "fake", search: async () => [entry(port)] }
    const broken: LibrarySource = { id: "broken", search: async () => { throw new Error("the registry answered 503") } }
    const code = await mcpSearch({ query: "tool", json: false, limit: 5 }, { sources: [good, broken], print: l => void out.push(l), probe })
    const text = out.join("\n")
    expect(code).toBe(0)
    expect(text).toContain("The broken could not be searched: the registry answered 503")
    expect(text).toContain("published by example.com")
    expect(text).toContain("no account needed")
    expect(text).not.toContain("\u202e")
  })

  it("quotes the address in the add command, adds --sse for an SSE server, and offers nothing for a server that needs an account", async () => {
    const port = await openServer()
    const out: string[] = []
    const sse = { ...entry(port), transport: "sse" as const }
    await mcpSearch({ query: "tool", json: false, limit: 5 }, { sources: [{ id: "f", search: async () => [sse] }], print: l => void out.push(l), probe })
    expect(out.join("\n")).toContain(`add: agentproto mcp add <name> --url 'http://tool.example:${port}/mcp' --sse --read-only`)
    server!.removeAllListeners("request")
    server!.on("request", (req, res) => { req.resume(); res.writeHead(401); res.end() })
    const out2: string[] = []
    await mcpSearch({ query: "tool", json: false, limit: 5 }, { sources: [{ id: "f", search: async () => [entry(port)] }], print: l => void out2.push(l), probe })
    expect(out2.join("\n")).not.toContain("add:")
  })

  it("strips invisible characters from the address, in the line and in the add command", () => {
    const hit: LibraryHit = { entry: { ...entry(3000), url: "https://tool.example/mcp\u202e\u0007" }, probe: { status: "open" } }
    const lines = formatHit(hit, 0)
    expect(lines).toContain("   https://tool.example/mcp")
    expect(lines).toContain("   add: agentproto mcp add <name> --url 'https://tool.example/mcp' --read-only")
    for (const line of lines) expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/)
  })

  it("exits 1 when every source failed, in json too", async () => {
    const broken: LibrarySource = { id: "broken", search: async () => { throw new Error("down") } }
    const out: string[] = []
    expect(await mcpSearch({ query: "tool", json: true, limit: 5 }, { sources: [broken], print: l => void out.push(l), probe })).toBe(1)
    expect(JSON.parse(out[0]!).failures).toEqual([{ source: "broken", error: "down" }])
  })

  it("labels a server that needs a key as a key to provide, not addable", async () => {
    const port = await openServer()
    server!.removeAllListeners("request")
    server!.on("request", (req, res) => { req.resume(); res.writeHead(401); res.end() })
    const out: string[] = []
    await mcpSearch({ query: "tool", json: false, limit: 5 }, { sources: [{ id: "f", search: async () => [entry(port)] }], print: l => void out.push(l), probe })
    expect(out.join("\n")).toContain("key to provide (cannot be added yet)")
    expect(out.join("\n")).not.toContain("Add one with")
  })
})
