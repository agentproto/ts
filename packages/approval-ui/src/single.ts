/**
 * The request a link names: what a page opened with `?approval=<id>` reads and shows.
 *
 * `GET /approvals/:id` serves the STORED record (no derived `view`), so the state read here is the engine's own `status`;
 * nothing is deduced from it and a value this package has not seen is carried as it is. Only the four refusals are named,
 * so a page never shows an empty list where a person expected one request.
 */

import { readApproval } from "./read.js"
import type { InboxEntry } from "./inbox.js"

/**
 * What one page shows for the request it was opened for. `shown` always carries the request itself: a request that is
 * over (expired, approved, denied, cancelled) is shown WITH its state, never as a missing page.
 */
export type SingleRequestView =
  | { kind: "shown"; entry: InboxEntry }
  /** The daemon answered `approval_not_found`: it does not hold this request (anymore, or not at all). */
  | { kind: "unknown" }
  /** The daemon refused this reader (401/403): it may not read this request. */
  | { kind: "forbidden" }
  /** A 200 this package cannot read as a request. Never read as an empty one. */
  | { kind: "unreadable" }
  | { kind: "error"; status?: number }

/** An id a link may carry: one path segment's worth of plain characters, short enough to be one. */
const ID_SHAPE = /^[A-Za-z0-9._-]{1,80}$/

/**
 * The approval id in a page's query string (`?approval=<id>`), or `undefined`: an absent, empty, oversized or
 * not-id-shaped value is never guessed at, and a value that looks like a path is refused rather than sent.
 */
export function approvalIdFromSearch(search: string): string | undefined {
  const raw = search.startsWith("?") ? search.slice(1) : search
  for (const pair of raw.split("&")) {
    const eq = pair.indexOf("=")
    if (eq < 0) continue
    if (pair.slice(0, eq) !== "approval") continue
    let value: string
    try {
      value = decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, " ")).trim()
    } catch {
      return undefined
    }
    return ID_SHAPE.test(value) ? value : undefined
  }
  return undefined
}

/**
 * What one request reads as, from the status and the body of `GET /approvals/:id`. A record that is over keeps its own
 * state: the page can then say what became of it instead of showing nothing.
 */
export function singleRequestView(status: number, body: unknown): SingleRequestView {
  if (status === 401 || status === 403) return { kind: "forbidden" }
  if (status === 404) return { kind: "unknown" }
  if (status !== 200) return { kind: "error", status }
  const approval = readApproval(body)
  if (approval === undefined) return { kind: "unreadable" }
  const state = approval.state ?? storedStatus(body)
  return {
    kind: "shown",
    entry: {
      source: "approval",
      id: approval.id,
      ...(state !== undefined ? { state } : {}),
      ...(approval.requestedAt !== undefined ? { openedAt: approval.requestedAt } : {}),
      approval,
    },
  }
}

/** The engine's own `status` on the stored record, which the single route serves without a derived view. */
function storedStatus(body: unknown): string | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
  const status = (body as Record<string, unknown>).status
  return typeof status === "string" && status !== "" ? status : undefined
}
