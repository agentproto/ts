/**
 * Response headers of the files a session holds (attachments, artifacts): what an agent or a person put there is data, never a page of
 * the daemon. PDF is the exception to the sandbox: browsers do not run their PDF viewer in a sandboxed response.
 */

/** Only this exact value is a PDF: a declared type can be free text. */
const isPdf = (contentType: string): boolean => contentType === "application/pdf"

const MEDIA_TYPE_RE = /^\s*([\w.+-]+\/[\w.+-]+)\s*(?:;([^,]*))?$/
const CHARSET_RE = /(?:^|;)\s*charset\s*=\s*([\w.-]+)\s*(?:;|$)/i

/** The `content-type` to send for a declared one: rebuilt from its type and charset, never repeated as written. */
function servedContentType(declared: string): string {
  const match = MEDIA_TYPE_RE.exec(declared)
  if (!match) return "application/octet-stream"
  const charset = CHARSET_RE.exec(match[2] ?? "")?.[1]
  return `${match[1]!.toLowerCase()}${charset ? `; charset=${charset}` : ""}`
}

/** `GET /sessions/:id/attachments/:file`: shown in place, never sniffed, no script. */
export function attachmentHeaders(contentType: string): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    ...(isPdf(contentType)
      ? {}
      : { "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" }),
  }
}

/** What an HTML or site artifact may do: run its inline scripts on an opaque origin, never the daemon's (no `allow-same-origin`). */
export const ARTIFACT_FRAME_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads"
const ARTIFACT_SANDBOX = `sandbox ${ARTIFACT_FRAME_SANDBOX}`

/** `GET /sessions/:id/artifacts/:key/raw`: it renders, but reaches neither the daemon nor another site. */
export function artifactHeaders(contentType: string): Record<string, string> {
  const policy =
    "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; " +
    "style-src 'unsafe-inline'; img-src data: 'self'; font-src data: 'self'; " +
    "connect-src 'none'; form-action 'none'; frame-ancestors 'self'"
  return {
    "content-type": servedContentType(contentType),
    "content-security-policy": isPdf(contentType) ? policy : `${policy}; ${ARTIFACT_SANDBOX}`,
    "x-content-type-options": "nosniff",
  }
}
