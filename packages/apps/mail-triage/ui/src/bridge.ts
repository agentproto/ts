/**
 * The only door to the host. Every call goes through `app_tool_call`, which
 * the daemon checks against the `ui.tools` allowlist of APP.md.
 */

export const APP_ID = "@agentproto/mail-triage"

/** Path of the host page where connections and their rights are managed. */
export const CONNECTIONS_URL = "/connections"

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

/** Reads the JSON text of a tool result, however many envelopes wrap it. */
export function unwrap(raw: unknown): unknown {
  let value = raw
  for (let depth = 0; depth < 4; depth++) {
    if (typeof value === "string") {
      try {
        value = JSON.parse(value)
        continue
      } catch {
        return value
      }
    }
    if (value && typeof value === "object" && Array.isArray((value as { content?: unknown }).content)) {
      const env = value as { isError?: boolean; content: Array<{ type?: string; text?: string }> }
      const text = env.content.find(c => c.type === "text")?.text ?? ""
      if (env.isError) throw new BridgeError(text || "tool call failed")
      value = text
      continue
    }
    return value
  }
  return value
}

export async function callApp(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (!host) throw new BridgeError("not connected to the host")
  return unwrap(await host.callTool("app_tool_call", { appId: APP_ID, tool, args }))
}

export function openLink(url: string): void {
  if (host?.openLink) void host.openLink(url).catch(() => undefined)
  else window.open(url, "_blank", "noopener")
}
