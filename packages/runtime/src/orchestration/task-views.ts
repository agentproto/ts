/**
 * Read-only "in flight / to resume" view over task records: what is running,
 * what was dropped and needs picking up, what waits on someone, what is
 * blocked, and what was delivered but needs confirming. Pure: tasks + a
 * session lookup + a clock in, sections out. No event, no write.
 *
 * Each open task lands in at most ONE section, first match wins:
 * toConfirm → waiting → toDecide → blocked → toResume → inProgress.
 *
 * Not covered: tasks flagged "to review". No persisted marker for that
 * exists yet (`change: "flagged"` is only a transient event), so that
 * sub-case of `toResume` is skipped.
 */

import { sessionDisplayName } from "../sessions/title.js"
import type { TaskRecord } from "./task-ledger.js"

export const INFLIGHT_DEFAULT_STALE_DAYS = 7
export const INFLIGHT_DEFAULT_CAP = 20

const DAY_MS = 86_400_000

/** What the view reads off one session descriptor (all optional). */
export interface InflightSessionSlice {
  status?: string
  alive?: boolean
  retiredAt?: string
  archived?: boolean
  kind?: string
  label?: string
  title?: string
  renamedByUser?: boolean
  adapterSlug?: string
  lastActivityAt?: string
}

export type InflightSessionLookup = (sessionId: string) => InflightSessionSlice | undefined

/** Minimal local shape of a PR link on a task (`task.prs`, added by the PR
 *  linking work): read defensively, no type dependency on it. */
interface PrLinkLike {
  url?: string
  number?: number
  linkedBy?: "spawn" | "claim" | "closing-word" | "mention"
  state?: "open" | "merged" | "closed"
  mergedAt?: string
}

export interface InflightItem {
  taskId: string
  title: string
  boardId: string
  status: string
  /** ISO instant the age is measured from. */
  since: string
  ageSeconds: number
  reason: string
  owner?: string
  ownerName?: string
  lastActivityAt?: string
  holdKind?: string
  prUrl?: string
}

export interface InflightSection {
  /** Count before the cap. */
  total: number
  /** The oldest `cap` items, oldest first. */
  items: InflightItem[]
}

export interface InflightView {
  inProgress: InflightSection
  toResume: InflightSection
  waiting: InflightSection
  blocked: InflightSection
  toDecide: InflightSection
  toConfirm: InflightSection
}

export interface InflightOptions {
  now?: number
  staleDays?: number
  cap?: number
  /** Absent → every owner session is assumed live. */
  sessions?: InflightSessionLookup
}

const isClosed = (t: TaskRecord): boolean =>
  t.status === "done" || t.status === "failed" || t.status === "cancelled"

const isHumanOwner = (owner: string | undefined): boolean =>
  owner === "operator" || owner === "human"

const isLive = (s: InflightSessionSlice): boolean =>
  s.retiredAt === undefined &&
  s.archived !== true &&
  (s.alive !== undefined ? s.alive : s.status === "running" || s.status === "starting")

/** The merged PR a task was linked to by mention, if any. */
function mergedMentionPr(task: TaskRecord): string | undefined {
  const prs = (task as { prs?: unknown }).prs
  if (!Array.isArray(prs)) return undefined
  for (const raw of prs as PrLinkLike[]) {
    if (raw === null || typeof raw !== "object" || raw.linkedBy !== "mention") continue
    if (raw.state === "merged" || typeof raw.mergedAt === "string") {
      return typeof raw.url === "string" ? raw.url : ""
    }
  }
  return undefined
}

export function buildInflightView(
  tasks: readonly TaskRecord[],
  opts: InflightOptions = {},
): InflightView {
  const now = opts.now ?? Date.now()
  const staleDays = opts.staleDays ?? INFLIGHT_DEFAULT_STALE_DAYS
  const cap = opts.cap ?? INFLIGHT_DEFAULT_CAP

  const sections: Record<keyof InflightView, InflightItem[]> = {
    inProgress: [],
    toResume: [],
    waiting: [],
    blocked: [],
    toDecide: [],
    toConfirm: [],
  }

  const item = (t: TaskRecord, since: string, reason: string, extra: Partial<InflightItem> = {}): InflightItem => {
    const ms = Date.parse(since)
    return {
      taskId: t.taskId,
      title: t.title,
      boardId: t.boardId,
      status: t.status,
      since,
      ageSeconds: Number.isFinite(ms) ? Math.max(0, Math.floor((now - ms) / 1000)) : 0,
      reason,
      ...extra,
    }
  }

  const seen = new Map<string, InflightSessionSlice | undefined>()
  const lookup = (id: string): InflightSessionSlice | undefined => {
    if (!seen.has(id)) seen.set(id, opts.sessions?.(id))
    return seen.get(id)
  }

  for (const t of tasks) {
    if (isClosed(t)) continue

    const prUrl = mergedMentionPr(t)
    if (prUrl !== undefined) {
      sections.toConfirm.push(item(t, t.updatedAt, "pr-merged", prUrl ? { prUrl } : {}))
      continue
    }
    if (t.status === "awaiting_approval") {
      sections.waiting.push(item(t, t.updatedAt, "awaiting-approval"))
      continue
    }
    if (t.hold) {
      sections.waiting.push(item(t, t.hold.since, t.hold.reason, { holdKind: t.hold.kind }))
      continue
    }
    if (t.readiness === "prereq-failed") {
      sections.toDecide.push(item(t, t.updatedAt, "prereq-failed"))
      continue
    }
    if (t.readiness === "waiting") {
      sections.blocked.push(item(t, t.updatedAt, "waiting-on-prerequisite"))
      continue
    }
    if (t.status === "pending" && t.meta?.releasedReason !== undefined) {
      sections.toResume.push(
        item(t, t.meta.releasedAt ?? t.updatedAt, `released: ${t.meta.releasedReason}`),
      )
      continue
    }
    if (t.status !== "in_progress") continue

    const owner = t.owner
    if (owner === undefined) {
      sections.toResume.push(item(t, t.updatedAt, "no-owner"))
      continue
    }
    if (isHumanOwner(owner)) {
      const idleMs = now - Date.parse(t.updatedAt)
      if (Number.isFinite(idleMs) && idleMs >= staleDays * DAY_MS) {
        sections.toResume.push(item(t, t.updatedAt, `no-update-${staleDays}d`, { owner }))
      } else {
        sections.inProgress.push(item(t, t.updatedAt, "human-owned", { owner }))
      }
      continue
    }
    const s = lookup(owner)
    if (opts.sessions && (!s || !isLive(s))) {
      sections.toResume.push(item(t, t.updatedAt, s ? "owner-retired" : "owner-gone", { owner }))
      continue
    }
    sections.inProgress.push(
      item(t, t.updatedAt, "owner-live", {
        owner,
        ownerName: s ? sessionDisplayName({ id: owner, kind: s.kind ?? "session", ...s }) : owner,
        ...(s?.lastActivityAt ? { lastActivityAt: s.lastActivityAt } : {}),
      }),
    )
  }

  const finish = (items: InflightItem[]): InflightSection => ({
    total: items.length,
    items: items.sort((a, b) => b.ageSeconds - a.ageSeconds).slice(0, cap),
  })
  return {
    inProgress: finish(sections.inProgress),
    toResume: finish(sections.toResume),
    waiting: finish(sections.waiting),
    blocked: finish(sections.blocked),
    toDecide: finish(sections.toDecide),
    toConfirm: finish(sections.toConfirm),
  }
}
