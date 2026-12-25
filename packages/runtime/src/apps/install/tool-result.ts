import type { StagedApp } from "../remote-install.js"

/** MCP tool results shared by the app tools. */

export function textResult(body: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(body) }] }
}

export function errorResult(text: string, errorCode?: string, details?: Readonly<Record<string, unknown>>): {
  content: { type: "text"; text: string }[]
  isError: true
} {
  return { content: [{ type: "text", text: JSON.stringify({ error: text, ...(errorCode !== undefined ? { errorCode } : {}), ...details }) }], isError: true }
}

/** What an install or an update says when the license does not cover the listed
 *  version and the latest one it covers was installed. */
export function insteadOfPayload({ insteadOf }: Pick<StagedApp, "insteadOf">): Record<string, unknown> {
  if (insteadOf === undefined) return {}
  const { version, renewal } = insteadOf
  return {
    insteadOf: { version, reason: "The license does not cover the listed version; the latest version it covers was installed." },
    ...(renewal !== undefined ? { renewal } : {}),
  }
}
