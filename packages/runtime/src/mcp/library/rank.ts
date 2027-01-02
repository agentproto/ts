/** Orders library entries: exact name, confirmed publisher, title, description; two per publisher, one per address. */

import type { LibraryEntry } from "./types.js"

export const MAX_PER_PUBLISHER = 2

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

/** The words an entry is known by: its title, the last part of its name and the main word of its publisher. */
function names(e: LibraryEntry): string[] {
  const tail = e.name.includes("/") ? e.name.slice(e.name.indexOf("/") + 1) : e.name
  const brand = e.publisher.split("/")[0]!.split(".").slice(-2)[0] ?? ""
  return [e.title ?? "", tail, brand].map(norm).filter(Boolean)
}

export function scoreEntry(e: LibraryEntry, query: string): number {
  const q = norm(query)
  if (!q) return 0
  let score = 0
  if (names(e).includes(q)) score += 4000
  if (e.publisherConfirmed) score += 1000
  if (norm(e.title ?? "").includes(q)) score += 300
  if (norm(e.name).includes(q)) score += 200
  if (norm(e.description).includes(q)) score += 100
  return score
}

const addressKey = (url: string): string => {
  try { const u = new URL(url); return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}` } catch { return url }
}

export function rankEntries(entries: readonly LibraryEntry[], query: string): LibraryEntry[] {
  const sorted = entries
    .map((e, i) => ({ e, i, s: scoreEntry(e, query) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
  const seen = new Set<string>()
  const perPublisher = new Map<string, number>()
  const out: LibraryEntry[] = []
  for (const { e } of sorted) {
    const address = addressKey(e.url)
    if (seen.has(address)) continue
    const count = perPublisher.get(e.publisher) ?? 0
    if (count >= MAX_PER_PUBLISHER) continue
    seen.add(address)
    perPublisher.set(e.publisher, count + 1)
    out.push(e)
  }
  return out
}
