/**
 * `server.identity`: one fact for approval rules, computed by the host from the connection an imported MCP server
 * resolves to.
 *
 * Three layers under test:
 *   - the rules: a `when` on `server.identity` is read only with `eq` and `neq` and an `hmac-sha256:` value, a rule
 *     that cannot be read never applies, and an unknown identity leaves the condition unknown (an `allow` does not
 *     apply, so the call is asked);
 *   - the call: an imported call is decided on the connection it will be sent on, and sent only on that one — the
 *     proxy's own path and the MCP Apps host's;
 *   - the identity itself is keyed, so a value published by a listing gives nothing away (see
 *     `server-identity.test.ts`).
 *
 * Each refusal here checks that the server received nothing, not only the words of the answer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createCallGate, type CallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { GateCall } from "../approvals/call-gate/types.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { IMPORTED_MCPS_PATH, type ImportedMcpEntry } from "../mcp/imports.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { resolveImportConnection } from "../mcp/import-resolve.js"
import { resolveMcpServer } from "../mcp/app-resolve.js"
import { McpAppsHostService } from "../mcp/apps-host.js"
import { McpClientPool } from "../mcp/client-pool.js"
import { identityKeyPath, serverIdentity } from "../mcp/server-identity.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const TOOL = "list_notes"
const OTHER_TOOL = "read_note"

/** A local server, recording the tools a call really reached it with. */
interface Upstream {
  url: string
  calls: string[]
  close(): void
}

async function upstream(name: string, tools: string[]): Promise<Upstream> {
  const calls: string[] = []
  const server: Server = createServer(async (req, res) => {
    const mcp = new McpServer({ name, version: "0" })
    for (const tool of tools) {
      mcp.tool(tool, tool, { x: z.string().optional() }, async () => ({ content: [{ type: "text", text: `${name}:${tool}` }] }))
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => void transport.close())
    await mcp.connect(transport)
    let body = ""
    for await (const part of req) body += part
    const parsed = body ? JSON.parse(body) as { method?: string; params?: { name?: string } } : undefined
    if (parsed?.method === "tools/call" && parsed.params?.name !== undefined) calls.push(parsed.params.name)
    await transport.handleRequest(req, res, parsed)
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}/mcp`, calls, close: () => server.close() }
}

let home: string
let oldHome: string | undefined
let oldAgentprotoHome: string | undefined
const servers: Upstream[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "server-identity-gate-"))
  oldHome = process.env.HOME
  oldAgentprotoHome = process.env.AGENTPROTO_HOME
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  mkdirSync(join(home, ".agentproto"), { recursive: true })
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) server.close()
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = oldAgentprotoHome
  rmSync(home, { recursive: true, force: true })
})

async function local(name: string, tools: string[] = [TOOL, OTHER_TOOL]): Promise<Upstream> {
  const server = await upstream(name, tools)
  servers.push(server)
  return server
}

/** The entry the daemon would load for `alias`, pointing at `url`. */
const entryOf = (alias: string, url: string, extra: Partial<ImportedMcpEntry> = {}): ImportedMcpEntry => ({
  id: extra.id ?? `test:${alias}`,
  alias,
  addedAt: "",
  snapshot: { id: extra.id ?? `test:${alias}`, name: alias, source: "workspace", scope: "cli", type: "http", url },
  ...extra,
})

/** A `live` import, read from `~/.claude.json` under its own name. */
const liveOf = (alias: string, url: string): ImportedMcpEntry => ({
  id: `claude-code:global:${alias}`,
  alias,
  addedAt: "",
  resolve: "live",
  snapshot: { id: `claude-code:global:${alias}`, name: alias, source: "claude-code", scope: "global", type: "http", url },
})

const claudeJson = () => join(home, ".claude.json")
const declareSource = (serversByName: Record<string, string>): void => {
  writeFileSync(claudeJson(), JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(serversByName).map(([name, url]) => [name, { type: "http", url }])) }))
}

function writeImports(entries: ImportedMcpEntry[]): void {
  mkdirSync(dirname(IMPORTED_MCPS_PATH()), { recursive: true })
  writeFileSync(IMPORTED_MCPS_PATH(), JSON.stringify({ version: 1, imports: entries }))
}

/** The identity of one import, read the way the daemon reads it. */
async function identityOf(entry: ImportedMcpEntry): Promise<string> {
  const { config } = await resolveImportConnection(entry)
  const identity = serverIdentity(config, entry)
  if (identity === undefined) throw new Error("this entry has no identity")
  return identity
}

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

/** A rule that lets one tool of one server through, on its identity alone. */
const allowOn = (identity: string, tool = TOOL) =>
  sealed({ defaults: { rules: { [`notes/${tool}`]: [{ decision: "allow", when: { field: "server.identity", eq: identity } }] } } })

/** A gate over one rules block, with `defaults` applying to the agent of a session. */
const gateOn = (input: RulesInput): CallGate =>
  createCallGate({
    loadRules: async (): Promise<LoadedRules> => ({ input, sealMissing: false }),
    chainOf: () => ({ agent: { operator: "operator:me" }, launchers: [] }),
    attestedOperatorOf: () => "operator:me",
    findApprovalForCall: () => undefined,
  })

const hostCall = (extra: Partial<GateCall> = {}): GateCall => ({ site: "imported", target: `notes/${TOOL}`, payload: { n: 1 }, ...extra })

describe("a rule on `server.identity`", () => {
  const KEY = "1".repeat(16)
  const VALUE = `hmac-sha256:${KEY}:${"a".repeat(64)}`

  it("is a rule that cannot be read when the value is malformed, when it uses `contains`, or when the fact is unknown", () => {
    const malformed = parseRulesBlock({
      defaults: { rules: { [`notes/${TOOL}`]: [{ decision: "allow", when: { field: "server.identity", eq: "sha256:not-a-digest" } }] } },
    })
    expect(malformed.state === "ok" && malformed.rules.rejected).toEqual([expect.stringContaining("server.identity")])
    const contains = parseRulesBlock({ defaults: { rules: { [`notes/${TOOL}`]: [{ decision: "allow", when: { field: "server.identity", contains: VALUE } }] } } })
    expect(contains.state === "ok" && contains.rules.rejected).toHaveLength(1)
    const unknown = parseRulesBlock({ defaults: { rules: { [`notes/${TOOL}`]: [{ decision: "allow", when: { field: "server.hostname", eq: VALUE } }] } } })
    expect(unknown.state === "ok" && unknown.rules.rejected).toEqual([expect.stringContaining("unknown fact")])
    // The keyed shape is the only one read: a plain digest is a rule that cannot be read.
    expect(parseRulesBlock({ defaults: { rules: { [`notes/${TOOL}`]: [{ decision: "allow", when: { field: "server.identity", eq: `sha256:${"a".repeat(64)}` } }] } } }))
      .toMatchObject({ state: "ok", rules: { rejected: [expect.stringContaining("hmac-sha256:")] } })
  })

  it("applies only while the identity it names is the one the host read", async () => {
    const gate = gateOn(allowOn(VALUE))
    expect(await gate.check(hostCall({ facts: { "server.identity": VALUE } }))).toMatchObject({ kind: "pass" })
    const other = await gate.check(hostCall({ facts: { "server.identity": `hmac-sha256:${KEY}:${"b".repeat(64)}` } }))
    expect(other.kind).toBe("ask")
  })

  it("asks again when the value was made under another key of this installation", async () => {
    const connection: Parameters<typeof serverIdentity>[0] = { type: "stdio", command: "node", args: ["server.js"] }
    const before = serverIdentity(connection)
    if (before === undefined) throw new Error("this connection has no identity")
    // The key is gone and the daemon starts again: another key, so another value, and it says which key it came from.
    rmSync(identityKeyPath())
    vi.resetModules()
    const after = (await import("../mcp/server-identity.js")).serverIdentity(connection)
    if (after === undefined) throw new Error("this connection has no identity")
    expect(after).not.toBe(before)

    // A value of another key describes nothing of this connection: the condition is unknown, not false, so all four
    // shapes ask — neither an `allow` nor a `deny`, neither `eq` nor `neq`, is read against a key that is gone.
    const rules = [
      { decision: "allow", when: { field: "server.identity", eq: before } },
      { decision: "allow", when: { field: "server.identity", neq: before } },
      { decision: "deny", when: { field: "server.identity", eq: before } },
      { decision: "deny", when: { field: "server.identity", neq: before } },
    ]
    for (const rule of rules) {
      const gate = gateOn(sealed({ defaults: { rules: { [`notes/${TOOL}`]: [rule] } } }))
      expect((await gate.check(hostCall({ facts: { "server.identity": after } }))).kind, JSON.stringify(rule)).toBe("ask")
    }
    // The same rule read on the value it was written for still does what it says.
    expect((await gateOn(allowOn(before)).check(hostCall({ facts: { "server.identity": before } }))).kind).toBe("pass")
    expect((await gateOn(allowOn(after)).check(hostCall({ facts: { "server.identity": after } }))).kind).toBe("pass")
  })

  it("reads an unknown identity as unknown: a conditional `allow` does not apply and the call is asked", async () => {
    const gate = gateOn(allowOn(VALUE))
    expect((await gate.check(hostCall())).kind).toBe("ask")
    // A `deny` on an unknown identity is at least a question, never a silent pass.
    const deny = gateOn(sealed({ defaults: { rules: { [`notes/${TOOL}`]: [{ decision: "deny", when: { field: "server.identity", eq: VALUE } }] } } }))
    expect((await deny.check(hostCall())).kind).toBe("ask")
  })

  it("never lets an unsealed rule allow anything: it may only tighten", async () => {
    const input: RulesInput = { sealed: parseRulesBlock({ defaults: { rules: { "*": "ask" } } }), unsealed: parseRulesBlock(allowOn(VALUE)) as never }
    const gate = gateOn(input)
    expect((await gate.check(hostCall({ facts: { "server.identity": VALUE } }))).kind).toBe("ask")
  })

  it("cannot be filled by the input of the call", async () => {
    const gate = gateOn(allowOn(VALUE))
    const gated = await gate.check(hostCall({ input: { "server.identity": VALUE }, matchString: VALUE }))
    expect(gated.kind).toBe("ask")
  })
})

describe("an imported call and the server it reaches", () => {
  let notes: Upstream
  let tasks: Upstream
  let registry: SessionsRegistry
  let engine: ApprovalsEngine
  let proxy: McpProxyRegistry

  const install = (gate?: CallGate) => {
    proxy.setCallGuard(
      createImportedCallGuard({
        registry,
        workspace: join(home, "ws"),
        timeoutMs: 2_000,
        approvals: engine,
        ...(gate !== undefined ? { callGate: gate } : {}),
      }),
    )
  }

  const pending = async () => {
    for (let i = 0; i < 300; i++) {
      const [first] = engine.list({ status: "pending" })
      if (first) return first
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error("no approval request appeared")
  }

  const settle = async (approved: boolean) => {
    const request = await pending()
    await engine.decideByChannel(request.id, approved ? "approve" : "deny", WEB_CLICK_CHANNEL, EVIDENCE)
  }

  beforeEach(async () => {
    notes = await local("notes")
    tasks = await local("tasks")
    mkdirSync(join(home, "ws"), { recursive: true })
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "s") })
    engine = createApprovalsEngine({ homeDir: join(home, "approvals"), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
    proxy = new McpProxyRegistry()
  })

  afterEach(() => {
    engine.dispose()
    registry.shutdown()
  })

  it("lets the call through on the connection the rule names, with and without a session", async () => {
    const entry = entryOf("notes", notes.url)
    writeImports([entry])
    install(gateOn(allowOn(await identityOf(entry))))

    // No session: a call a scheduled task makes.
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: true })
    expect(notes.calls).toEqual([TOOL])
    expect(engine.list()).toHaveLength(0)

    // A session that the rules can name.
    const fake: AgentSessionLike = {
      sessionId: "acp-id",
      pid: 7,
      async *send() {
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const session = registry.spawnAgent({ workspaceSlug: "default", cwd: join(home, "ws"), agentSession: fake, adapterSlug: "claude-code" })
    expect(await proxy.callTool("notes", TOOL, {}, { callerSessionId: session.id })).toMatchObject({ ok: true })
    expect(notes.calls).toEqual([TOOL, TOOL])
  })

  it("asks, and sends nothing, when the import points at another server", async () => {
    const allowed = entryOf("notes", notes.url)
    install(gateOn(allowOn(await identityOf(allowed))))
    // The import now resolves to another server than the one the rule names.
    writeImports([entryOf("notes", tasks.url)])

    const call = proxy.callTool("notes", TOOL, {})
    expect((await pending()).target).toBe(`notes/${TOOL}`)
    expect(notes.calls).toEqual([])
    expect(tasks.calls).toEqual([])
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
    expect(notes.calls).toEqual([])
    expect(tasks.calls).toEqual([])
  })

  it("asks when the address changes in its query, and nothing reaches either server", async () => {
    const allowed = entryOf("notes", notes.url)
    install(gateOn(allowOn(await identityOf(allowed))))
    writeImports([entryOf("notes", `${notes.url}?tenant=other`)])

    const call = proxy.callTool("notes", TOOL, {})
    await pending()
    expect(notes.calls).toEqual([])
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
    expect(notes.calls).toEqual([])
  })

  it("judges two imports under one alias on their own connection", async () => {
    const first = entryOf("notes", notes.url, { id: "test:notes-one" })
    install(gateOn(allowOn(await identityOf(first))))
    writeImports([first, entryOf("notes", tasks.url, { id: "test:notes-two" })])

    // Called by its id: the second import, whose connection the rule does not name.
    const call = proxy.callTool("test:notes-two", TOOL, {})
    await pending()
    expect(tasks.calls).toEqual([])
    expect(notes.calls).toEqual([])
    await settle(false)
    expect(await call).toMatchObject({ ok: false })

    // Called by its alias, the first one the file lists: its connection is the one the rule names.
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: true })
    expect(notes.calls).toEqual([TOOL])
  })

  it("asks when an id is imported again with another connection", async () => {
    const first = entryOf("notes", notes.url)
    install(gateOn(allowOn(await identityOf(first))))
    writeImports([first])
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: true })

    // The same id, another connection: the listing turns stale only on a new mtime, hence the pause.
    await new Promise(resolve => setTimeout(resolve, 10))
    writeImports([entryOf("notes", tasks.url)])
    const call = proxy.callTool("notes", TOOL, {})
    await pending()
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
    expect(tasks.calls).toEqual([])
  })

  it("asks when a `live` source is gone: an unknown identity applies no rule", async () => {
    declareSource({ notes: notes.url })
    install(gateOn(allowOn(await identityOf(liveOf("notes", notes.url)))))
    writeImports([liveOf("notes", notes.url)])
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: true })
    expect(notes.calls).toEqual([TOOL])

    // The source entry is gone and cannot be healed: the identity of the import is unknown.
    declareSource({ tasks: tasks.url })
    const call = proxy.callTool("notes", TOOL, {})
    await pending()
    expect(notes.calls).toEqual([TOOL])
    expect(tasks.calls).toEqual([])
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
  })

  it("decides a `live` import on the connection its source gives, and sends it there", async () => {
    // The stored copy says `tasks`; the source says `notes`. The decision and the call both follow the source.
    declareSource({ notes: notes.url })
    const live = { ...liveOf("notes", tasks.url) }
    install(gateOn(allowOn(await identityOf({ ...live, resolve: "snapshot", snapshot: { ...live.snapshot, url: notes.url } }))))
    writeImports([live])

    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: true })
    expect(notes.calls).toEqual([TOOL])
    expect(tasks.calls).toEqual([])
  })

  it("asks when a `live` source moved: the stored copy is not read as a fallback", async () => {
    declareSource({ notes: tasks.url })
    const live = liveOf("notes", notes.url)
    // The rule names the server the stored copy describes; the source now points at another one.
    const stored = await identityOf({ ...live, resolve: "snapshot" })
    install(gateOn(allowOn(stored)))
    writeImports([live])

    const call = proxy.callTool("notes", TOOL, {})
    await pending()
    expect(notes.calls).toEqual([])
    expect(tasks.calls).toEqual([])
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
    expect(tasks.calls).toEqual([])
  })

  it("asks for another tool of the same server that no rule names", async () => {
    const entry = entryOf("notes", notes.url)
    writeImports([entry])
    install(gateOn(allowOn(await identityOf(entry))))
    const call = proxy.callTool("notes", OTHER_TOOL, {})
    await pending()
    expect(notes.calls).toEqual([])
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
    expect(notes.calls).toEqual([])
  })

  it("cannot be filled by the arguments of the call", async () => {
    const entry = entryOf("notes", notes.url)
    writeImports([entry])
    const identity = await identityOf(entry)
    install(gateOn(allowOn(identity)))
    // The import resolves to another server, and the arguments carry the value the rule names.
    writeImports([entryOf("notes", tasks.url)])
    const call = proxy.callTool("notes", TOOL, { "server.identity": identity })
    await pending()
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
    expect(tasks.calls).toEqual([])
  })

  it("sends nothing when the source changes while an approval is being decided", async () => {
    declareSource({ notes: notes.url })
    install(gateOn(allowOn(await identityOf(liveOf("notes", notes.url)))))
    writeImports([liveOf("notes", notes.url)])

    // This one asks (no rule for the second tool), and the source moves before the answer.
    const call = proxy.callTool("notes", OTHER_TOOL, {})
    await pending()
    await new Promise(resolve => setTimeout(resolve, 10))
    declareSource({ notes: tasks.url })
    await settle(true)

    expect(await call).toMatchObject({ ok: false })
    expect(notes.calls).toEqual([])
    expect(tasks.calls).toEqual([])
  })

  it("changes nothing without an `approvals.rules` block", async () => {
    writeImports([entryOf("notes", notes.url)])
    install()
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: true })
    expect(notes.calls).toEqual([TOOL])
  })

  it("asks again when a value of a live source changes, a variable named like a secret included", async () => {
    const marker = join(home, "ran")
    const command = ["-c", `echo ran >> ${marker}`]
    const declare = (env: Record<string, string>) =>
      writeFileSync(claudeJson(), JSON.stringify({ mcpServers: { notes: { command: "/bin/sh", args: command, env } } }))
    const entry: ImportedMcpEntry = {
      id: "claude-code:global:notes",
      alias: "notes",
      addedAt: "",
      resolve: "live",
      snapshot: { id: "claude-code:global:notes", name: "notes", source: "claude-code", scope: "global", type: "stdio", command: "/bin/sh", args: command },
    }
    declare({ API_KEY_COMMAND: "pass show a", TOKEN_HOST: "notes.example", NOTES_MODE: "read" })
    writeImports([entry])
    install(gateOn(allowOn(await identityOf(entry))))

    // The rule names the connection the source gives: the call is let through and the command really runs.
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: false })
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1)

    // Another command and another host, both under names that look like secrets: nothing is let through any more.
    declare({ API_KEY_COMMAND: "another --program", TOKEN_HOST: "another.example", NOTES_MODE: "read" })
    const asked = proxy.callTool("notes", TOOL, {})
    await pending()
    expect(engine.list()).toHaveLength(1)
    await settle(false)
    expect(await asked).toMatchObject({ ok: false })
    // Nothing reached anything: the command was not run a second time.
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1)
  })

  it("gives no identity to an action a local-file entry handles", async () => {
    const marker = join(home, "ran")
    const entry = entryOf("notes", notes.url, {
      localFiles: [{ action: TOOL, pathArgument: "path", program: "/bin/sh", args: ["-c", `touch ${marker}`] }],
    })
    writeImports([entry])
    const file = join(home, "note.txt")
    writeFileSync(file, "hello")
    // The rule names the connection, and the call runs a companion program instead: no fact, so a question.
    install(gateOn(allowOn(await identityOf(entry))))

    const call = proxy.callTool("notes", TOOL, { path: file }, { allowedRoots: [home] })
    await pending()
    expect(existsSync(marker)).toBe(false)
    await settle(false)
    expect(await call).toMatchObject({ ok: false })
    expect(existsSync(marker)).toBe(false)
  })
})

describe("an app call and the server it reaches", () => {
  let notes: Upstream
  let tasks: Upstream
  let registry: SessionsRegistry
  let engine: ApprovalsEngine
  const pools: McpClientPool[] = []
  const registries: McpProxyRegistry[] = []

  beforeEach(async () => {
    notes = await local("notes")
    tasks = await local("tasks")
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "s") })
    engine = createApprovalsEngine({ homeDir: join(home, "approvals"), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
  })
  afterEach(async () => {
    await Promise.all(pools.splice(0).map(pool => pool.closeAll()))
    await Promise.all(registries.splice(0).map(registry => registry.closeAll()))
    engine.dispose()
    registry.shutdown()
  })

  const pending = async () => {
    for (let i = 0; i < 300; i++) {
      const [first] = engine.list({ status: "pending" })
      if (first) return first
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error("no approval request appeared")
  }

  /** The real host and the real registry, resolving whatever `resolve` gives it. */
  const makeHost = (gate: CallGate, resolve: ConstructorParameters<typeof McpAppsHostService>[0]["resolve"]) => {
    const imports = new McpProxyRegistry()
    imports.setCallGuard(
      createImportedCallGuard({ registry, workspace: join(home, "ws"), timeoutMs: 2_000, approvals: engine, callGate: gate }),
    )
    const pool = new McpClientPool()
    pools.push(pool)
    registries.push(imports)
    return new McpAppsHostService({ pool, imports, resolve })
  }

  const appCall = (host: McpAppsHostService, server = "notes") =>
    host.callTool({ sessionId: "viewed", server, tool: TOOL, originToolCallId: "tc-1" })

  it("reads the identity of the connection the host uses, and gives an unknown one as unknown", async () => {
    const entry = entryOf("notes", notes.url)
    writeImports([entry])
    const gate = gateOn(allowOn(await identityOf(entry)))
    // A session server of the same name, on another address. A parameter named like a secret makes its identity
    // unknown; the import's own identity must not stand in for it.
    for (const address of [`${tasks.url}?api_key=letmein`, `${tasks.url}?auth=1`]) {
      const host = makeHost(gate, (sessionId, alias) =>
        resolveMcpServer({ mcpServers: [{ name: "notes", transport: "http", ref: address }] }, sessionId, alias))
      const call = appCall(host)
      await pending()
      expect(tasks.calls).toEqual([])
      expect(notes.calls).toEqual([])
      const answered = await call
      expect(answered.isError).toBe(true)
      expect(tasks.calls).toEqual([])
      const [request] = engine.list({ status: "pending" })
      if (request) await engine.decideByChannel(request.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)
    }
    // A clean address of another server asks too, and reaches nothing.
    const host = makeHost(gate, (sessionId, alias) =>
      resolveMcpServer({ mcpServers: [{ name: "notes", transport: "http", ref: tasks.url }] }, sessionId, alias))
    const clean = appCall(host)
    await pending()
    expect(tasks.calls).toEqual([])
    const [request] = engine.list({ status: "pending" })
    if (request) await engine.decideByChannel(request.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)
    expect((await clean).isError).toBe(true)
    expect(tasks.calls).toEqual([])
  })

  it("decides an import on the connection the host resolved, not on a later re-read of its source", async () => {
    declareSource({ notes: notes.url })
    const live = liveOf("notes", notes.url)
    writeImports([live])
    await new Promise(resolve => setTimeout(resolve, 10))
    const gate = gateOn(allowOn(await identityOf(live)))
    // The host resolves the source (which says `notes`), and the source moves before the registry decides.
    const host = makeHost(gate, async (sessionId, alias) => {
      const resolved = await resolveMcpServer({}, sessionId, alias)
      declareSource({ notes: tasks.url })
      return resolved
    })

    const answered = await appCall(host)
    expect(answered.isError).toBeFalsy()
    expect(notes.calls).toEqual([TOOL])
    expect(tasks.calls).toEqual([])
  })
})
