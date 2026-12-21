/**
 * The latest run of each check on a head commit.
 *
 * A head commit can carry several runs of the same check: a workflow whose
 * `concurrency` block cancels the previous run (`cancel-in-progress`) when a
 * second event fires on the same head, e.g. a `pull_request` workflow that
 * runs on `opened` and again on `edited` when a bot edits the PR body. Both
 * GitHub's check-runs REST endpoint and the GraphQL `statusCheckRollup` list
 * every run, the cancelled one included. Read naively, the older cancelled
 * (or failed) run makes the head look red even after the newer run passed:
 * a false "CI failure" that wakes a session for nothing, and a success that
 * is never announced because the stale failure stays in the set.
 *
 * GitHub itself (merge box, required checks) judges a check by its most
 * recent run. This does the same: per check (workflow name + check name when
 * the workflow is known, the check name alone otherwise), only the run with
 * the highest id survives. A group where some run carries no id is kept whole,
 * as before: without an id there is no telling which run is newer.
 */

export interface CheckRunLike {
  name: string
  conclusion: string | null
  /** GitHub check run database id: increases with every new run. */
  id?: number
  /** Name of the workflow that produced the run, when known. */
  workflow?: string
}

/** Keeps the newest run of each check, in the input order. */
export function latestCheckRuns<T extends CheckRunLike>(checks: readonly T[]): T[] {
  const groups = new Map<string, T[]>()
  for (const check of checks) {
    const key = `${check.workflow ?? ""}\u0000${check.name}`
    const group = groups.get(key)
    if (group) group.push(check)
    else groups.set(key, [check])
  }
  const keep = new Set<T>()
  for (const group of groups.values()) {
    if (group.length === 1 || group.some(c => typeof c.id !== "number")) {
      for (const c of group) keep.add(c)
      continue
    }
    let newest = group[0]!
    for (const c of group) if (c.id! > newest.id!) newest = c
    keep.add(newest)
  }
  return checks.filter(c => keep.has(c))
}

/** {@link latestCheckRuns}, then back to the `{ name, conclusion }` shape the
 *  snapshots store (ids and workflow names would only grow the cursor). */
export function latestChecks(checks: readonly CheckRunLike[]): Array<{ name: string; conclusion: string | null }> {
  return latestCheckRuns(checks).map(c => ({ name: c.name, conclusion: c.conclusion }))
}
