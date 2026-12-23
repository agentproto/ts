/**
 * Counts of refused `approval_decide_delegated` calls, per process, by stable
 * refusal code. Served on `GET /identity` so a decision attempt that carried
 * no proof, or came from the requester itself, is visible.
 */

const counts: Record<string, number> = {}

export function countDelegateRefusal(code: string): void {
  counts[code] = (counts[code] ?? 0) + 1
}

export function delegateRefusalCounts(): Record<string, number> {
  return { ...counts }
}

export function resetDelegateRefusalsForTests(): void {
  for (const key of Object.keys(counts)) delete counts[key]
}
