/**
 * The daemon's full tool surface, read from a real booted gateway.
 *
 * `bootToolSurface()` boots a gateway the way `daemon-tool-names.test.ts`
 * always did (isolated HOME, nothing persisted, every conditional tool family
 * wired, llm-endpoint tools registered on a scratch server) and returns, per
 * tool: name, description, input JSON schema and the MCP profiles that expose
 * it. `validate()` runs args through the REAL zod schema of a tool, the same
 * way the MCP SDK does on a call (`McpServer.validateToolInput`), without
 * running the tool. It returns the parsed value so a caller can spot keys
 * that zod silently stripped.
 *
 * The runtime build serialises this surface to `dist/tool-surface.json`
 * (`scripts/gen-tool-surface.mjs`).
 *
 * For build scripts and isolated test processes ONLY: `bootToolSurface()`
 * mutates process-wide `HOME` / `AGENTPROTO_HOME` and deletes the temp HOME on
 * `close()`, while runtime modules keep the paths they resolved under it. Do
 * not call it from a long-lived process (a daemon, a server): run it in its
 * own process and exit after `close()`.
 *
 * HOME and AGENTPROTO_HOME are replaced by a temp dir before ANY runtime
 * module is imported (some read `~/.agentproto` at load), so every runtime
 * import in this file is dynamic. Do not add a static runtime import.
 */

import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
// Plain data, loads no runtime module: safe as a static import.
import { DAEMON_TOOL_NAMES } from "./daemon-tool-names.generated.js"

export interface ToolSurfaceEntry {
  name: string
  description: string
  /** JSON schema of the tool input, as `tools/list` serves it. */
  inputSchema: Record<string, unknown>
  /** MCP profiles exposing the tool (`profilesExposingTool`). */
  profiles: string[]
}

export interface ToolSurfaceFile {
  tools: ToolSurfaceEntry[]
}

export type ToolValidation =
  | { ok: true; value: unknown }
  | { ok: false; error: string }

export interface ToolSurfaceHandle {
  /** Sorted by name. */
  tools: ToolSurfaceEntry[]
  /** Does `args` pass the real zod schema of `tool`? Never runs the tool. */
  validate(tool: string, args: unknown): Promise<ToolValidation>
  /** Stops the gateway and removes the temp HOME. */
  close(): Promise<void>
}

type RegisteredTool = { inputSchema?: unknown; enabled?: boolean }
type ServerInternals = {
  _registeredTools?: Record<string, RegisteredTool>
  validateToolInput?: (tool: RegisteredTool, args: unknown, name: string) => Promise<unknown>
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

/** An object whose every method resolves to undefined. */
function noopStub(): never {
  return new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : async () => undefined) }) as never
}
const noopFn = (): never => (async () => undefined) as never
const listFn = (): never => (async () => []) as never

async function listOver(server: unknown): Promise<{ name: string; description?: string; inputSchema: unknown }[]> {
  const { server: lowLevel } = server as { server: { connect(t: unknown): Promise<void> } }
  const [a, b] = InMemoryTransport.createLinkedPair()
  await lowLevel.connect(b)
  const client = new Client({ name: "tool-surface", version: "0" }, { capabilities: {} })
  await client.connect(a)
  try {
    const tools: { name: string; description?: string; inputSchema: unknown }[] = []
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined)
      tools.push(...page.tools)
      cursor = page.nextCursor
    } while (cursor)
    return tools
  } finally {
    await client.close()
  }
}

/**
 * Compare booted tool names with `DAEMON_TOOL_NAMES`: `missing` are names the
 * list expects that did not boot, `extra` booted names the list lacks.
 */
export function diffToolNames(tools: readonly { name: string }[]): { missing: string[]; extra: string[] } {
  const booted = new Set(tools.map(t => t.name))
  const expected = new Set<string>(DAEMON_TOOL_NAMES)
  return {
    missing: [...expected].filter(n => !booted.has(n)).sort(),
    extra: [...booted].filter(n => !expected.has(n)).sort(),
  }
}

/**
 * Boot the full tool surface. Build scripts and isolated test processes only:
 * it swaps process-wide HOME / AGENTPROTO_HOME (see the file header).
 */
export async function bootToolSurface(): Promise<ToolSurfaceHandle> {
  const home = await mkdtemp(join(tmpdir(), "tool-surface-"))
  const saved = { HOME: process.env.HOME, AGENTPROTO_HOME: process.env.AGENTPROTO_HOME }
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  const restore = (): void => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }

  let gateway: { stop(): Promise<void>; internalMcpServer(): Promise<unknown> } | undefined
  try {
    // One import of the package entry: the build keeps it external so the
    // tool-surface bundle does not carry a second copy of the runtime.
    const { createGateway, registerLlmEndpointTools, profilesExposingTool } = await import("../index.js")
    const { createMcpServer } = await import("@agentproto/mcp-server")

    const workspace = await mkdtemp(join(home, "ws-"))
    gateway = await createGateway({
      workspace,
      specs: [],
      port: await freePort(),
      boot: false,
      persist: false,
      persistPath: join(workspace, "sessions.json"),
      // Every optional dependency `agentproto serve` wires, stubbed: several
      // tool families only register when theirs is present (workflow_* needs
      // an agent resolver, pair_*/device_* the pairing registry, ...). The
      // tools close over these; listing them calls nothing beyond lifecycle
      // hooks, so every method is a no-op.
      pairingRegistry: noopStub(),
      hostRegistry: noopStub(),
      joinTokens: noopStub(),
      resolveAgentAdapter: noopFn(),
      installAgentAdapter: noopFn(),
      listAgentAdapters: listFn(),
      listBrowserAdapters: listFn(),
      resolveBrowserAdapter: noopFn(),
      listCatalogModels: listFn(),
      listHarnessCapabilities: listFn(),
      listWorktreeStatuses: listFn(),
      provisionWorktree: noopFn(),
      readBranchGcVerdict: noopFn(),
      recordBranchGcVerdict: noopFn(),
      resolveOpenPr: noopFn(),
      resolvePrState: noopFn(),
      runBranchGc: noopFn(),
      runWorktreeAutoReclaim: noopFn(),
      runWorktreeGc: noopFn(),
      listSandboxProviders: listFn(),
      resolveSandboxProvider: noopFn(),
    })

    const main = await gateway.internalMcpServer()
    // The daemon registers the llm-endpoint tools only when
    // `features.llmEndpoint` is on: register them on a scratch server so no
    // sidecar starts.
    const { server: scratch } = await createMcpServer({ specs: [], name: "llm-endpoint-scratch", version: "0" })
    registerLlmEndpointTools(scratch, { registry: {} as never })

    const { registerSudoTools } = await import("../sudo/tools.js")
    const { createSudoService } = await import("../sudo/service.js")
    registerSudoTools(scratch, createSudoService(undefined), "tool-surface")

    const servers = [main, scratch] as ServerInternals[]
    const owner = new Map<string, ServerInternals>()
    const byName = new Map<string, ToolSurfaceEntry>()
    for (const server of servers) {
      for (const t of await listOver(server)) {
        if (byName.has(t.name)) continue
        owner.set(t.name, server)
        byName.set(t.name, {
          name: t.name,
          description: t.description ?? "",
          inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
          profiles: profilesExposingTool(t.name),
        })
      }
    }
    const tools = [...byName.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
    const gw = gateway

    return {
      tools,
      async validate(tool, args) {
        const server = owner.get(tool)
        if (!server) return { ok: false, error: `unknown tool "${tool}"` }
        if (typeof server._registeredTools !== "object" || server._registeredTools === null) {
          return { ok: false, error: "MCP SDK internals changed: no _registeredTools map" }
        }
        const registered = server._registeredTools[tool]
        if (!registered) return { ok: false, error: `unknown tool "${tool}"` }
        if (typeof server.validateToolInput !== "function") {
          return { ok: false, error: "MCP SDK no longer exposes validateToolInput" }
        }
        try {
          return { ok: true, value: await server.validateToolInput(registered, args, tool) }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      },
      async close() {
        try {
          await gw.stop()
        } finally {
          restore()
          await rm(home, { recursive: true, force: true })
        }
      },
    }
  } catch (err) {
    try {
      await gateway?.stop()
    } catch {
      /* best effort */
    }
    restore()
    await rm(home, { recursive: true, force: true })
    throw err
  }
}

/** The serialisable surface: sorted, no timestamp, byte-stable. */
export function renderToolSurface(tools: readonly ToolSurfaceEntry[]): string {
  const sorted = [...tools].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
  return `${JSON.stringify({ tools: sorted.map(t => ({ ...t, profiles: [...t.profiles].sort() })) }, null, 2)}\n`
}
