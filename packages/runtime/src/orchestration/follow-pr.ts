/** pr-opened / pr-merged signals from `kind:"pr"` activities, and the durable
 *  per-follower journal that keeps them from being delivered twice. */

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { ActivityRecord } from "./activity-projection.js"
import { GITHUB_DEFAULT_PR_TYPES, type Sentinel } from "@agentproto/sentinel"
import { parsePrUrl } from "../review/pr.js"
import type { Signal } from "./session-follow.js"

const SEEN_PR_CAP = 500
const PR_SENT_CAP = 5000

function prUrlOf(activity: ActivityRecord): { prUrl?: string } {
  return typeof activity.sourceRef === "string" && activity.sourceRef ? { prUrl: activity.sourceRef } : {}
}

/** Map a `kind:"pr"` activity to pr-opened (first sighting while open) /
 *  pr-merged (state `done`); cancelled/failed/other are ignored. Defensive
 *  about the payload shape — anything unexpected is simply not a PR signal. */
export function prSignalOf(activity: ActivityRecord | undefined, ts: string, seenPrs: Set<string>): Omit<Signal, "envelope"> | undefined {
  if (!activity || activity.kind !== "pr" || typeof activity.id !== "string") return undefined
  const sessionId = activity.sessionId
  if (typeof sessionId !== "string" || !sessionId) return undefined
  const title = typeof activity.title === "string" ? activity.title : activity.id
  if (activity.state === "done") {
    seenPrs.add(activity.id)
    // The forge's real merge time when the resolver gave one; the emission
    // time otherwise (unknown merge time, assumed fresh).
    const mergedAt = typeof activity.endedAt === "string" && !Number.isNaN(Date.parse(activity.endedAt)) ? activity.endedAt : ts
    return { sessionId, event: "pr-merged", awaitingInput: false, empty: false, ts: mergedAt, detail: title, key: activity.id, ...prUrlOf(activity) }
  }
  if (activity.state === "cancelled" || activity.state === "failed") return undefined
  // Still open (pending/active/…): only the FIRST sighting is "opened".
  if (seenPrs.has(activity.id)) return undefined
  seenPrs.add(activity.id)
  if (seenPrs.size > SEEN_PR_CAP) {
    const oldest = seenPrs.values().next().value
    if (oldest !== undefined) seenPrs.delete(oldest)
  }
  return {
    sessionId,
    event: "pr-opened",
    awaitingInput: false,
    empty: false,
    ts,
    detail: title,
    key: activity.id,
    ...(typeof activity.startedAt === "string" ? { prStartedAt: activity.startedAt } : {}),
    ...prUrlOf(activity),
  }
}

/** Descriptor slice used to follow a follower's replacement lineage. */
export interface PrLineageFields {
  succeeds?: string
  succeededBy?: string
  continuedFrom?: string
  continuedTo?: string
  resumedFrom?: string
}

export interface PrLineageLookup {
  get(id: string): PrLineageFields | undefined
  list?(): readonly (PrLineageFields & { id: string })[]
}

const PREDECESSOR_WALK_CAP = 20

/** Every session that `follower` replaces, transitively (bounded, cycle-safe).
 *  `succeeds`/`continuedFrom`/`resumedFrom` are the backward pointers written
 *  by handover, restart and continue-fresh; when the registry can list rows,
 *  the inverse `succeededBy`/`continuedTo` pointers are honored too. */
export function predecessorIdsOf(follower: string, lineage: PrLineageLookup | undefined): Set<string> {
  const out = new Set<string>()
  if (!lineage) return out
  const seen = new Set<string>([follower])
  const queue = [follower]
  for (let hop = 0; hop < PREDECESSOR_WALK_CAP && queue.length > 0; hop++) {
    const current = queue.shift()!
    const desc = lineage.get(current)
    const direct = [desc?.succeeds, desc?.continuedFrom, desc?.resumedFrom]
    const reverse: string[] = []
    if (lineage.list) {
      for (const row of lineage.list()) {
        if (row.id !== current && (row.succeededBy === current || row.continuedTo === current)) reverse.push(row.id)
      }
    }
    for (const prev of [...direct, ...reverse]) {
      if (typeof prev !== "string" || !prev || seen.has(prev)) continue
      seen.add(prev)
      out.add(prev)
      queue.push(prev)
      if (out.size >= PREDECESSOR_WALK_CAP) return out
    }
  }
  return out
}

export interface PrSentJournal {
  /** First claim wins; false = already delivered (or queued) to this follower
   *  (or to one of its replacement predecessors). Claimed at enqueue on
   *  purpose: a dropped digest is not retried from a re-projection, which is
   *  the replay this journal exists to stop. */
  claim(follower: string, sessionId: string, prKey: string, event: string, lineage?: PrLineageLookup): boolean
}

const tupleKey = (sessionId: string, prKey: string, event: string): string =>
  JSON.stringify([sessionId, prKey, event])

/** One line per (follower, session, PR, type) ever enqueued, reloaded at start
 *  so a restart cannot replay old PR events. */
export function openPrSentJournal(path: string, log: (line: string) => void): PrSentJournal {
  const sent = new Set<string>()
  const claimersByTuple = new Map<string, Set<string>>()
  const remember = (line: string): void => {
    sent.add(line)
    try {
      const parsed = JSON.parse(line)
      if (!Array.isArray(parsed) || parsed.length !== 4 || !parsed.every(v => typeof v === "string")) return
      const [follower, sessionId, prKey, event] = parsed as [string, string, string, string]
      const tuple = tupleKey(sessionId, prKey, event)
      const claimers = claimersByTuple.get(tuple) ?? new Set<string>()
      claimers.add(follower)
      claimersByTuple.set(tuple, claimers)
    } catch {
      // keep unrecognized lines in the set so compaction never drops them
    }
  }
  try {
    const lines = readFileSync(path, "utf8").split("\n").filter(l => l.trim())
    for (const l of lines.slice(-PR_SENT_CAP)) remember(l)
    if (lines.length > PR_SENT_CAP) {
      const tmp = `${path}.tmp`
      writeFileSync(tmp, [...sent].join("\n") + "\n", { mode: 0o600 })
      renameSync(tmp, path)
    }
  } catch {
    // no journal yet
  }
  return {
    claim(follower, sessionId, prKey, event, lineage) {
      const k = JSON.stringify([follower, sessionId, prKey, event])
      if (sent.has(k)) return false
      const claimers = claimersByTuple.get(tupleKey(sessionId, prKey, event))
      let inherited = false
      if (claimers && claimers.size > 0) {
        for (const prev of predecessorIdsOf(follower, lineage)) {
          if (claimers.has(prev)) {
            inherited = true
            break
          }
        }
      }
      remember(k)
      try {
        mkdirSync(dirname(path), { recursive: true })
        appendFileSync(path, k + "\n", { mode: 0o600 })
      } catch (err) {
        log(`[session-follow] could not persist the pr dedup journal: ${err instanceof Error ? err.message : String(err)}`)
      }
      // An inherited claim still records the claim under the new follower
      // (above) so subsequent checks are a single in-memory lookup.
      return !inherited
    },
  }
}

/** True when a PR started before the follow itself was created: `pr-opened`
 *  is old news for that follow, while a later `pr-merged` is still news. */
function prOpenedBeforeFollow(startedAt: string | undefined, followCreatedAt: string): boolean {
  if (!startedAt) return false
  const started = Date.parse(startedAt)
  const created = Date.parse(followCreatedAt)
  return Number.isFinite(started) && Number.isFinite(created) && started < created
}

/** The PR delivery gate for one follow: lineage-inherited dedup, the
 *  follow-start freshness check for `pr-opened`, and sentinel suppression. */
export function allowPrDelivery(
  journal: PrSentJournal,
  signal: Signal,
  follow: { follower: string; createdAt: string },
  lineage: PrLineageLookup | undefined,
  sentinels?: { list(): readonly Sentinel[] },
): boolean {
  if ((signal.event !== "pr-opened" && signal.event !== "pr-merged") || !signal.key) return true
  if (signal.event === "pr-opened" && prOpenedBeforeFollow(signal.prStartedAt, follow.createdAt)) return false
  // Keyed by the PR url (activity ids carry no repo).
  if (!journal.claim(follow.follower, signal.sessionId, signal.prUrl ?? signal.key, signal.event, lineage)) return false
  // An active sentinel of this follower already reports the PR. The claim
  // above is kept so the follow stays silent after that sentinel is removed
  // (its terminal event ends it).
  if (signal.prUrl && sentinels && sentinelCoversPr(sentinels.list(), follow.follower, signal.prUrl, signal.event)) return false
  return true
}

const globMatches = (pattern: string, value: string): boolean =>
  pattern.endsWith("*") ? value.startsWith(pattern.slice(0, -1)) : pattern === value

/** True when an active sentinel targeting `followerId` watches this PR AND
 *  subscribes to the event type that matches `event`. */
export function sentinelCoversPr(
  sentinels: readonly Sentinel[],
  followerId: string,
  prUrl: string,
  event: "pr-opened" | "pr-merged",
): boolean {
  const pr = parsePrUrl(prUrl)
  if (!pr) return false
  const subject = `github:${pr.repo}#${pr.number}`
  const eventType = event === "pr-opened" ? "github.pull_request.opened" : "github.pull_request.closed"
  return sentinels.some(
    s =>
      s.status === "active" &&
      s.spec.target.kind === "session" &&
      s.spec.target.sessionId === followerId &&
      s.spec.match.some(
        m => globMatches(m.subject, subject) && (m.types ?? GITHUB_DEFAULT_PR_TYPES).some(t => globMatches(t, eventType)),
      ),
  )
}
