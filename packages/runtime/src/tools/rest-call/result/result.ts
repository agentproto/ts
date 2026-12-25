/**
 * The neutral result of one tool call. The common call (`POST /tools/<name>`,
 * `GET /tools/jobs/<id>`) reads it once from the MCP result the `/mcp` tool
 * factory returns; each surface then formats it (`rest.ts` here, the CLI
 * reads the REST answer back in `@agentproto/cli`). MCP is the source and is
 * not remapped: an MCP client gets exactly what it got before.
 */

/** An MCP tool result, as `callTool` returns it. */
export interface McpToolResult {
  isError?: boolean
  structuredContent?: unknown
  content?: Array<{ type: string; text?: string }>
}

/** The tool a result came from: its MCP name and published input schema. */
export interface ToolRef {
  readonly name: string
  readonly inputSchema?: unknown
}

/** How a surface reports an error: REST status, CLI exit code. */
export type ToolErrorKind = "invalid_input" | "refused" | "not_found" | "conflict" | "failed"

export type ToolResult =
  | { readonly kind: "value"; readonly value: unknown }
  /** A page of a paged tool. `extra` holds the other fields the tool answered (`total`, ...), so nothing is lost. */
  | { readonly kind: "page"; readonly items: unknown[]; readonly nextCursor?: string; readonly extra: Record<string, unknown> }
  /** A detached call (tool-call detach wrapper): the work goes on as a tool job. */
  | { readonly kind: "job"; readonly jobId: string; readonly tool: string; readonly startedAt?: string }
  /** `code` is a stable string (`tool_denied`, `not_found`, ...); `details` are the other fields the tool sent. */
  | { readonly kind: "error"; readonly error: ToolErrorKind; readonly code: string; readonly message: string; readonly details: Record<string, unknown> }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The `error` codes a daemon tool or the `/tools` gate answers a refusal with. */
const REFUSAL_CODES = new Set([
  "tool_denied",
  "rule_denied",
  "hook_denied",
  "explicit_denial",
  "unknown_space",
  "refused_content",
  // An approval not yet given: refused for now, a later lot answers it as an approval to wait for.
  "approval_required",
  "app_isolated",
  "identity_unverified",
  "identity_mismatch",
  "tools_forbidden_credential",
  "caller_required",
  "caller_missing",
  "caller_mismatch",
  "token_invalid",
  "operator_only",
  "operator_proof_required",
  // app_call: the caller is not an installed app, so nothing proves who calls.
  "caller_not_installed",
  // app_call: the caller never declared the provider (requires.apps), as `workflow-not-allowed` for an undeclared workflow.
  "not_declared",
  // app_call: the provider does not expose the workflow to other apps (exposes.workflows).
  "workflow_not_exposed",
])

/** Codes whose kind no pattern gives: `app_call`'s missing provider is not found, an installed version outside the declared range a conflict. */
const KIND_OF_CODE: ReadonlyMap<string, ToolErrorKind> = new Map([
  ["provider_not_installed", "not_found"],
  ["version_mismatch", "conflict"],
  ["host_too_old", "conflict"],
])

/**
 * The kind of an error code. A code no rule knows is a failure. Tools spell their codes with `_` or `-`
 * (`app_call` answers `session-refused`, `caller-mismatch`): both read the same.
 */
export function errorKindOf(given: string): ToolErrorKind {
  const code = given.replace(/-/g, "_")
  const known = KIND_OF_CODE.get(code)
  if (known !== undefined) return known
  if (REFUSAL_CODES.has(code) || /^identity_|_denied$|_refused$|(?:^|_)not_allowed$|(?:^|_)forbidden(?:_|$)/.test(code)) return "refused"
  if (code === "invalid_input" || code === "bad_request" || code.startsWith("invalid_")) return "invalid_input"
  if (code === "not_found" || code.endsWith("_not_found") || code.startsWith("no_such_")) return "not_found"
  if (code === "conflict" || code.endsWith("_conflict") || code.endsWith("_in_use") || code === "stale_revision" || /(?:^|_)already_/.test(code)) return "conflict"
  return "failed"
}

/** An error result; its kind follows the code unless given. */
export function errorResult(code: string, message: string, details: Record<string, unknown> = {}, kind: ToolErrorKind = errorKindOf(code)): ToolResult {
  return { kind: "error", error: kind, code, message, details }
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

const CODE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*(?::[a-z0-9_]+)?$/
/** The MCP SDK's answer to arguments its schema rejected. */
const INVALID_INPUT = /^(?:MCP error -32602|Input validation error|Invalid arguments)/
/** `config_set failed [stale_revision]: ...`: the text form some tools give their code in. */
const BRACKET_CODE = /^\S+ failed \[([a-z][a-z0-9_-]*)\]: ([\s\S]*)$/

function errorOfMcp(result: McpToolResult): ToolResult {
  const text = (result.content ?? []).map(b => b.text ?? "").join("\n")
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (isObject(parsed)) {
    const { error, message, ...details } = parsed
    // `{ error: "<code>", message }`, or `{ error: "<sentence>", errorCode | code: "<code>" }`: the structured code wins when there is one.
    const structured = [details.errorCode, details.code].find((c): c is string => typeof c === "string" && CODE.test(c))
    const code = structured ?? (typeof error === "string" && CODE.test(error) ? error : undefined)
    const said = typeof message === "string" ? message : typeof error === "string" && error !== code ? error : undefined
    if (code !== undefined) {
      delete details.errorCode
      delete details.code
      return errorResult(code, said ?? text, details)
    }
    // No code: a prose `error` is the message, not a code.
    if (said !== undefined && !INVALID_INPUT.test(said)) return errorResult("tool_failed", said, details, "failed")
  }
  const bracket = BRACKET_CODE.exec(text)
  if (bracket) return errorResult(bracket[1]!, bracket[2]!)
  if (INVALID_INPUT.test(text)) return errorResult("invalid_input", text)
  return errorResult("tool_failed", text, {}, "failed")
}

/** True when the tool takes a string `cursor`: the page parameters of the shared `paginated()` transformer. */
function takesCursor(inputSchema: unknown): boolean {
  if (!isObject(inputSchema) || !isObject(inputSchema.properties)) return false
  const cursor = inputSchema.properties.cursor
  if (!isObject(cursor)) return false
  const type = cursor.type
  return type === undefined || type === "string" || (Array.isArray(type) && type.includes("string"))
}

/**
 * A page: the tool takes a `cursor`, and its value is a list, or an object with `items` (the page envelope) or exactly one list
 * (the legacy unpaged wrapper, `{ jobs: [...] }`), with a string `nextCursor` or none. Anything else is a value.
 */
function pageOf(value: unknown, tool: ToolRef): ToolResult | undefined {
  if (!takesCursor(tool.inputSchema)) return undefined
  if (Array.isArray(value)) return { kind: "page", items: value, extra: {} }
  if (!isObject(value)) return undefined
  const { nextCursor, ...rest } = value
  if (nextCursor !== undefined && nextCursor !== null && typeof nextCursor !== "string") return undefined
  const lists = Object.keys(rest).filter(k => Array.isArray(rest[k]))
  const key = lists.includes("items") ? "items" : lists.length === 1 ? lists[0]! : undefined
  if (key === undefined) return undefined
  const { [key]: items, ...extra } = rest
  return { kind: "page", items: items as unknown[], ...(typeof nextCursor === "string" ? { nextCursor } : {}), extra }
}

const JOB_ID = /^tj_[0-9a-f]{8}$/
const DETACHED_KEYS = new Set(["detached", "jobId", "tool", "startedAt", "hint"])

/** The detached result of the tool-call detach wrapper (`DetachedResult`, tool-jobs/types.ts), and nothing else. */
function jobOf(value: unknown, tool: ToolRef): ToolResult | undefined {
  if (!isObject(value) || value.detached !== true || typeof value.jobId !== "string" || !JOB_ID.test(value.jobId)) return undefined
  if (value.tool !== tool.name || !Object.keys(value).every(k => DETACHED_KEYS.has(k))) return undefined
  return { kind: "job", jobId: value.jobId, tool: tool.name, ...(typeof value.startedAt === "string" ? { startedAt: value.startedAt } : {}) }
}

/** The neutral result of an MCP tool result. */
export function resultOfMcp(result: McpToolResult, tool: ToolRef): ToolResult {
  if (result.isError === true) return errorOfMcp(result)
  const value = valueOf(result)
  return jobOf(value, tool) ?? pageOf(value, tool) ?? { kind: "value", value }
}

/**
 * The neutral result of a tool job as `tool_job_get` returns it: still a job while it runs; once done, the
 * result of the tool it ran (read like any call of that tool); else a failure (`tool_failed`, `job_cancelled`,
 * `job_timed_out`) with the job's fields.
 */
export function resultOfJob(job: Record<string, unknown>, schemaOf: (tool: string) => unknown): ToolResult {
  const tool = typeof job.tool === "string" ? job.tool : ""
  const jobId = typeof job.id === "string" ? job.id : ""
  if (job.status === "running") return { kind: "job", jobId, tool, ...(typeof job.startedAt === "string" ? { startedAt: job.startedAt } : {}) }
  const { result, ...record } = job
  if (job.status === "done" && isObject(result)) return resultOfMcp(result as McpToolResult, { name: tool, inputSchema: schemaOf(tool) })
  const code = job.status === "cancelled" ? "job_cancelled" : job.status === "timed-out" ? "job_timed_out" : "tool_failed"
  return errorResult(code, typeof job.error === "string" ? job.error : `the tool job ended ${String(job.status)}`, { job: record }, "failed")
}
