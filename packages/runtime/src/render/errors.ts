/**
 * The refusals of `page_render`, one named code each. A code is stable: a
 * harness reads it to tell "the page is not mine to read" (`path_*`,
 * `url_denied`) from "ask again" (`busy`, `rate_limited`) and from "the daemon
 * cannot render here" (`unavailable`).
 */
export type RenderErrorCode =
  | "render:path_outside_workspace"
  | "render:path_denied"
  | "render:url_denied"
  | "render:not_a_file"
  | "render:not_html"
  | "render:too_large"
  | "render:timeout"
  | "render:unavailable"
  | "render:exists"
  | "render:busy"
  | "render:rate_limited"
  | "render:failed"

/** A refusal or a failure of `page_render`, carrying the code a caller branches on. */
export class RenderError extends Error {
  readonly code: RenderErrorCode

  constructor(code: RenderErrorCode, message: string) {
    super(message)
    this.name = "RenderError"
    this.code = code
  }
}

/** `code: message`, the text every `page_render` error result carries. */
export function renderErrorText(err: RenderError): string {
  return `page_render: ${err.code}: ${err.message}`
}
