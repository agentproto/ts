import { decodeCursor, encodeCursor } from "@agentproto/tool"

/**
 * One page of a session list for `GET /sessions?limit=N[&cursor=T]`. The
 * token is the one `session_list` hands out (`@agentproto/tool` cursors), so
 * `pageAll` walks either. It pins the NEXT row's id, so a row inserted or
 * archived between two pages shifts the window instead of repeating or
 * skipping the boundary row; an unreadable token restarts at the first page.
 */
export function pageSessionRows<T extends { id: string }>(
  rows: readonly T[],
  limit: number,
  cursor: string | null,
): { rows: T[]; nextCursor?: string } {
  let start = 0
  const decoded = cursor ? decodeCursor(cursor) : null
  if (decoded) {
    const byId = typeof decoded.k === "string" ? rows.findIndex(s => s.id === decoded.k) : -1
    start = byId >= 0 ? byId : Math.min(decoded.i, rows.length)
  }
  const end = start + limit
  const after = rows[end]
  return {
    rows: rows.slice(start, end),
    ...(after ? { nextCursor: encodeCursor({ k: after.id, i: end }) } : {}),
  }
}
