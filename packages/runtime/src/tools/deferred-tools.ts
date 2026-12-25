/**
 * Deferred/lazy MCP tool loading (harness-parity item 3).
 *
 * Motivation: a root `/mcp` session sees every tool the daemon registers —
 * today that's 60+ tools across families (agent_*, session_*, policy_*,
 * routine_*, workflow_*, terminal_*, command_*, file_*, directory_*,
 * browser_*, tunnel_*, mcp_*, inbound_watcher_*) — all with full schemas,
 * loaded upfront, whether or not the session ever touches most of them.
 *
 * NB: imported third-party MCP servers (`mcp_import`) do NOT have this
 * problem — they're already proxied behind `mcp_imported_tool_list` /
 * `mcp_imported_call` (session-tools.ts), a search-then-call pattern that
 * never mounts an upstream server's tools directly. This module addresses
 * the daemon's OWN gateway tools, the part of the surface still eager.
 *
 * ## Why this does NOT use the SDK's enable()/disable()
 *
 * `@modelcontextprotocol/sdk` 1.29.0's `server.tool(...)` returns a
 * `RegisteredTool` with `.enable()`/`.disable()`, `tools/list` filters on
 * `.enabled`, and the server auto-advertises `tools: { listChanged: true }`
 * — a real, SDK-supported dynamic-registration mechanism. An earlier draft
 * of this module used exactly that: register tools disabled, `.enable()`
 * them from `tool_search`.
 *
 * It does not work here. `http-server.ts` documents (and a live daemon
 * run confirmed): "MCP transport: stateless mode for v1 — each request is
 * independent" — a FRESH `McpServer` is built via `mcpServerFactory()` for
 * EVERY request, including `tools/call`. An `.enable()` mutation made
 * during a `tool_search` call lives only on that call's own throwaway
 * server instance; the very next `tools/call` for the newly-"enabled"
 * tool gets a brand-new instance where it's disabled again, and fails
 * with `Tool X disabled`. Confirmed by running exactly that sequence
 * against a live gateway — the mutation never survives past the request
 * that made it, so a real orchestrator would search successfully, read
 * a schema, then have the follow-up call rejected. Worse than doing
 * nothing: it looks like it works, right up until the second call.
 *
 * ## What this does instead
 *
 * Every tool stays fully registered AND enabled (`tools/call` always
 * works for any tool name, deferred or not — the daemon is stateless
 * regardless, so there is no session-scoped "have they earned the right
 * to call this" state to enforce even if it were desirable). "Deferred"
 * only means: excluded from the `tools/list` response, so a session
 * doesn't pay the schema-loading token tax for tools it never asked
 * about. The `tools/list` handler is overridden directly on the
 * underlying low-level `Server` (`mcpServer.server.setRequestHandler` —
 * the SDK's own documented escape hatch: "For advanced usage ... use the
 * underlying Server instance") to return only the `alwaysOn` set plus
 * `tool_search` itself; this is a pure per-request read, so it's
 * naturally correct under statelessness — there's no history to lose.
 * `tool_search` matches a keyword (or `select:name1,name2` for exact
 * names) against a catalog of every OTHER registered tool and returns
 * full JSON Schema for the hits directly in its own result text — the
 * one channel that reliably survives the stateless boundary, since it's
 * read from the SAME call that produced it. `tool_call` (see
 * tool-call-by-name.ts) then serves clients that refuse to send a tool name
 * they were not listed.
 *
 * Opt-in and backward-compatible by construction: nothing calls this
 * unless a host explicitly wires `deferredTools` into `createGateway` —
 * see `index.ts`. Every existing daemon keeps registering (and exposing)
 * everything eagerly, exactly as before.
 *
 * Both SDK registration entry points are intercepted — `server.tool(...)`
 * AND `server.registerTool(...)` (the config-object overload; e.g.
 * mcp/apps-adapter.ts's `agentproto_sessions` panel tool uses the latter,
 * and would silently skip the catalog if only one were patched).
 *
 * Tools registered on the server BEFORE it's wrapped — e.g. `self_inspect`,
 * added inside `@agentproto/mcp-server`'s `createMcpServer()` — are
 * automatically excluded from `tools/list` too: the override only lists
 * names present in `registry` (built from tools that passed through the
 * proxy), so anything registered earlier is simply absent from that set,
 * with no extra bookkeeping needed. They stay fully callable, same as
 * every other tool here — the override only ever touches what `tools/list`
 * shows.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"

import { NO_TOOL, toolListsAdmit } from "./tool-subset.js"
import { TOOL_CALL_LISTING, TOOL_CALL_NAME, unwrapToolCall } from "./tool-call-by-name.js"

interface CatalogEntry {
  description?: string
  inputSchema?: unknown
}

export interface DeferredToolGatewayOptions {
  /** Tool names that stay in `tools/list` from the first connection — the
   *  always-on hot loop. Everything else registered through the wrapped
   *  server is fully callable (statelessness makes gating calls pointless
   *  — see module docs) but excluded from `tools/list` until
   *  `tool_search`ed. */
  alwaysOn: ReadonlySet<string>
  /** The request's allow and deny lists. The listing, `tool_search` and `tool_call` follow them: a tool they leave out is neither listed, found nor reachable by name, and `tool_search` / `tool_call` themselves are offered only when an allowed tool needs them (see {@link deferredAllow}). */
  allowTools?: ReadonlySet<string> | undefined
  denyTools?: ReadonlySet<string> | undefined
}

/** Whether a request's allowlist needs `tool_search` / `tool_call`: no allowlist, or an allowed name `tools/list` hides (a `*` entry may name one). An empty list (or the one that stands for it) needs neither. */
function metaOpen(allow: ReadonlySet<string> | undefined, alwaysOn: ReadonlySet<string>): boolean {
  return allow === undefined || [...allow].some(n => n !== NO_TOOL && n !== TOOL_SEARCH_NAME && n !== TOOL_CALL_NAME && (n.endsWith("*") || !alwaysOn.has(n)))
}

/** `allow` plus `tool_search` when the deferred gateway must keep it, so an allowlist's pruning leaves it registered. */
export function deferredAllow(allow: ReadonlySet<string>, alwaysOn: ReadonlySet<string>): ReadonlySet<string> {
  return allow.size > 0 && metaOpen(allow, alwaysOn) ? new Set([...allow, TOOL_SEARCH_NAME]) : allow
}

/**
 * `~/.agentproto/config.json`'s `defaults.mcp.deferredTools` shape —
 * `false`/absent (the default) keeps every daemon boot eager, byte-identical
 * to pre-existing behaviour. `true` turns deferred tools on gateway-wide
 * using the daemon's own default always-on set (see `DEFAULT_ALWAYS_ON_TOOLS`
 * in index.ts). `{ alwaysOn }` turns it on with a custom always-on set
 * instead of the default one.
 */
export type DeferredToolsConfig = boolean | { alwaysOn: string[] }

/**
 * Convert the config-file value (tri-state: off / on-with-default /
 * on-with-custom-set) into the shape `CreateGatewayOptions.deferredTools`
 * expects. Pure — no fs, easy to unit test independent of `loadConfig`.
 * `undefined`/`false` ⇒ `undefined` (omit the key entirely, so
 * `createGateway` never wraps `withDeferredTools` — today's eager
 * behaviour). `true` ⇒ `{}` (deferred, `alwaysOn` left for the gateway's
 * own `DEFAULT_ALWAYS_ON_TOOLS` fallback). `{ alwaysOn }` ⇒ passed through
 * verbatim.
 */
export function resolveDeferredToolsGatewayOption(
  config: DeferredToolsConfig | undefined,
): { alwaysOn?: readonly string[] } | undefined {
  if (config === undefined || config === false) return undefined
  if (config === true) return {}
  return { alwaysOn: config.alwaysOn }
}

/**
 * Resolve the `?deferred=` override the daemon stamps on a default-injected
 * self-mount, from everything the SPAWN knows. Precedence (first with an
 * opinion wins):
 *
 *  1. `agent_start.deferredTools` (`spawnOverride`)
 *  2. a caller-supplied mount's own `?deferred=` — never reaches this
 *     function: such a ref is used verbatim, and the gateway honours the
 *     query over its own default
 *  3. the harness defers MCP tools natively (manifest
 *     `capabilities.nativeToolSearch`) ⇒ `false` (eager): a second layer
 *     would hide tools from the harness's own search
 *  4. the harness cannot drive deferred discovery (manifest
 *     `capabilities.deferredToolDiscovery` absent/false) ⇒ `false` (eager):
 *     it validates tool calls against its last `tools/list`, so a tool the
 *     daemon hid is rejected client-side before the call reaches the
 *     gateway. `tool_search` returning the schema is not enough (opencode
 *     live: "Model tried to call unavailable tool 'branch_gc_verdict'").
 *  5. the resolved role's default (`RoleProfile.deferredTools`)
 *  6. `undefined` ⇒ no `?deferred=` on the ref, so the gateway's boot-time
 *     `defaults.mcp.deferredTools` applies
 *
 * Only the loading strategy changes — no tool is ever removed. Pure.
 */
export function resolveSpawnDeferredTools(input: {
  spawnOverride?: boolean
  nativeToolSearch?: boolean
  deferredToolDiscovery?: boolean
  roleDefault?: boolean
}): boolean | undefined {
  if (input.spawnOverride !== undefined) return input.spawnOverride
  if (input.nativeToolSearch === true) return false
  if (input.deferredToolDiscovery !== true) return false
  return input.roleDefault
}

/** Best-effort JSON Schema for a tool's Zod input object — `undefined`
 *  when the tool takes no arguments, or on any conversion failure (a
 *  malformed/incompatible schema shouldn't break the response, just omit
 *  that one tool's schema). */
function toJsonSchema(inputSchema: unknown): unknown {
  if (!inputSchema) return undefined
  try {
    return z.toJSONSchema(inputSchema as Parameters<typeof z.toJSONSchema>[0])
  } catch {
    return undefined
  }
}

const TOOL_SEARCH_NAME = "tool_search"

export function withDeferredTools(
  server: McpServer,
  opts: DeferredToolGatewayOptions,
): McpServer {
  const alwaysOn = new Set([...opts.alwaysOn, TOOL_SEARCH_NAME])
  const metaAllowed = metaOpen(opts.allowTools, alwaysOn)
  /** Whether the request's lists let this name through, by the rule the eager gateway applies (a deny wins, a `*` entry is a prefix). `tool_search` / `tool_call` are also offered when {@link metaOpen}. */
  const lists = { allowTools: opts.allowTools, denyTools: opts.denyTools }
  const admits = (name: string): boolean =>
    toolListsAdmit(name, lists) || ((name === TOOL_SEARCH_NAME || name === TOOL_CALL_NAME) && metaAllowed && !(opts.denyTools?.has(name) ?? false))
  // Every tool that passes through the proxy, always-on or not — the
  // `tools/list` override reads the always-on subset of this; `tool_search`
  // reads everything else.
  const registry = new Map<string, CatalogEntry>()

  type RawRegisteredTool = { description?: string; inputSchema?: unknown }

  /** Shared by both SDK registration entry points (`tool()` AND
   *  `registerTool()` — mcp/apps-adapter.ts uses the latter; missing
   *  either one would silently let those tools skip the catalog). */
  const intercept =
    (fn: (...a: unknown[]) => RawRegisteredTool) =>
    (name: string, ...rest: unknown[]): RawRegisteredTool => {
      const registered = fn(name, ...rest)
      registry.set(name, { description: registered.description, inputSchema: registered.inputSchema })
      return registered
    }

  const proxied = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool") {
        return intercept(target.tool.bind(target) as (...a: unknown[]) => RawRegisteredTool)
      }
      if (prop === "registerTool") {
        return intercept(target.registerTool.bind(target) as (...a: unknown[]) => RawRegisteredTool)
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  // Registered THROUGH the proxy (not directly on `server`) so it lands in
  // `registry` and is naturally part of the always-on set via the union
  // above. This call also triggers the SDK's one-time `tools/list`
  // handler setup (McpServer.setToolRequestHandlers, lazily run on the
  // first tool registration) — the override below must come AFTER this,
  // replacing that default handler rather than racing to set it first
  // (setting it first would make the SDK's own lazy init throw when the
  // very next real tool registers: "A request handler for tools/list
  // already exists").
  proxied.tool(
    TOOL_SEARCH_NAME,
    "Look up full schemas for tools hidden from `tools/list` (kept out to " +
      "save context — every tool is still fully callable once you know its " +
      "shape, this just saves you from loading all of them upfront). Match " +
      "by keyword (against tool name + description) or `select:name1,name2` " +
      "for exact names when you already know what you want. Schemas are " +
      "returned directly in this call's result — call the tool by name " +
      "right away, no need to re-fetch `tools/list` first. If your client " +
      "refuses a name that is not in your tool list, use `tool_call`.",
    {
      query: z
        .string()
        .min(1)
        .describe(
          "Space-separated keyword(s) to match, or `select:<name1>,<name2>` " +
            "for exact tool names when you already know what you want.",
        ),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Cap on matches returned. Default 5."),
    },
    async input => {
      const max = input.maxResults ?? 5
      const candidates = Array.from(registry.entries()).filter(([name]) => !alwaysOn.has(name) && admits(name))
      let hits: Array<[string, CatalogEntry]>

      if (input.query.startsWith("select:")) {
        const names = new Set(
          input.query
            .slice("select:".length)
            .split(",")
            .map(s => s.trim())
            .filter(Boolean),
        )
        hits = candidates.filter(([name]) => names.has(name))
      } else {
        const terms = input.query.toLowerCase().split(/\s+/).filter(Boolean)
        // A term matching the tool's own NAME is a much stronger relevance
        // signal than the same term merely appearing somewhere in another
        // tool's prose description — scoring them equally (as a flat
        // haystack match count once did) let an unrelated tool's incidental
        // description mention (e.g. "...the maintain workflow gives every
        // reviewer...") tie with, and via registration-order tie-breaking
        // sometimes outrank, the actually-named tool for a plain keyword
        // like "workflow" — silently crowding it out of the capped result
        // list. Confirmed live: `tool_search({query: "workflow"})` returned
        // `branch_gc_review_worktree` (description-only hit, registered
        // earlier) ahead of real `workflow_*` tools (AIP-58 dogfood F39).
        hits = candidates
          .map(([name, entry]): [string, CatalogEntry, number] => {
            const nameLc = name.toLowerCase()
            const descLc = (entry.description ?? "").toLowerCase()
            const score = terms.reduce(
              (acc, t) => acc + (nameLc.includes(t) ? 100 : descLc.includes(t) ? 1 : 0),
              0,
            )
            return [name, entry, score]
          })
          .filter(([, , score]) => score > 0)
          .sort((a, b) => b[2] - a[2])
          .slice(0, max)
          .map(([name, entry]) => [name, entry])
      }

      const tools = hits.map(([name, entry]) => ({
        name,
        description: entry.description,
        inputSchema: toJsonSchema(entry.inputSchema),
      }))
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                tools,
                ...(tools.length === 0
                  ? { note: "No matching deferred tool. Names are case-sensitive; try a broader keyword." }
                  : {}),
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  // Pure per-request read over `registry` — safe under statelessness since
  // there's no cross-request history to reflect, just "what's registered
  // right now, filtered to alwaysOn". Overrides the SDK's own default
  // tools/list handler (installed by the `proxied.tool()` call above);
  // `Server.setRequestHandler` documents itself as a replace, not an
  // add — see @modelcontextprotocol/sdk shared/protocol.js.
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...(admits(TOOL_CALL_NAME) ? [TOOL_CALL_LISTING] : []), ...Array.from(registry.entries())
      .filter(([name]) => alwaysOn.has(name) && admits(name))
      .map(([name, entry]) => ({
        name,
        description: entry.description,
        inputSchema: toJsonSchema(entry.inputSchema) ?? { type: "object" as const, properties: {} },
      }))],
  }))

  // `tool_call`: hand the SDK's own handler the call it stands for. The SDK
  // has no public getter for an installed handler, so check what is there.
  const handlers: unknown = Reflect.get(server.server, "_requestHandlers")
  const sdkCall: unknown = handlers instanceof Map ? handlers.get("tools/call") : undefined
  if (typeof sdkCall !== "function") throw new Error("withDeferredTools: the MCP SDK installed no tools/call handler")
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { params, error } = unwrapToolCall(request.params)
    if (error) return { isError: true, content: [{ type: "text", text: `tool_call: ${error}` }] }
    // Only a name the request's lists let through is reached by name; `tool_call` itself follows them too.
    if (request.params.name === TOOL_CALL_NAME && (!admits(TOOL_CALL_NAME) || !admits(String(params.name)))) {
      return { isError: true, content: [{ type: "text", text: `tool_call: tool "${String(params.name)}" is not available to this session.` }] }
    }
    return sdkCall({ ...request, params }, extra)
  })

  return proxied
}
