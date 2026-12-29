/**
 * The page a browser lands on after an OAuth redirect to a local listener.
 *
 * Pure: it returns a status, headers and a body, and never touches a socket.
 * Every string that came from a provider (error codes, descriptions) or from
 * a thrown error is HTML-escaped; the page carries no script, no style
 * attribute and no external resource, and its headers forbid caching,
 * referrer leaks, framing and any subresource load.
 */

export type AuthReturnOutcome =
  | { ok: true; /** Product or service name shown in the title line. */ subject?: string }
  | { ok: false; message: string; subject?: string }

export interface AuthReturnPage {
  status: number
  headers: Record<string, string>
  body: string
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ESCAPES[ch]!)
}

/** Longest provider text we echo; the rest is cut so a hostile description
 *  cannot flood the page. */
const MAX_MESSAGE_LENGTH = 500

/** Strip control characters and bound the length. */
function cleanText(value: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  return flat.length > MAX_MESSAGE_LENGTH ? `${flat.slice(0, MAX_MESSAGE_LENGTH)}…` : flat
}

export const AUTH_RETURN_PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
})

export function renderAuthReturnPage(outcome: AuthReturnOutcome): AuthReturnPage {
  const subject = escapeHtml(cleanText(outcome.subject ?? "agentproto") || "agentproto")
  const heading = outcome.ok ? "Authorization complete" : "Authorization failed"
  const detail = outcome.ok
    ? "You can close this tab."
    : escapeHtml(cleanText(outcome.message) || "unknown error")
  const body =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><title>${subject}: ${heading}</title></head>` +
    `<body><h1>${subject}: ${heading}</h1><p>${detail}</p></body></html>`
  return { status: outcome.ok ? 200 : 400, headers: { ...AUTH_RETURN_PAGE_HEADERS }, body }
}
