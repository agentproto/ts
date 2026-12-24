/**
 * The only door to the host. Every call goes through `app_tool_call`, which
 * the daemon checks against the `ui.tools` allowlist of APP.md.
 */

import { unwrapText } from "../../../src/unwrap-text.js"

export const APP_ID = "@agentproto/mail-triage"

interface HostBridge {
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>
  openLink?(url: string): Promise<unknown>
}

declare global {
  interface Window {
    McpApp?: { connect(opts?: unknown): Promise<HostBridge> }
  }
}

export class BridgeError extends Error {}

let host: HostBridge | undefined

export async function connect(): Promise<void> {
  if (!window.McpApp) throw new BridgeError("host bridge missing")
  host = await window.McpApp.connect()
}

/**
 * Reads a tool result with the shared `unwrapText` (which throws on the
 * daemon's result-cap marker), after turning an error result into an error.
 */
export function unwrap(raw: unknown): unknown {
  let value = raw
  for (let depth = 0; depth < 4; depth++) {
    const env = value as { isError?: boolean; content?: Array<{ text?: unknown }> } | null
    const text = env && Array.isArray(env.content) ? env.content[0]?.text : undefined
    if (typeof text !== "string") break
    if (env!.isError) {
      unwrapText(value)
      throw new BridgeError(text || "tool call failed")
    }
    try {
      value = JSON.parse(text)
    } catch {
      break
    }
  }
  return unwrapText(raw)
}

export async function callApp(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (!host) throw new BridgeError("not connected to the host")
  return unwrap(await host.callTool("app_tool_call", { appId: APP_ID, tool, args }))
}

export function openLink(url: string): void {
  if (host?.openLink) void host.openLink(url).catch(() => undefined)
  else window.open(url, "_blank", "noopener")
}
