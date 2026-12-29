/**
 * Durable, bounded history of the browser tabs a session used.
 *
 * Bureau only lists the tabs that are open right now, and the recordings
 * listing only knows tabs that were explicitly recorded. A tab that was never
 * recorded would disappear from `GET /sessions/:id/browsers` the moment it
 * closed. This store keeps the last known snapshot of every tab a session was
 * seen owning: complete `browser_list_owned_tabs` observations call
 * `observeOpenTabs`, a filtered listing calls `noteOpenTabs` so it cannot
 * close unreported tabs, a session exit closes its open tabs with
 * `closeSession`, and the browsers route reads the closed records back.
 *
 * Records are tiny and deliberately contain no Bureau token URL and no full
 * page URL: only the sanitized host, title, timestamps, the daemon-relative
 * thumbnail path and the last known recording manifest. The store is kept in
 * memory and persisted atomically (tmp + fsync + rename) to
 * `<agentprotoHome>/browser-tabs.json` when persistence is on.
 *
 * Retention is bounded twice: at most `maxPerSession` closed tabs per session
 * (open tabs are capped separately) and at most `maxSessions` sessions, so the
 * file cannot grow without bound.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { agentprotoHome } from "../agentproto-home.js"
import { writeFileDurableSync } from "../durable-file.js"

export const BROWSER_TAB_HISTORY_FILE = "browser-tabs.json"
export const BROWSER_TAB_HISTORY_VERSION = 1
export const BROWSER_TAB_HISTORY_MAX_PER_SESSION = 20
export const BROWSER_TAB_HISTORY_MAX_OPEN_PER_SESSION = 50
export const BROWSER_TAB_HISTORY_MAX_SESSIONS = 200

const MAX_ID = 200
const MAX_TITLE = 300
const MAX_HOST = 253
const MAX_PATH = 512
const MAX_SOURCE = 80
const MAX_RECORDING_ID = 200

export type BrowserTabHistoryRecordingStatus = "complete" | "frames-only" | "interrupted"

/** The last known recording manifest of a tab, mirroring the route's shape
 *  without any upstream URL. */
export interface BrowserTabHistoryRecording {
  recordingId: string
  source: string
  status: BrowserTabHistoryRecordingStatus
  durationSec: number
  frames: number
  bytes: number
  /** Daemon-relative recording route path when complete, else null. */
  url: string | null
}

export interface BrowserTabHistoryRecord {
  sessionId: string
  targetId: string
  instance: string | null
  openedAt: number
  closedAt: number | null
  lastSeenAt: number
  /** When the session last drove this tab with a Bureau action tool (click,
   *  fill, navigate, ...), or null when it never did. Listing and viewing a
   *  tab do not count. */
  lastActionAt: number | null
  host: string | null
  title: string | null
  thumbnail: string | null
  recording: BrowserTabHistoryRecording | null
}

/** One currently open tab observed by a caller. `undefined` fields mean "not
 *  known by this observer" and leave an existing value untouched; `null`
 *  clears it. */
export interface BrowserTabObservation {
  targetId: string
  instance?: string | null
  openedAt?: number
  host?: string | null
  title?: string | null
  thumbnail?: string | null
  recording?: BrowserTabHistoryRecording | null
}

export interface BrowserTabHistoryOptions {
  /** Override the persisted file path. Default: `<agentprotoHome>/browser-tabs.json`. */
  filePath?: string
  /** False: in-memory only, nothing touches disk. Default: true. */
  persist?: boolean
  /** Closed tabs retained per session. Default: 20. */
  maxPerSession?: number
  /** Sessions retained in total. Default: 200. */
  maxSessions?: number
  log?: (line: string) => void
}

export interface BrowserTabHistory {
  /** Record the complete list of tabs open now. Any previously open tab of
   *  this session that is absent is marked closed at `at`. */
  observeOpenTabs(sessionId: string, observations: readonly BrowserTabObservation[], at?: number): void
  /** Record tabs observed on a possibly partial or filtered listing. Never
   *  closes tabs absent from this observation. */
  noteOpenTabs(sessionId: string, observations: readonly BrowserTabObservation[], at?: number): void
  /** Record the last known recording manifest of a tab without changing
   *  whether it is open or closed. */
  attachRecording(
    sessionId: string,
    targetId: string,
    instance: string | null | undefined,
    recording: BrowserTabHistoryRecording | null,
    at?: number,
  ): void
  /** The session just drove this open tab. A tab the history does not know
   *  is ignored. */
  noteAction(
    sessionId: string,
    targetId: string,
    instance: string | null | undefined,
    at?: number,
  ): void
  /** Close every open tab of a session (the session exited and its Bureau
   *  token was revoked). */
  closeSession(sessionId: string, at?: number): void
  /** Stored records of one session, open and closed. */
  list(sessionId: string): BrowserTabHistoryRecord[]
  /** Best-effort synchronous flush (already persisted on every change). */
  flushSync(): void
}

export function defaultBrowserTabHistoryPath(): string {
  return join(agentprotoHome(), BROWSER_TAB_HISTORY_FILE)
}

function tabKey(instance: string | null, targetId: string): string {
  return `${instance ?? ""}\u0000${targetId}`
}

function normalizeInstance(instance: string | null | undefined): string | null {
  return typeof instance === "string" && instance !== "" ? instance.slice(0, MAX_ID) : null
}

/** Find an existing record for an observation. A known instance matches its
 *  exact key; an omitted instance matches the most recently seen open record
 *  for the target id (preserving its instance), preferring one keyed without
 *  an instance. */
function findTargetRecord(
  map: Map<string, BrowserTabHistoryRecord>,
  targetId: string,
  instance: string | null | undefined,
): { key: string; record: BrowserTabHistoryRecord } | undefined {
  if (instance !== undefined) {
    const key = tabKey(normalizeInstance(instance), targetId)
    const record = map.get(key)
    return record ? { key, record } : undefined
  }
  const keyedNull = tabKey(null, targetId)
  const keyedNullRecord = map.get(keyedNull)
  let best: { key: string; record: BrowserTabHistoryRecord } | undefined =
    keyedNullRecord?.targetId === targetId ? { key: keyedNull, record: keyedNullRecord } : undefined
  for (const [key, record] of map) {
    if (key === keyedNull || record.targetId !== targetId) continue
    if (!best) {
      best = { key, record }
      continue
    }
    const bestOpen = best.record.closedAt === null
    const recordOpen = record.closedAt === null
    if (
      (recordOpen && !bestOpen) ||
      (recordOpen === bestOpen &&
        (record.lastSeenAt > best.record.lastSeenAt ||
          (record.lastSeenAt === best.record.lastSeenAt &&
            record.openedAt > best.record.openedAt)))
    ) {
      best = { key, record }
    }
  }
  return best
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function nonNegativeInt(value: unknown): number {
  const n = finiteNonNegative(value)
  return n === null ? 0 : Math.floor(n)
}

function stringOrNull(value: unknown, max: number): string | null {
  return typeof value === "string" && value !== "" ? value.slice(0, max) : null
}

function statusOf(value: unknown): BrowserTabHistoryRecordingStatus {
  return value === "complete" || value === "frames-only" || value === "interrupted"
    ? value
    : "frames-only"
}

function acceptRecording(value: unknown): BrowserTabHistoryRecording | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.recordingId !== "string" || raw.recordingId === "" || raw.recordingId.length > MAX_RECORDING_ID) {
    return null
  }
  return {
    recordingId: raw.recordingId,
    source: stringOrNull(raw.source, MAX_SOURCE) ?? "screencast",
    status: statusOf(raw.status),
    durationSec: finiteNonNegative(raw.durationSec) ?? 0,
    frames: nonNegativeInt(raw.frames),
    bytes: nonNegativeInt(raw.bytes),
    url: stringOrNull(raw.url, MAX_PATH),
  }
}

function acceptRecord(value: unknown): BrowserTabHistoryRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (
    typeof raw.sessionId !== "string" ||
    raw.sessionId === "" ||
    raw.sessionId.length > MAX_ID ||
    typeof raw.targetId !== "string" ||
    raw.targetId === "" ||
    raw.targetId.length > MAX_ID
  ) {
    return null
  }
  const openedAt = finiteNonNegative(raw.openedAt)
  if (openedAt === null) return null
  const closedAt = finiteNonNegative(raw.closedAt)
  const lastSeenAt = finiteNonNegative(raw.lastSeenAt) ?? closedAt ?? openedAt
  return {
    sessionId: raw.sessionId,
    targetId: raw.targetId,
    instance: stringOrNull(raw.instance, MAX_ID),
    openedAt,
    closedAt,
    lastSeenAt,
    lastActionAt: finiteNonNegative(raw.lastActionAt),
    host: stringOrNull(raw.host, MAX_HOST),
    title: stringOrNull(raw.title, MAX_TITLE),
    thumbnail: stringOrNull(raw.thumbnail, MAX_PATH),
    recording: acceptRecording(raw.recording),
  }
}

function sameRecording(
  a: BrowserTabHistoryRecording | null,
  b: BrowserTabHistoryRecording | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.recordingId === b.recordingId &&
    a.source === b.source &&
    a.status === b.status &&
    a.durationSec === b.durationSec &&
    a.frames === b.frames &&
    a.bytes === b.bytes &&
    a.url === b.url
  )
}

function copyRecord(record: BrowserTabHistoryRecord): BrowserTabHistoryRecord {
  return { ...record, recording: record.recording ? { ...record.recording } : null }
}

export function createBrowserTabHistory(opts: BrowserTabHistoryOptions = {}): BrowserTabHistory {
  const filePath = opts.filePath ?? defaultBrowserTabHistoryPath()
  const persist = opts.persist ?? true
  const maxPerSession = Math.max(1, Math.floor(opts.maxPerSession ?? BROWSER_TAB_HISTORY_MAX_PER_SESSION))
  const maxSessions = Math.max(1, Math.floor(opts.maxSessions ?? BROWSER_TAB_HISTORY_MAX_SESSIONS))
  const log = opts.log ?? ((line: string) => console.warn(line))
  const now = Date.now

  /** sessionId -> (tabKey -> record). */
  const sessions = new Map<string, Map<string, BrowserTabHistoryRecord>>()

  const load = (): void => {
    if (!persist) return
    let raw: string
    try {
      raw = readFileSync(filePath, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log(`[browser-tabs] read failed, starting empty: ${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }
    try {
      const parsed = JSON.parse(raw) as { records?: unknown } | unknown[]
      const rows = Array.isArray(parsed) ? parsed : (parsed as { records?: unknown } | null)?.records
      if (!Array.isArray(rows)) return
      for (const row of rows) {
        const record = acceptRecord(row)
        if (!record) continue
        const map = sessions.get(record.sessionId) ?? new Map<string, BrowserTabHistoryRecord>()
        map.set(tabKey(record.instance, record.targetId), record)
        sessions.set(record.sessionId, map)
      }
      for (const map of sessions.values()) pruneSession(map)
      pruneSessions()
    } catch (err) {
      log(`[browser-tabs] corrupt file, starting empty: ${err instanceof Error ? err.message : String(err)}`)
      sessions.clear()
    }
  }

  const snapshot = (): string => {
    const records: BrowserTabHistoryRecord[] = []
    for (const map of sessions.values()) {
      for (const record of map.values()) records.push(record)
    }
    return JSON.stringify({ version: BROWSER_TAB_HISTORY_VERSION, records }, null, 2) + "\n"
  }

  const persistNow = (): void => {
    if (!persist) return
    try {
      writeFileDurableSync(filePath, snapshot())
    } catch (err) {
      log(`[browser-tabs] persist failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const pruneSession = (map: Map<string, BrowserTabHistoryRecord>): void => {
    const open = [...map.entries()]
      .filter(([, record]) => record.closedAt === null)
      .sort(([, a], [, b]) => b.lastSeenAt - a.lastSeenAt || b.openedAt - a.openedAt)
    const closed = [...map.entries()]
      .filter(([, record]) => record.closedAt !== null)
      .sort(
        ([, a], [, b]) =>
          (b.closedAt ?? 0) - (a.closedAt ?? 0) ||
          b.lastSeenAt - a.lastSeenAt ||
          b.openedAt - a.openedAt,
      )
    const keep = new Set<string>()
    for (const [key] of open.slice(0, BROWSER_TAB_HISTORY_MAX_OPEN_PER_SESSION)) keep.add(key)
    for (const [key] of closed.slice(0, maxPerSession)) keep.add(key)
    for (const key of [...map.keys()]) {
      if (!keep.has(key)) map.delete(key)
    }
  }

  const pruneSessions = (): void => {
    if (sessions.size <= maxSessions) return
    const ranked = [...sessions.entries()]
      .map(([sessionId, map]) => {
        let latest = 0
        for (const record of map.values()) latest = Math.max(latest, record.lastSeenAt, record.closedAt ?? 0)
        return { sessionId, latest }
      })
      .sort((a, b) => a.latest - b.latest)
    for (const entry of ranked.slice(0, sessions.size - maxSessions)) {
      sessions.delete(entry.sessionId)
    }
  }

  const mapFor = (sessionId: string): Map<string, BrowserTabHistoryRecord> => {
    const existing = sessions.get(sessionId)
    if (existing) return existing
    const created = new Map<string, BrowserTabHistoryRecord>()
    sessions.set(sessionId, created)
    return created
  }

  const observe = (
    sessionId: string,
    observations: readonly BrowserTabObservation[],
    at: number,
    closeMissing: boolean,
  ): void => {
    if (sessionId === "" || sessionId.length > MAX_ID) return
    const hadSession = sessions.has(sessionId)
    if (!hadSession && observations.length === 0) return
    const map = mapFor(sessionId)
    const seen = new Set<string>()
    let changed = false

    for (const obs of observations) {
      if (typeof obs.targetId !== "string" || obs.targetId === "" || obs.targetId.length > MAX_ID) continue
      const targetId = obs.targetId.slice(0, MAX_ID)
      const rawInstance = obs.instance === undefined ? undefined : normalizeInstance(obs.instance)
      let key: string
      let existing: BrowserTabHistoryRecord | undefined
      if (rawInstance === undefined) {
        const match = findTargetRecord(map, targetId, undefined)
        key = match?.key ?? tabKey(null, targetId)
        existing = match?.record
      } else {
        key = tabKey(rawInstance, targetId)
        existing = map.get(key)
        if (!existing && rawInstance !== null) {
          const unknownKey = tabKey(null, targetId)
          const unknown = map.get(unknownKey)
          if (unknown) {
            map.delete(unknownKey)
            existing = unknown
            existing.instance = rawInstance
            changed = true
          }
        } else if (!existing && rawInstance === null) {
          const match = findTargetRecord(map, targetId, undefined)
          if (match) {
            map.delete(match.key)
            existing = match.record
            existing.instance = null
            changed = true
          }
        }
      }
      if (seen.has(key)) continue
      seen.add(key)
      if (!existing) {
        map.set(key, {
          sessionId,
          targetId,
          instance: rawInstance ?? null,
          openedAt: obs.openedAt !== undefined && obs.openedAt > 0 ? obs.openedAt : at,
          closedAt: null,
          lastSeenAt: at,
          lastActionAt: null,
          host: obs.host === undefined ? null : obs.host,
          title: obs.title === undefined ? null : obs.title,
          thumbnail: obs.thumbnail === undefined ? null : obs.thumbnail,
          recording: obs.recording === undefined ? null : obs.recording ? { ...obs.recording } : null,
        })
        changed = true
        continue
      }

      if (rawInstance !== undefined && existing.instance !== rawInstance) {
        existing.instance = rawInstance
        changed = true
      }
      if (existing.closedAt !== null) {
        existing.closedAt = null
        changed = true
      }
      const observedOpenedAt =
        typeof obs.openedAt === "number" && Number.isFinite(obs.openedAt) && obs.openedAt > 0
          ? obs.openedAt
          : null
      if (observedOpenedAt !== null && existing.openedAt !== observedOpenedAt) {
        existing.openedAt = observedOpenedAt
        changed = true
      }
      if (obs.host !== undefined && obs.host !== existing.host) {
        existing.host = obs.host
        changed = true
      }
      if (obs.title !== undefined && obs.title !== existing.title) {
        existing.title = obs.title
        changed = true
      }
      if (obs.thumbnail !== undefined && obs.thumbnail !== existing.thumbnail) {
        existing.thumbnail = obs.thumbnail
        changed = true
      }
      if (obs.recording !== undefined) {
        const next = obs.recording ? { ...obs.recording } : null
        if (!sameRecording(existing.recording, next)) {
          existing.recording = next
          changed = true
        }
      }
      if (existing.lastSeenAt !== at) {
        existing.lastSeenAt = at
        changed = true
      }
      map.set(key, existing)
    }

    if (closeMissing) {
      for (const [key, record] of map) {
        if (record.closedAt === null && !seen.has(key)) {
          record.closedAt = at
          record.lastSeenAt = at
          changed = true
        }
      }
    }

    if (changed) {
      pruneSession(map)
      if (map.size === 0) sessions.delete(sessionId)
      else pruneSessions()
      persistNow()
    } else if (!hadSession && map.size === 0) {
      sessions.delete(sessionId)
    }
  }

  load()

  return {
    observeOpenTabs(sessionId, observations, at = now()) {
      observe(sessionId, observations, at, true)
    },

    noteOpenTabs(sessionId, observations, at = now()) {
      observe(sessionId, observations, at, false)
    },

    attachRecording(sessionId, targetId, instance, recording, at = now()) {
      const map = sessions.get(sessionId)
      if (!map) return
      const record = findTargetRecord(map, targetId, instance)?.record
      if (!record) return
      const next = recording ? { ...recording } : null
      if (sameRecording(record.recording, next)) return
      record.recording = next
      record.lastSeenAt = at
      persistNow()
    },

    noteAction(sessionId, targetId, instance, at = now()) {
      const map = sessions.get(sessionId)
      if (!map) return
      const record = findTargetRecord(map, targetId, instance)?.record
      if (!record || record.closedAt !== null) return
      if (record.lastActionAt !== null && record.lastActionAt >= at) return
      // In memory until the next listing persists the file: an agent can act
      // many times a second and each write is an fsync.
      record.lastActionAt = at
    },

    closeSession(sessionId, at = now()) {
      const map = sessions.get(sessionId)
      if (!map) return
      let changed = false
      for (const record of map.values()) {
        if (record.closedAt === null) {
          record.closedAt = at
          record.lastSeenAt = at
          changed = true
        }
      }
      if (changed) {
        pruneSession(map)
        persistNow()
      }
    },

    list(sessionId) {
      const map = sessions.get(sessionId)
      if (!map) return []
      return [...map.values()].map(copyRecord)
    },

    flushSync() {
      persistNow()
    },
  }
}
