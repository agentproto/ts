/** Is the disk that came back older than what the box had written before it froze? */
export type Loss =
  | { kind: "none" }
  /** Both ends are known (stamp command): the writes between `from` and `to` are not on the disk that came back. */
  | { kind: "lost"; from: number; to: number }
  /** Not provable: the watchdog did not pause the box itself, so the restored disk may predate the freeze. */
  | { kind: "unsure"; since: number }

/** Writes within this window of the newest known one are not a loss (clock and flush skew). */
export const LOSS_TOLERANCE_MS = 60_000

export function assessLoss(input: {
  /** The watchdog paused the box itself in this recovery: the disk it resumed is the disk it froze. */
  pausedByUs: boolean
  /** Newest write on the resumed disk (stamp command), if known. */
  restoredWriteAt?: number
  /** Newest write seen by the last healthy measurement, if known. */
  knownWriteAt?: number
  /** Last healthy measurement, else the start of the outage. */
  since: number
  toleranceMs?: number
}): Loss {
  const tol = input.toleranceMs ?? LOSS_TOLERANCE_MS
  if (input.restoredWriteAt !== undefined && input.knownWriteAt !== undefined) {
    return input.restoredWriteAt + tol < input.knownWriteAt
      ? { kind: "lost", from: input.restoredWriteAt, to: input.knownWriteAt }
      : { kind: "none" }
  }
  return input.pausedByUs ? { kind: "none" } : { kind: "unsure", since: input.since }
}
