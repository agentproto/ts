import type { IncomingMessage, ServerResponse } from "node:http"

import { readBoundedJson } from "../http/http-request-body.js"

/** The most an approval route reads of a request body: approval routes read a bounded body. */
export const APPROVAL_BODY_MAX_BYTES = 1_048_576

/**
 * The JSON body of an approval route, or `undefined` when it is empty or unreadable. Reading stops at the limit and throws
 * `body_too_large`; {@link answerBodyTooLarge} turns that into the reply every other route gives.
 */
export async function readApprovalBody(req: IncomingMessage): Promise<unknown> {
  return (await readBoundedJson(req, APPROVAL_BODY_MAX_BYTES)) ?? undefined
}

/** Replies 413 when `error` is the limit being passed (nothing was decided: the request stays as it was); false for any other error. */
export function answerBodyTooLarge(res: ServerResponse, error: unknown): boolean {
  if (!(error instanceof Error) || error.message !== "body_too_large") return false
  if (!res.headersSent) {
    res.writeHead(413, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "body_too_large" }))
  }
  return true
}
