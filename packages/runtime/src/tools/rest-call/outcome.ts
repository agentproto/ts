/** An MCP tool result, read as a REST answer. */

export interface McpToolResult {
  isError?: boolean
  structuredContent?: unknown
  content?: Array<{ type: string; text?: string }>
}

/** The `error` codes a daemon tool answers a refusal with (deny grants, the call gate, an approval that was not given). */
const REFUSAL_CODES = new Set([
  "tool_denied",
  "rule_denied",
  "hook_denied",
  "explicit_denial",
  "unknown_space",
  "refused_content",
  "approval_required",
  "app_isolated",
])

/** A machine code (`tool_denied`, `not-declared`), as opposed to a prose message some tools put in `error`. */
const CODE_SHAPE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/
const codeOf = (v: unknown): string | undefined => (typeof v === "string" && CODE_SHAPE.test(v) ? v : undefined)

export interface ToolsAnswer {
  readonly status: number
  readonly body: Record<string, unknown>
}

/** The value of a successful result: the structured content, else the one text block (parsed when it is JSON), else the blocks. */
export function valueOf(result: McpToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent
  const blocks = result.content ?? []
  if (blocks.length === 1 && blocks[0]?.type === "text" && typeof blocks[0].text === "string") {
    try {
      return JSON.parse(blocks[0].text)
    } catch {
      return blocks[0].text
    }
  }
  return blocks
}

const INVALID_INPUT = /^(?:MCP error -32602|Input validation error|Invalid arguments)/

/** 200 with the value; 403 for a refusal; 400 for input the SDK rejected; else 500 with the code the tool gave (or `tool_failed`) and its message. A thrown error is handled by the caller. */
export function answerOf(result: McpToolResult): ToolsAnswer {
  if (result.isError !== true) return { status: 200, body: { result: valueOf(result) } }
  const text = (result.content ?? []).map(b => b.text ?? "").join("\n")
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const fields = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as { error?: unknown; errorCode?: unknown; message?: unknown }) : undefined
  // A tool answers either `{ error: <code> }` or `{ error: <prose>, errorCode?: <code> }`: the code is the structured one when there is one.
  const code = codeOf(fields?.errorCode) ?? codeOf(fields?.error)
  const prose = typeof fields?.message === "string" ? fields.message : typeof fields?.error === "string" && codeOf(fields.error) === undefined ? fields.error : undefined
  if (code !== undefined && REFUSAL_CODES.has(code)) return { status: 403, body: { ...fields, error: code, ...(prose !== undefined ? { message: prose } : {}) } }
  if (INVALID_INPUT.test(text)) return { status: 400, body: { error: "invalid_input", message: text } }
  return { status: 500, body: { error: code ?? "tool_failed", message: prose ?? text } }
}
