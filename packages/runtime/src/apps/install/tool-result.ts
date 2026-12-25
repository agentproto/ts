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
