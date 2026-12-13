/**
 * Adapters from the daemon's stores to the structural sources
 * `buildWaitingOnIndex` reads (`session-waiting-on.ts`). Kept apart from the
 * pure module and from the sessions registry so neither depends on a store:
 * only the daemon bootstrap (`index.ts`), which already owns every store,
 * imports this file.
 */

import { parseSessionSubject, type Sentinel } from "@agentproto/sentinel"

import { CRON_AGENT_TARGET_PREFIX, type CronJob } from "./automation/cron-scheduler.js"
import type { WaitingOnScheduleSource, WaitingOnWatchSource } from "./session-waiting-on.js"

/** A `*`-suffixed subject matches by prefix: it names no single target. */
export function isWildcardSubject(subject: string): boolean {
  return subject.endsWith("*")
}

/** A navigable target for one watch subject, or undefined for a wildcard
 *  (`*`-suffixed) subject, which stays a broad entry. */
export function watchSubjectTarget(
  subject: string,
): { type: "url" | "session"; id: string; url?: string; label?: string } | undefined {
  if (isWildcardSubject(subject)) return undefined
  const sessionId = parseSessionSubject(subject)
  if (sessionId) return { type: "session", id: sessionId }
  const gh = /^github:([^/#\s]+)(?:\/([^#\s]+)(?:#(\d+))?)?$/.exec(subject)
  if (gh) {
    const [, owner, repo, num] = gh
    if (repo && num) return { type: "url", id: subject, url: `https://github.com/${owner}/${repo}/pull/${num}`, label: `${owner}/${repo}#${num}` }
    if (repo) return { type: "url", id: subject, url: `https://github.com/${owner}/${repo}`, label: `${owner}/${repo}` }
    return { type: "url", id: subject, url: `https://github.com/${owner}`, label: owner }
  }
  return { type: "url", id: subject }
}

/** Active sentinels that deliver to a session, as watch sources. */
export function sentinelWatchSources(sentinels: Iterable<Sentinel>): WaitingOnWatchSource[] {
  const out: WaitingOnWatchSource[] = []
  for (const s of sentinels) {
    if (s.status !== "active") continue
    const target = s.spec.target
    if (target.kind !== "session") continue
    const targets = s.spec.match
      .map(c => watchSubjectTarget(c.subject))
      .filter((t): t is NonNullable<typeof t> => t !== undefined)
    // Said outright rather than inferred from unmapped subjects, so a subject
    // dropped for another reason never adds a spurious broad entry.
    const broad = targets.length > 0 && s.spec.match.some(c => isWildcardSubject(c.subject))
    out.push({
      id: s.id,
      sessionId: target.sessionId,
      ...(Number.isFinite(s.createdTs) ? { createdAt: new Date(s.createdTs).toISOString() } : {}),
      ...(s.expiresAt ? { expiresAt: s.expiresAt } : {}),
      targets,
      ...(broad ? { broad: true } : {}),
    })
  }
  return out
}

/** Active, not finished `prompt-session` jobs, as schedule sources. An
 *  `agent:<label>` session id is the label form, same as at fire time. */
export function cronScheduleSources(jobs: Iterable<CronJob>): WaitingOnScheduleSource[] {
  const out: WaitingOnScheduleSource[] = []
  for (const j of jobs) {
    if (!j.active || j.finished) continue
    const a = j.action
    if (a.kind !== "prompt-session") continue
    const labelForm = a.sessionId?.toLowerCase().startsWith(CRON_AGENT_TARGET_PREFIX)
      ? a.sessionId.slice(CRON_AGENT_TARGET_PREFIX.length).trim()
      : undefined
    const agent = a.agent?.trim() || labelForm
    const sessionId = agent ? undefined : a.sessionId
    if (!agent && !sessionId) continue
    out.push({
      id: j.id,
      ...(j.label ? { label: j.label } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(agent ? { agent } : {}),
      createdAt: j.createdAt,
      ...(j.nextRunAt ? { nextRunAt: j.nextRunAt } : {}),
    })
  }
  return out
}
