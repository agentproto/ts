/**
 * Characterization of how the daemon assembles itself, so a refactor that moves
 * code out of `createGateway` or changes how tool families are registered shows
 * up as a snapshot diff instead of a silent change. Sandbox-free: a real
 * `createGateway` on a temp workspace and HOME, nothing booted, nothing persisted.
 *
 * Three snapshots, each a committed file next to this test:
 *  - tools.json: the native tools an operator's bare `/mcp` lists (name,
 *    description, input schema), in the order the server serves them;
 *  - registration-order.txt: where each registration came from, in call
 *    order, read from the stack of a spy on the MCP SDK's two register
 *    methods: the chain of `register…Tool(s)` functions, or the source file
 *    for a tool registered inline;
 *  - routes.txt: the HTTP routes, scanned from the request handler sources.
 *    There is no route table to ask: the router is a chain of
 *    `path === "/x" && req.method === "GET"` tests and regexes, so the scan
 *    reads those literals and the methods tested in the same condition ("*"
 *    when the method is tested elsewhere). Sorted, since source order there only
 *    reflects which file a route sits in.
 *
 * Host-specific paths and the gateway URL are replaced by placeholders so the
 * files are identical on every machine.
 */

import { readdirSync, readFileSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import type { GatewayHandle } from "../index.js"

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..")
const SNAPSHOTS = "./__snapshots__/gateway-assembly"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

/** Host-specific strings to replace, longest first so a path is replaced before its parent. */
function normalizer(pairs: Array<[string, string]>): (text: string) => string {
  const ordered = pairs.filter(([from]) => from.length > 1).sort((a, b) => b[0].length - a[0].length)
  return text => ordered.reduce((acc, [from, to]) => acc.split(from).join(to), text)
}

/**
 * The chain of `register…Tool(s)` functions on the stack, outermost first:
 * the family `createGateway` called, then the helpers it went through. With
 * none (a tool registered inline), the first workspace source file on the
 * stack. Dependencies under node_modules are skipped.
 */
function registeringFamily(stack: string): string {
  const frames = stack
    .split("\n")
    .slice(1)
    .map(frame => {
      const at = /^\s*at (?:async )?(?:(\S+) \()?(?:file:\/\/)?([^()]+?):\d+:\d+\)?$/.exec(frame)
      return { fn: at?.[1]?.split(".").at(-1), file: at?.[2] ?? "" }
    })
    .filter(f => f.file !== "" && !f.file.includes("/node_modules/") && !f.file.includes("/__tests__/"))
  const chain = frames.filter(f => f.fn && /^register[A-Z]\w*Tools?$/.test(f.fn)).map(f => f.fn as string)
  if (chain.length > 0) return [...new Set(chain.reverse())].join(" > ")
  // Anonymous frames are the server wrappers (a Proxy's `tool` trap), not the caller.
  const caller = frames.find(f => f.fn !== undefined && !f.fn.includes("<anonymous>"))
  // A workspace path from its package folder on, whichever checkout it was loaded from.
  return caller ? caller.file.replace(/^.*\/(?=(?:packages|adapters)\/)/, "") : "(unknown)"
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(full)
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : []
  })
}

const METHOD_RE = /method(?:\s*\?\?\s*"GET"\s*\))?\s*===\s*"(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)"/g
const EXACT_RE = /\b\w*(?:path|Path|pathname)\s*===\s*"(\/[^"]*)"/g
const PREFIX_RE = /\b\w*(?:path|Path|pathname)\.startsWith\("(\/[^"]*)"\)/g
// A regex literal anchored on a leading slash: `/^\/tasks\/([^/]+)$/`.
const REGEX_RE = /\/\^\\\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])*\/[a-z]*/g

/** The statement around line `i`, which may span lines: a route test is often a multi-line `if (…) {`. */
function conditionAround(lines: string[], i: number): string {
  const ends = (l: string | undefined) => l === undefined || /[{};]\s*$/.test(l) || l.trim() === ""
  let start = i
  while (start > i - 4 && !ends(lines[start - 1])) start--
  let end = i
  while (end < i + 4 && !ends(lines[end])) end++
  return lines.slice(start, end + 1).join("\n")
}

/** `METHOD pattern` for every route literal in the HTTP request handlers (files that take an `IncomingMessage`). */
function scanRoutes(): string[] {
  const routes = new Set<string>()
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8")
    if (!text.includes("IncomingMessage")) continue
    const lines = text.split("\n")
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
      const patterns = [
        ...[...line.matchAll(EXACT_RE)].map(m => m[1] as string),
        ...[...line.matchAll(PREFIX_RE)].map(m => `${m[1]}*`),
        ...[...line.matchAll(REGEX_RE)].map(m => m[0]),
      ]
      if (patterns.length === 0) return
      // The method tested on the same line wins: `(path === "/a" && GET) ||\n(path === "/b" && POST)`.
      const methodsIn = (text: string) => [...new Set([...text.matchAll(METHOD_RE)].map(m => m[1] as string))].sort()
      const sameLine = methodsIn(line)
      const methods = sameLine.length > 0 ? sameLine : methodsIn(conditionAround(lines, i))
      const method = methods.length > 0 ? methods.join("|") : "*"
      for (const pattern of patterns) routes.add(`${method} ${pattern}`)
    })
  }
  return [...routes].sort()
}

describe("gateway assembly characterization", () => {
  let home = ""
  let gateway: GatewayHandle | undefined
  let normalize: (text: string) => string = text => text
  // Registrations per server: serving one connection may build more than one McpServer.
  const registrations = new Map<McpServer, Array<{ family: string; name: string }>>()
  let recording = false
  let tools: Array<{ name: string; description?: string; inputSchema: unknown }> = []

  beforeAll(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "gateway-assembly-")))
    vi.stubEnv("HOME", home)
    vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
    // Installed before the gateway is built, so wrappers that capture the
    // register methods at build time capture the spied ones.
    for (const method of ["tool", "registerTool"] as const) {
      const original = McpServer.prototype[method] as unknown as (...args: unknown[]) => unknown
      vi.spyOn(McpServer.prototype, method).mockImplementation(function (this: McpServer, ...args: unknown[]) {
        if (recording) {
          const limit = Error.stackTraceLimit
          Error.stackTraceLimit = 64
          const stack = new Error().stack ?? ""
          Error.stackTraceLimit = limit
          const calls = registrations.get(this) ?? []
          calls.push({ family: registeringFamily(stack), name: String(args[0]) })
          registrations.set(this, calls)
        }
        return original.apply(this, args)
      } as never)
    }
    const { createGateway } = await import("../index.js")
    const workspace = await mkdtemp(join(home, "ws-"))
    gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(home, "sessions.json") })
    const tmp = await realpath(tmpdir())
    normalize = normalizer([
      [gateway.url, "<gateway-url>"],
      [workspace, "<workspace>"],
      [home, "<home>"],
      [tmp, "<tmp>"],
      [tmpdir(), "<tmp>"],
      [homedir(), "<home>"],
      [process.cwd(), "<cwd>"],
    ])
    const client = new Client({ name: "gateway-assembly-characterization", version: "0.0.1" })
    recording = true
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`)))
      tools = (await client.listTools()).tools
    } finally {
      recording = false
      await client.close()
    }
  }, 120_000)

  afterAll(async () => {
    await gateway?.stop()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })

  it("serves the operator the same native tools", async () => {
    const served = tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
    await expect(normalize(`${JSON.stringify(served, null, 2)}\n`)).toMatchFileSnapshot(`${SNAPSHOTS}/tools.json`)
  })

  it("registers the tool families in a stable order", async () => {
    const sequences = [...registrations.values()]
    expect(sequences.length).toBeGreaterThan(0)
    // Every server built for the operator is assembled the same way.
    for (const calls of sequences) expect(calls).toEqual(sequences[0])
    // One line per run of consecutive registrations from the same family.
    const runs: Array<{ family: string; tools: string[] }> = []
    for (const { family, name } of sequences[0]!) {
      const last = runs.at(-1)
      if (last?.family === family) last.tools.push(name)
      else runs.push({ family, tools: [name] })
    }
    const text = runs.map(r => `${r.family}: ${r.tools.join(", ")}`).join("\n")
    await expect(normalize(`${text}\n`)).toMatchFileSnapshot(`${SNAPSHOTS}/registration-order.txt`)
  })

  it("serves a stable set of HTTP routes", async () => {
    await expect(`${scanRoutes().join("\n")}\n`).toMatchFileSnapshot(`${SNAPSHOTS}/routes.txt`)
  })
})
