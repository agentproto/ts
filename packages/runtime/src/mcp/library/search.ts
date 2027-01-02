/** Searches the sources, ranks what they return, and keeps only what answers within the time given. */

import { probeMany, type ProbeOptions } from "./probe.js"
import { rankEntries } from "./rank.js"
import type { LibraryEntry, LibraryHit, LibrarySource } from "./types.js"

export const SEARCH_BUDGET_MS = 4_000
export const PROBED_RESULTS = 10

export interface SourceFailure { source: string; error: string }

export interface LibrarySearchResult {
  hits: LibraryHit[]
  /** A source that failed is said, never mistaken for "nothing found". */
  failures: SourceFailure[]
  /** Listed and ranked, but not answered within the budget or not reachable. */
  hidden: number
}

export interface LibrarySearchOptions extends ProbeOptions {
  limit?: number
  /** How long the whole probing may take. */
  budgetMs?: number
}

export async function searchLibrary(
  query: string,
  sources: readonly LibrarySource[],
  options: LibrarySearchOptions = {},
): Promise<LibrarySearchResult> {
  const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...(options.signal ? [options.signal] : [])])
  const failures: SourceFailure[] = []
  const entries: LibraryEntry[] = []
  await Promise.all(
    sources.map(async s => {
      try { entries.push(...(await s.search(query, signal))) } catch (err) { failures.push({ source: s.id, error: err instanceof Error ? err.message : String(err) }) }
    }),
  )
  const limit = options.limit ?? 5
  const top = rankEntries(entries, query).slice(0, PROBED_RESULTS)
  const budget = AbortSignal.any([AbortSignal.timeout(options.budgetMs ?? SEARCH_BUDGET_MS), ...(options.signal ? [options.signal] : [])])
  // Each probe is cut off when the budget is spent; what had answered by then is shown.
  const results = await probeMany(top.map(e => e.url), { ...options, signal: budget })
  const hits: LibraryHit[] = []
  top.forEach((entry, i) => {
    const probe = results[i]!
    if (probe.status !== "unreachable") hits.push({ entry, probe })
  })
  return { hits: hits.slice(0, limit), failures, hidden: top.length - hits.length }
}
