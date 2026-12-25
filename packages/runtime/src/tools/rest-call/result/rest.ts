/**
 * The REST form of a neutral tool result (`POST /tools/<name>`, `GET /tools/jobs/<id>`):
 *
 * | Result        | Status | Body                                      |
 * |---------------|--------|-------------------------------------------|
 * | value         | 200    | `{ result }`                              |
 * | page          | 200    | `{ items, nextCursor? }` + the tool's other fields |
 * | job           | 202    | `{ jobId, tool, status: "running", location }`, `Location: /tools/jobs/<id>[?callerSessionId=]` |
 * | invalid input | 400    | `{ error: <code>, message }`              |
 * | refused       | 403    | idem                                      |
 * | not found     | 404    | idem                                      |
 * | conflict      | 409    | idem                                      |
 * | failure       | 500    | idem                                      |
 */

import type { ToolErrorKind, ToolResult } from "./result.js"

/** Where a tool job is read over REST. */
export const TOOL_JOBS_PATH = "/tools/jobs"

export interface RestAnswer {
  readonly status: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body: Record<string, unknown>
}

export const REST_STATUS: Readonly<Record<ToolErrorKind, number>> = {
  invalid_input: 400,
  refused: 403,
  not_found: 404,
  conflict: 409,
  failed: 500,
}

export interface RestAnswerOptions {
  /**
   * The caller claim the request carried in its query (`?callerSessionId=`). A job's `Location` repeats it, so following it
   * reads the job as the same caller; a claim sent as a header has to be sent again, as the token does.
   */
  readonly callerSessionId?: string | undefined
}

export function restAnswerOf(result: ToolResult, opts: RestAnswerOptions = {}): RestAnswer {
  switch (result.kind) {
    case "value":
      return { status: 200, body: { result: result.value } }
    case "page":
      return { status: 200, body: { ...result.extra, items: result.items, ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}) } }
    case "job": {
      const claim = opts.callerSessionId ? `?callerSessionId=${encodeURIComponent(opts.callerSessionId)}` : ""
      const location = `${TOOL_JOBS_PATH}/${encodeURIComponent(result.jobId)}${claim}`
      return {
        status: 202,
        headers: { location },
        body: { jobId: result.jobId, tool: result.tool, status: "running", ...(result.startedAt !== undefined ? { startedAt: result.startedAt } : {}), location },
      }
    }
    case "error":
      return { status: REST_STATUS[result.error], body: { ...result.details, error: result.code, message: result.message } }
  }
}
