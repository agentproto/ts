/**
 * Where `page_render` joins the daemon's tool surface — one call from the
 * gateway's registration pass, which is what the runtime freeze allows
 * (`packages/runtime/src/index.ts` may not grow).
 *
 * The tool is on by default: it is the relay that lets a sandboxed agent take a
 * screenshot or a PDF without launching a browser its own sandbox would kill.
 * `defaults.render.disabled: true` leaves it out, and the surface is registered
 * per `/mcp` session, so a change applies on the next one.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { loadConfig } from "../config/config.js"
import { callerScopes, type CallerScope } from "../permissions/caller-scope.js"
import { registerPageRenderTools } from "./page-render.js"

export interface RegisterPageRenderFromConfigOptions {
  /** The daemon's workspace: where a call with no calling session writes. */
  workspace: string
  /** Session registry: the calling session's working directory and confinement. */
  sessions?: { get(id: string): { cwd?: string; commandSandbox?: "off" | "workspace" | "strict" } | undefined }
  /** Calling session id of this `/mcp` request, when there is one. */
  callerSessionId?: string
  /** The caller's resolved node scope (AIP-34), threaded to the page's read. */
  callerScope?: CallerScope
}

export async function registerPageRenderFromConfig(
  server: McpServer,
  opts: RegisterPageRenderFromConfigOptions,
): Promise<void> {
  const render = (await loadConfig()).defaults?.render
  if (render?.disabled === true) return
  registerPageRenderTools(server, {
    workspace: opts.workspace,
    ...(opts.sessions ? { sessions: opts.sessions } : {}),
    ...(opts.callerSessionId !== undefined ? { callerSessionId: opts.callerSessionId } : {}),
    // Same read guarantee as `file_read`: never a page the caller's node scope hides.
    visible: abs => callerScopes.pathVisible(opts.callerScope, abs),
    allowPrivateUrls: render?.allowPrivateUrls === true,
  })
}
