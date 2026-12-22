/**
 * Delta-view membership for `GET /sessions?since=`: whether a row changed
 * at/after `sinceMs`. Pure, so the route stays thin.
 */
export interface DeltaRow {
  startedAt: string
  lastActivityAt?: string
  endedAt?: string
  waitStateChangedAt?: string
}

const atOrAfter = (iso: string | undefined, sinceMs: number): boolean => {
  const ts = iso ? Date.parse(iso) : Number.NaN
  return !Number.isNaN(ts) && ts >= sinceMs
}

export function rowChangedSince(s: DeltaRow, sinceMs: number): boolean {
  const ts = Date.parse(s.lastActivityAt ?? s.startedAt)
  if (Number.isNaN(ts) || ts >= sinceMs) return true
  // A terminal transition (error, killed, reaped, boot failure) stamps
  // `endedAt` without necessarily bumping `lastActivityAt`; the row must
  // still reach a client holding it as non-terminal.
  return atOrAfter(s.endedAt, sinceMs) || atOrAfter(s.waitStateChangedAt, sinceMs)
}
