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
  return { sessionId, event: "pr-opened", awaitingInput: false, empty: false, ts, detail: title, key: activity.id, ...prUrlOf(activity) }
}

export interface PrSentJournal {
  /** First claim wins; false = already delivered (or queued) to this follower.
   *  Claimed at enqueue on purpose: a dropped digest is not retried from a
   *  re-projection, which is the replay this journal exists to stop. */
  claim(follower: string, sessionId: string, prKey: string, event: string): boolean
}

/** One line per (follower, session, PR, type) ever enqueued, reloaded at start
 *  so a restart cannot replay old PR events. */
export function openPrSentJournal(path: string, log: (line: string) => void): PrSentJournal {
  const sent = new Set<string>()
  try {
    const lines = readFileSync(path, "utf8").split("\n").filter(l => l.trim())
    for (const l of lines.slice(-PR_SENT_CAP)) sent.add(l)
    if (lines.length > PR_SENT_CAP) {
      const tmp = `${path}.tmp`
      writeFileSync(tmp, [...sent].join("\n") + "\n", { mode: 0o600 })
      renameSync(tmp, path)
    }
  } catch {
    // no journal yet
  }
  return {
    claim(follower, sessionId, prKey, event) {
      const k = JSON.stringify([follower, sessionId, prKey, event])
      if (sent.has(k)) return false
      sent.add(k)
      try {
        mkdirSync(dirname(path), { recursive: true })
        appendFileSync(path, k + "\n", { mode: 0o600 })
      } catch (err) {
        log(`[session-follow] could not persist the pr dedup journal: ${err instanceof Error ? err.message : String(err)}`)
      }
      return true
    },
  }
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
