/**
 * What the approvals panel has read, and how a reading is allowed to change it. Pure: no network, no DOM, so every rule here has a test.
 *
 * Two sources hold the lists: `waiting` (what waits, also split into the Questions tab) and `history` (decided requests). Each reading is
 * numbered; a reading that was overtaken by a newer one on the same source is dropped when it answers, so a late answer never adds a page
 * twice and never sets or clears an error that belongs to another reading or another tab.
 */
import type { InboxEntry } from "@agentproto/approval-ui/read"
import { entriesOf, type Tab } from "./render.js"

export type Source = "waiting" | "history"
export const sourceOf = (tab: Tab): Source => (tab === "history" ? "history" : "waiting")

interface SourceState {
  items: InboxEntry[]
  /** The cursor of the next page, when the daemon said there is one. */
  next?: string
  /** Why the last full reading failed. The rows already read stay. */
  problem?: string
  /** Why the last "load more" failed. The rows already read stay, and the button is back. */
  moreProblem?: string
  loaded: boolean
  loading: boolean
  /** Entries the daemon listed that this page could not read (they are not in `items`). */
  unreadable: number
  /** When the rows were last read, as the page wrote it. */
  updatedAt?: string
  /** More than the first page has been read: a timed refresh would drop those pages, so it waits for the person to refresh. */
  paged: boolean
  seq: number
}

export type Outcome = { ok: true; items: InboxEntry[]; next?: string; at?: string; unreadable?: number } | { ok: false; problem: string }

export interface View {
  rows: InboxEntry[]
  /** Entries that could not be read and are not in `rows`: said on screen, and the list is then never called empty. */
  unreadable: number
  /** Said instead of rows, and only when the whole list was read and nothing is in it. Never set while a page remains or a reading failed. */
  empty: boolean
  /** More remains on the daemon than was read: say so, and offer the next page. */
  more: boolean
  moreDisabled: boolean
  problem?: string
  moreProblem?: string
  /** Rows shown for a source that failed to refresh: they may be out of date. */
  stale: boolean
  loaded: boolean
  loading: boolean
  /** When the rows of THIS source were last read. */
  updatedAt?: string
}

export function createStore() {
  const sources: Record<Source, SourceState> = {
    waiting: { items: [], loaded: false, loading: false, paged: false, unreadable: 0, seq: 0 },
    history: { items: [], loaded: false, loading: false, paged: false, unreadable: 0, seq: 0 },
  }
  return {
    /**
     * Begins a reading. A refresh replaces the list and overtakes every reading before it. A "load more" needs a next page and no reading in
     * progress: otherwise nothing starts (`undefined`), so two clicks never fetch the same page twice.
     */
    start(source: Source, more: boolean): { token: number; cursor?: string } | undefined {
      const s = sources[source]
      if (more && (s.loading || s.next === undefined)) return undefined
      s.seq += 1
      s.loading = true
      return { token: s.seq, ...(more && s.next !== undefined ? { cursor: s.next } : {}) }
    },
    /** Applies the answer of a reading, unless a newer one has started since. Returns false for a dropped answer. */
    finish(source: Source, token: number, more: boolean, outcome: Outcome): boolean {
      const s = sources[source]
      if (token !== s.seq) return false
      s.loading = false
      if (outcome.ok) {
        s.items = more ? [...s.items, ...outcome.items] : outcome.items
        s.unreadable = (more ? s.unreadable : 0) + (outcome.unreadable ?? 0)
        if (outcome.next !== undefined) s.next = outcome.next
        else delete s.next
        delete s.problem
        delete s.moreProblem
        s.loaded = true
        if (outcome.at !== undefined) s.updatedAt = outcome.at
        s.paged = more
      } else if (more) {
        s.moreProblem = outcome.problem
      } else {
        s.problem = outcome.problem
      }
      return true
    },
    /** Whether a timed refresh (or a tab opened again) may replace this source's list: not while a reading is in progress (it would overtake it), and not once more than the first page was read. */
    mayAutoRefresh(source: Source): boolean {
      const s = sources[source]
      return !s.paged && !s.loading
    },
    view(tab: Tab): View {
      const s = sources[sourceOf(tab)]
      const rows = tab === "history" ? s.items : entriesOf({ items: s.items }, tab)
      const failed = s.problem !== undefined
      return {
        rows,
        empty: s.loaded && !failed && s.next === undefined && s.unreadable === 0 && rows.length === 0,
        unreadable: s.unreadable,
        more: s.next !== undefined,
        moreDisabled: s.loading,
        ...(s.problem !== undefined ? { problem: s.problem } : {}),
        ...(s.moreProblem !== undefined ? { moreProblem: s.moreProblem } : {}),
        stale: failed && s.items.length > 0,
        loaded: s.loaded,
        loading: s.loading,
        ...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {}),
      }
    },
  }
}

export type Store = ReturnType<typeof createStore>
