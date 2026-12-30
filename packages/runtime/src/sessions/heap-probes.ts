import { usageJournalReadCacheStats } from "../accounts/usage-journal-read.js"
import { usageSnapshotCacheStats } from "../accounts/usage-snapshot-log.js"
import type { HeapProbe } from "../heap-diagnostics.js"
import { openRequestAges, openRequestCounts } from "../http/request-timing.js"
import { coldSessionCacheSize } from "./cold-list.js"
import type { SessionsRegistry } from "./types.js"

export function sessionHeapProbes(sessions: SessionsRegistry): Record<string, HeapProbe> {
  return {
    sessions: () => {
      const all = sessions.list({ includeArchived: true })
      let live = 0
      for (const row of all) if (row.status === "running" || row.status === "starting") live++
      return { total: all.length, live }
    },
    coldSessions: () => ({
      historyRows: sessions.coldHistorySize?.() ?? 0,
      cachedRows: coldSessionCacheSize(),
    }),
    usageJournalCache: usageJournalReadCacheStats,
    usageSnapshotCache: usageSnapshotCacheStats,
    openRequests: () => openRequestCounts(),
    openRequestsOldestSec: () => openRequestAges(),
  }
}
