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
 *    reads those literals in the route modules, with the methods they test
 *    (see `scanRoutes` for what is and is not captured). Sorted, since source
 *    order there only reflects which file a route sits in.
 *
 * Host-specific paths and the gateway URL are replaced by placeholders so the
 * files are identical on every machine.
 */

import { readdirSync, readFileSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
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
 *
 * Coupled to the V8 stack format (`at [async] [Type.]name (file:line:col)`)
 * and to vitest keeping function names through its transform: a Node or
 * vitest upgrade that changes either shows up here as a snapshot diff with no
 * registration change. CI runs it on Linux.
 */
function registeringFamily(stack: string): string {
  const frames = stack
    .split("\n")
    .slice(1)
    .map(frame => {
      const at = /^\s*at (?:async )?(?:(\S+) \()?(?:file:\/\/)?([^()]+?):\d+:\d+\)?$/.exec(frame)
      // Windows paths use `\\`: compare and print with `/` only.
      return { fn: at?.[1]?.split(".").at(-1), file: (at?.[2] ?? "").replaceAll("\\", "/") }
    })
    // The wrappers that count and gate the calls (reserved-acts, tool-deny-gate) sit between a registration and its caller: their frames are not the caller.
    .filter(f => f.file !== "" && !f.file.includes("/node_modules/") && !f.file.includes("/__tests__/") && !/\/(?:operator-proof\/reserved-acts|tools\/tool-deny-gate)\.ts$/.test(f.file))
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

/**
 * Maintenance point: a route module outside `http/` whose file name has no
 * `http` or `route` must be added to ROUTE_HANDLERS, or its routes are left
 * out of the snapshot without failing the test.
 *
 * The modules that serve routes: everything under `http/`, the modules named
 * for it elsewhere (`approvals/http.ts`, `messaging/a2a-card-http.ts`,
 * `approvals/inbox/route.ts`…), and the route handlers that carry no such name.
 * Other files that take an `IncomingMessage` (gates, guards, body readers)
 * test paths without serving them, so their literals are not routes.
 */
const ROUTE_HANDLERS = ["browser/session-browsers.ts", "review/session-prs.ts", "sessions/live-relay.ts"]
const isRouteModule = (rel: string): boolean =>
  rel.startsWith("http/") || /(?:^|[-/])http(?:-[\w-]+)?\.ts$|(?:^|\/)route\.ts$/.test(rel) || ROUTE_HANDLERS.includes(rel)

// `req.method === "GET"`, `(req.method ?? "GET") === "GET"`, and a table entry `{ method: "POST", re: /…/ }`.
const METHOD_RE = /method(?:\s*\?\?\s*"GET"\s*\))?\s*(?:===|:)\s*"(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)"/g
// `req.method !== "GET"` names the excluded method, unless its branch refuses the request (see refusingBranch).
const NEGATED_METHOD_RE = /method(?:\s*\?\?\s*"GET"\s*\))?\s*!==?\s*"(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)"/g
const EXACT_RE = /\b\w*(?:path|Path|pathname)\s*===\s*"(\/[^"]*)"/g
// The early-return guard `if (path !== "/x" || req.method !== "GET") return false`: the route is GET /x.
// A negated path test without a negated method on its line is a gate's exemption list, not a route.
const NEGATED_EXACT_RE = /\b\w*(?:path|Path|pathname)\s*!==?\s*"(\/[^"]*)"/g
// `startsWith("/")` alone matches every path: a guard, not a route.
const PREFIX_RE = /\b\w*(?:path|Path|pathname)\.startsWith\("(\/[^"]+)"\)/g
// A regex literal anchored on a leading slash: `/^\/tasks\/([^/]+)$/`.
const REGEX_RE = /\/\^\\\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])*\/[a-z]*/g

const methodsIn = (text: string, re: RegExp = METHOD_RE): string[] => [...new Set([...text.matchAll(re)].map(m => m[1] as string))].sort()
const patternsIn = (line: string): string[] =>
  /^\s*(\/\/|\*|\/\*)/.test(line)
    ? []
    : [
        ...[...line.matchAll(EXACT_RE)].map(m => m[1] as string),
        ...[...line.matchAll(PREFIX_RE)].map(m => `${m[1]}*`),
        ...[...line.matchAll(REGEX_RE)].map(m => m[0]),
      ]
const braceDelta = (line: string): number => (line.match(/{/g)?.length ?? 0) - (line.match(/}/g)?.length ?? 0)

/**
 * Does the `if` starting at line `j` refuse the request: its branch returns
 * `false` or `null` (not this handler's route) or answers 405? Then `req.method !== "X"`
 * in it means X is the method the route serves.
 */
function refusingBranch(lines: string[], j: number): boolean {
  // The condition may span lines: read on to the line that opens the branch or holds its statement.
  let k = j
  while (k < j + 4 && !/[{;]\s*$|\breturn\b/.test(lines[k] as string)) k++
  let branch = lines.slice(j, k + 1).join("\n")
  let depth = 0
  for (let m = j; m <= k; m++) depth += braceDelta(lines[m] as string)
  for (let m = k + 1; depth > 0 && m < k + 25 && m < lines.length; m++) {
    branch += `\n${lines[m]}`
    depth += braceDelta(lines[m] as string)
  }
  return /\breturn (?:false|null)\b|\b405\b/.test(branch)
}

/** The methods line `j` proves: positive tests, and negated ones whose branch refuses the request. */
function methodsAt(lines: string[], j: number): string[] {
  const line = lines[j] as string
  if (/^\s*(\/\/|\*|\/\*)/.test(line)) return []
  const negated = methodsIn(line, NEGATED_METHOD_RE)
  return [...new Set([...methodsIn(line), ...(negated.length > 0 && refusingBranch(lines, j) ? negated : [])])].sort()
}

/** The lines of the statement around line `i`, which may span lines: a route test is often a multi-line `if (…) {`. */
function conditionAround(lines: string[], i: number): number[] {
  const ends = (l: string | undefined) => l === undefined || /[{};]\s*$/.test(l) || l.trim() === ""
  let start = i
  while (start > i - 4 && !ends(lines[start - 1])) start--
  let end = i
  while (end < i + 4 && !ends(lines[end])) end++
  return Array.from({ length: end - start + 1 }, (_, n) => start + n)
}

/**
 * The methods a route tests after matching its path: `const m = path.match(/^\/tasks\/([^/]+)$/)`
 * then `if (req.method === "GET") {…}` and `if (req.method === "PATCH") {…}`. Read until the
 * next route pattern, or until the block the match opened (or sits in) closes.
 */
function methodsAfter(lines: string[], i: number): string[] {
  const opened = braceDelta(lines[i] as string)
  let depth = opened
  const found: string[] = []
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j] as string
    if (patternsIn(line).length > 0) break
    found.push(...methodsAt(lines, j))
    depth += braceDelta(line)
    if (opened > 0 ? depth <= 0 : depth < 0) break
  }
  return [...new Set(found)].sort()
}

/**
 * `METHOD pattern` for every route literal of the route modules: exact paths,
 * `startsWith` prefixes (`/x*`) and `/^\/…/` regexes. The method is the one
 * tested on the same line, else in the same multi-line condition, else in the
 * code that follows the match. One line per path with every method found for
 * it; `*` is a path no line gives a method (a dispatcher to another module, or
 * a handler for any method). Not captured: paths built at run time (a
 * constant or template), and which options gate a route.
 *
 * Heuristic limits, so read the labels as a change detector, not a spec:
 * `req.method !== "X"` is read as X only when its branch returns `false` or
 * `null` or answers 405 (elsewhere it names the excluded method and is skipped), and
 * that branch is read at most 25 lines deep; the multi-line condition window and the code read after a
 * match can pick up a method from an adjacent branch; a path tested in several
 * places gets the union of their methods.
 */
function scanRoutes(): string[] {
  const routes = new Map<string, Set<string>>()
  for (const file of sourceFiles(SRC)) {
    if (!isRouteModule(relative(SRC, file).split(sep).join("/"))) continue
    const lines = readFileSync(file, "utf8").split("\n")
    const add = (pattern: string, methods: readonly string[]) => {
      const known = routes.get(pattern) ?? new Set<string>()
      for (const method of methods) known.add(method)
      routes.set(pattern, known)
    }
    lines.forEach((line, i) => {
      // `if (path !== "/x" || req.method !== "GET") return false`: the route is GET /x.
      const guardMethods = methodsIn(line, NEGATED_METHOD_RE).length > 0 ? methodsAt(lines, i) : []
      if (guardMethods.length > 0) for (const m of line.matchAll(NEGATED_EXACT_RE)) add(m[1] as string, guardMethods)
      const patterns = patternsIn(line)
      if (patterns.length === 0) return
      // The method tested on the same line wins: `(path === "/a" && GET) ||\n(path === "/b" && POST)`.
      const sameLine = methodsAt(lines, i)
      const inCondition = sameLine.length > 0 ? sameLine : [...new Set(conditionAround(lines, i).flatMap(j => methodsAt(lines, j)))].sort()
      const methods = inCondition.length > 0 ? inCondition : methodsAfter(lines, i)
      for (const pattern of patterns) add(pattern, methods)
    })
  }
  return [...routes]
    .map(([pattern, methods]) => `${methods.size > 0 ? [...methods].sort().join("|") : "*"} ${pattern}`)
    .sort()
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
    // One connection can build more than one server, and they do not finish together: the first answers while another is
    // still registering (measured: 435 ms of schema setup on the first, a few ms on the next). Recording is cut only once
    // every sequence has the same length, so a half-built server is waited for instead of being snapshotted — and the wait
    // has a deadline that fails the test rather than hiding a real difference.
    const settle = async (): Promise<void> => {
      const until = Date.now() + 30_000
      for (;;) {
        const lengths = [...registrations.values()].map(calls => calls.length)
        if (lengths.length > 0 && lengths.every(n => n === lengths[0])) return
        if (Date.now() > until) throw new Error(`the servers never finished registering together (lengths: ${lengths.join(", ")})`)
        await new Promise(done => setTimeout(done, 50))
      }
    }
    recording = true
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`)))
      tools = (await client.listTools()).tools
    } finally {
      await settle()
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
