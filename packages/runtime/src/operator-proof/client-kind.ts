/**
 * What kind of client a request says it comes from: a count label, never a proof
 * and never an input to a decision. Fixed categories only; no header value,
 * address or identifier is kept.
 */

import type { IncomingMessage } from "node:http"

export type ClientKind =
  | "widget" // carries an embed token in the URL (a panel mounted by an MCP host)
  | "daemon_page" // a browser page the daemon itself serves (same origin, under /apps/)
  | "local_page" // a browser page from another origin (it sends an Origin)
  | "program" // no browser header at all: CLI, bridge, script

export const CLIENT_KINDS: readonly ClientKind[] = ["widget", "daemon_page", "local_page", "program"]

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

export function clientKindOf(req: IncomingMessage): ClientKind {
  const url = req.url ?? ""
  if (/[?&]et=/.test(url)) return "widget"
  const site = one(req.headers["sec-fetch-site"])
  if (site === "same-origin") return /^https?:\/\/[^/]+\/apps\//.test(one(req.headers.referer) ?? "") ? "daemon_page" : "local_page"
  if (one(req.headers.origin) !== undefined || site !== undefined) return "local_page"
  return "program"
}
