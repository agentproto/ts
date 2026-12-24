/**
 * Tool-subset guard — the single mechanism that scopes which MCP tools
 * a `register*` pass actually exposes on a server.
 *
 * `withToolSubset(server, subset)` returns a Proxy where
 * `server.tool(name, …)` is a no-op when `name ∉ subset`; every other
 * call delegates to the underlying server unchanged. The orchestrator
 * sub-gateway (ADR §4.2 / WP2) wraps its per-request server with this
 * before running the normal `registerSessionTools` /
 * `registerOrchestrationTools` passes, so a scoped child orchestrator
 * only ever sees the curated allowlist (spawn / prompt / wait / poll /
 * output / list / kill) — never `command_execute`, fs, remote, import,
 * or terminal tools.
 *
 * Backward-compatible by construction: callers that don't pass a subset
 * use the raw server and register everything, exactly as before.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

/** A set entry ending in `*` is a prefix match (`app_ui_*` covers every
 *  installed app's dynamic MCP Apps panel). Exact names still match exactly. */
function isAllowedBySubset(subset: ReadonlySet<string>, name: string): boolean {
  if (subset.has(name)) return true
  for (const entry of subset) {
    if (entry.endsWith("*") && name.startsWith(entry.slice(0, -1))) return true
  }
  return false
}

/** Matches no tool name: an allowlist nothing survives must not read as "no allowlist". */
export const NO_TOOL = "\u0000no-tool-admitted"

/** The per-request `?denyTools=` / `?allowTools=` lists of a `/mcp` mount. */
export interface ToolLists {
  readonly denyTools?: ReadonlySet<string> | undefined
  readonly allowTools?: ReadonlySet<string> | undefined
}

/**
 * Whether `name` survives the deny and allow lists: never when denied (deny
 * wins), otherwise when no allowlist is set or the allowlist names it (a `*`
 * entry is a prefix). The one rule behind `withToolExclusion` and
 * `withToolSubset`, also applied by surfaces that dispatch a tool without
 * registering it (the REST `app_tool_call` twin).
 */
export function toolListsAdmit(name: string, lists: ToolLists): boolean {
  if (lists.denyTools?.has(name)) return false
  return !lists.allowTools || isAllowedBySubset(lists.allowTools, name)
}

/**
 * Remove the tools ALREADY registered on `server` that `lists` does not admit. A wrapper below only guards what is
 * registered after it, so a tool registered earlier (the authoring and doctype tools, `self_inspect`) is dropped here.
 */
function pruneRegistered(server: McpServer, lists: ToolLists): void {
  // `_registeredTools` is undeclared on the SDK's public type (tool-surface.ts reads it the same way): say so loudly if it moves.
  const registered: Record<string, { remove?: () => void }> | undefined = Reflect.get(server, "_registeredTools")
  if (typeof registered !== "object" || registered === null) throw new Error("MCP SDK internals changed: no _registeredTools map")
  for (const [name, tool] of Object.entries(registered)) {
    if (toolListsAdmit(name, lists)) continue
    if (typeof tool.remove !== "function") throw new Error(`MCP SDK internals changed: registered tool "${name}" has no remove()`)
    tool.remove()
  }
}

export function withToolSubset(
  server: McpServer,
  subset: ReadonlySet<string>,
  /** `prune`: also remove what is already registered and not admitted. */
  opts?: { prune?: boolean },
): McpServer {
  if (opts?.prune) pruneRegistered(server, { allowTools: subset })
  return new Proxy(server, {
    get(target, prop, receiver) {
      // Both SDK registration entry points must be guarded: `tool()` AND
      // `registerTool()` (the config-object overload MCP-App tools use for
      // `_meta.ui.resourceUri` — e.g. `agent_start` now carries the live
      // widget resource). Guarding only `tool()` would let a `registerTool`
      // registration slip the allowlist entirely. Mirrors deferred-tools.ts.
      if (prop === "tool" || prop === "registerTool") {
        return (name: string, ...rest: unknown[]): unknown => {
          if (!toolListsAdmit(name, { allowTools: subset })) return undefined
          return (
            target[prop] as unknown as (n: string, ...r: unknown[]) => unknown
          )(name, ...rest)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      // Bind methods to the real server so SDK internals that touch
      // private fields keep working through the proxy.
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/**
 * The denylist complement of `withToolSubset` — blocks registration of
 * specific tool NAMES while letting everything else through unchanged.
 *
 * Used on the plain, full `/mcp` gateway (unlike the orchestrator's
 * curated allowlist, this surface registers fs/command/remote/etc. and
 * must keep doing so) to enforce the spawn-role-profiles tool gate: an
 * executor-role child still needs `command_execute`/fs tools to do real
 * work, it just must never see `agent_start`/`agent_prompt`. See
 * `DELEGATION_TOOL_NAMES` in `role.ts` and the `denyTools` query param
 * on `/mcp` in `http-server.ts`.
 */
export function withToolExclusion(
  server: McpServer,
  excluded: ReadonlySet<string>,
  /** `prune`: also remove what is already registered and excluded. */
  opts?: { prune?: boolean },
): McpServer {
  if (opts?.prune) pruneRegistered(server, { denyTools: excluded })
  return new Proxy(server, {
    get(target, prop, receiver) {
      // Guard BOTH `tool()` and `registerTool()` — see withToolSubset. The
      // executor-role gate denies `agent_start`, which is now registered via
      // `registerTool` (it carries `_meta.ui.resourceUri` for the live
      // widget), so a `tool`-only intercept would leak delegation tools to
      // an executor child.
      if (prop === "tool" || prop === "registerTool") {
        return (name: string, ...rest: unknown[]): unknown => {
          if (!toolListsAdmit(name, { denyTools: excluded })) return undefined
          return (
            target[prop] as unknown as (n: string, ...r: unknown[]) => unknown
          )(name, ...rest)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
