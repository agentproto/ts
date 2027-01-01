/**
 * Target resolution and delivery for a `prompt-session` cron action: a session
 * id, or an agent label (the action's `agent` field or the `agent:<label>`
 * spelling in `sessionId`) resolved at FIRE time, with the restart/resume path
 * for a dead target. Split out of `automation/cron-scheduler.ts` (whose size is
 * capped by the runtime freeze); the scheduler injects what it needs.
 */

import type { SessionDescriptor, SessionsRegistry } from "../sessions/contract.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"
import { restartAgentSession, type RestartAgentSessionOptions } from "../lifecycle/restart-core.js"
import { cronRestartOptions } from "../automation/cron-restart-options.js"
import { isRetired } from "../automation/session-retirement.js"
import { appOfJob } from "../apps/session-refusals/cron.js"
import { agentIdentityOf } from "../agent-identity.js"
import {
  isLiveTarget as isLive,
  liveHoldersOf,
  namedAgentOf,
  resolveTargetSuccessor,
} from "./named-target.js"
import { CRON_AGENT_TARGET_PREFIX, type CronAction } from "../automation/cron-action.js"
import type { CronJob } from "../automation/cron-scheduler.js"

export type PromptSessionAction = Extract<CronAction, { kind: "prompt-session" }>

export interface PromptSessionTargetDeps {
  registry: SessionsRegistry
  resolveAgentAdapter?: AgentAdapterResolver
  resolveSandboxProvider?: RestartAgentSessionOptions["resolveSandboxProvider"]
  daemonMcpUrl?: string
  /** Revives a dead target. Defaults to `restartAgentSession`; tests inject a fake. */
  restartSession?: typeof restartAgentSession
}

export type LabelTarget =
  | { kind: "live"; desc: SessionDescriptor }
  | { kind: "successor"; desc: SessionDescriptor; from: SessionDescriptor }
  | { kind: "restart"; desc: SessionDescriptor }
  | { kind: "resume"; desc: SessionDescriptor }

export interface PromptSessionRunResult {
  ok: boolean
  summary: string
  sessionId?: string
  observe?: boolean
}

/** The agent label a `prompt-session` action targets: its `agent` field, or the
 *  `agent:<label>` spelling in `sessionId` (a hand-edited cron-jobs.json, say). */
export function promptSessionLabel(action: PromptSessionAction): string | undefined {
  return (
    action.agent ??
    (action.sessionId && action.sessionId.toLowerCase().startsWith(CRON_AGENT_TARGET_PREFIX)
      ? action.sessionId.slice(CRON_AGENT_TARGET_PREFIX.length).trim()
      : undefined)
  )
}

/**
 * True when a session carries the given agent label. The mutable spawn
 * `label` (the field the registry's own dedupe-by-label check keys on) and
 * the daemon-stamped immutable `operatorLabel` both count — the operator's
 * handle for an agent is either of them. Exact match, case-insensitive.
 */
const labelMatches = (desc: SessionDescriptor, want: string): boolean => {
  const w = want.trim().toLowerCase()
  if (!w) return false
  const label = desc.label?.trim().toLowerCase()
  const operator = desc.operatorLabel?.trim().toLowerCase()
  return label === w || operator === w
}

/** Newest first — the registry's own "most recently started" ordering. */
const byStartedDesc = (a: SessionDescriptor, b: SessionDescriptor): number =>
  (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.id.localeCompare(a.id)

/** Why a target that was stopped, archived or replaced is left alone, and what
 *  to do about it. A cron never wakes such a session by itself. */
const retiredTargetMessage = (desc: SessionDescriptor, successorId?: string): string => {
  const why = successorId
    ? `continued as '${successorId}', which is not alive`
    : (desc.endedReason ?? (desc.archived ? "archived" : "retired"))
  return (
    `session '${desc.id}' is retired (${why}) and was not revived: a cron job never wakes a session ` +
    `that was stopped, archived or replaced. Restart it with session_restart '${successorId ?? desc.id}', ` +
    "or point the job at another session with cron_update"
  )
}

export function createPromptSessionTarget(deps: PromptSessionTargetDeps) {
  const { registry, resolveAgentAdapter, resolveSandboxProvider, daemonMcpUrl } = deps
  const restartSession = deps.restartSession ?? restartAgentSession

  /** Every session (archived ones included) carrying the given label. */
  const sessionsWithLabel = (label: string): SessionDescriptor[] => {
    if (typeof registry.list !== "function") return []
    const all = registry.list({ includeArchived: true })
    return all.filter(d => labelMatches(d, label)).sort(byStartedDesc)
  }

  const successorOf = (id: string): string | undefined => resolveTargetSuccessor(registry, id)

  /**
   * Resolve an agent label to the session the job should prompt, at FIRE
   * time:
   *
   *   1. the newest LIVE session with that label (a relaunched agent keeps
   *      its label and gets a new id — this is what makes the job survive
   *      the relaunch);
   *   2. otherwise, a retired session's live successor (the successor chain
   *      the id path already follows);
   *   3. otherwise, the NEWEST session with that label when it ended without
   *      being retired: a dead process goes through the same restart path the
   *      id path uses, a row with no pid is resumed in place by the prompt.
   *      An older one is never revived instead of a newest that was stopped
   *      on purpose;
   *   4. otherwise the tick fails, naming the label and the reason.
   *
   * With `from` (a label recorded in place of a session id) only sessions
   * holding that AGENT IDENTITY count, the session `from` leads to wins, and
   * two unrelated live holders fail the tick instead of picking one.
   */
  const resolveLabelTarget = (label: string, jobId: string, from?: string): LabelTarget => {
    const w = label.trim().toLowerCase()
    const candidates = sessionsWithLabel(label).filter(d => from === undefined || agentIdentityOf(d) === w)
    if (from !== undefined) {
      const heirId = successorOf(from) ?? from
      const heir = registry.get(heirId)
      if (isLive(heir) && heir.processAlive !== false) return { kind: "live", desc: heir }
      const holders = liveHoldersOf(registry, label)
      if (holders.length > 1) {
        throw new Error(
          `cron job '${jobId}': ${holders.length} live sessions hold agent label '${label}' ` +
            `(${holders.map(d => d.id).join(", ")}): none was prompted. Point the job at one with cron_update`,
        )
      }
    }
    const live = candidates.find(d => isLive(d))
    if (live) return { kind: "live", desc: live }

    for (const d of candidates) {
      if (!isRetired(d)) continue
      const successorId = successorOf(d.id)
      const successor = successorId ? registry.get(successorId) : undefined
      if (isLive(successor)) {
        return { kind: "successor", desc: successor, from: d }
      }
    }

    const newest = candidates[0]
    if (newest && !isRetired(newest)) {
      if (newest.processAlive === false) return { kind: "restart", desc: newest }
      if (newest.kind === "agent-cli") return { kind: "resume", desc: newest }
    }

    throw new Error(
      `cron job '${jobId}': no session matches agent label '${label}'` +
        (!newest
          ? " (no session carries that label)"
          : ` (${candidates.length} session(s) carry it, none alive)` +
            (isRetired(newest)
              ? `: ${retiredTargetMessage(newest, successorOf(newest.id))}`
              : "")),
    )
  }

  /**
   * A tick that lands on a session that is mid-turn is parked in that
   * session's prompt queue and delivered when the turn ends, instead of
   * being dropped. A job holds ONE waiting prompt per session: while it
   * waits, later ticks refresh it in place (coalesce key = the job id), so a
   * long turn never ends on a pile of identical prompts. Once it is delivered
   * the next tick queues again. Returns the run summary.
   */
  const queueBusyTick = async (job: CronJob, sessionId: string, prompt: string): Promise<string> => {
    const coalesceKey = `cron:${job.id}`
    const waiting = registry.get(sessionId)?.promptQueue?.find(p => p.coalesceKey === coalesceKey)?.id
    const res = await registry.enqueuePrompt(sessionId, prompt, {
      queue: true,
      source: "cron",
      origin: job.id,
      coalesceKey,
    })
    if (res.queued) {
      const already = waiting !== undefined && res.queueId === waiting
      return `session ${sessionId} busy (mid-turn), tick ${already ? "already " : ""}queued`
    }
    return `re-prompted session ${sessionId}`
  }

  /**
   * Sends the prompt, but when two ticks target the same session within the
   * same few milliseconds the busy flag the caller read can be stale: the
   * first tick has already started its turn while the flag is not yet set.
   * `sendPrompt` then refuses with a "mid-turn" error. That is the same
   * situation as a busy session, so park the tick in the queue instead of
   * failing the job. Returns the queued summary, or undefined when the
   * prompt was sent directly.
   */
  const sendPromptOrQueue = async (
    job: CronJob,
    sessionId: string,
    prompt: string,
  ): Promise<string | undefined> => {
    try {
      await registry.sendPrompt(sessionId, prompt, { source: "cron" })
      return undefined
    } catch (err) {
      if (err instanceof Error && /is mid-turn/.test(err.message)) {
        return await queueBusyTick(job, sessionId, prompt)
      }
      throw err
    }
  }

  /** Fire a `prompt-session` action: resolve its target and prompt it. A
   *  session-id target that was revived or followed to a successor is
   *  re-pointed in place (`action.sessionId`). */
  const run = async (job: CronJob, action: PromptSessionAction): Promise<PromptSessionRunResult> => {
    // ── Agent-label target (`agent:<label>`) ──────────────────────
    // Resolved at FIRE time, so the job survives the target session
    // being relaunched under a new id: the label rides along, the id
    // does not.
    const label = promptSessionLabel(action)
    if (label) {
      const target = resolveLabelTarget(label, job.id, action.fromSessionId)
      if (target.kind === "restart") {
        // Same restart path the id path uses for a dead process: the
        // agent is revived (agent-cli resume, never a PTY-native one —
        // the job needs `sendPrompt` on the result) and re-prompted.
        if (!resolveAgentAdapter) {
          throw new Error(
            `cron job '${job.id}': agent label '${label}' resolves to session ` +
              `'${target.desc.id}', which is not alive, and agent restart is not ` +
              "enabled (no resolveAgentAdapter)",
          )
        }
        const restarted = await restartSession(
          registry,
          resolveAgentAdapter,
          target.desc,
          cronRestartOptions(resolveSandboxProvider, daemonMcpUrl),
        )
        await registry.sendPrompt(restarted.desc.id, action.prompt, { source: "cron" })
        return {
          ok: true,
          sessionId: restarted.desc.id,
          // A re-prompt is not a spawned session's first turn — don't
          // hand it to the turn observer.
          observe: false,
          summary:
            `agent label '${label}' → session '${target.desc.id}' was gone — ` +
            `resumed as '${restarted.desc.id}' ` +
            `(${restarted.resumeVia || "fresh spawn, no continuity"}) and re-prompted`,
        }
      }
      if (target.desc.busy) {
        const queued = await queueBusyTick(job, target.desc.id, action.prompt)
        return {
          ok: true,
          sessionId: target.desc.id,
          observe: false,
          summary: `agent label '${label}' → ${queued}`,
        }
      }
      const queuedLate = await sendPromptOrQueue(job, target.desc.id, action.prompt)
      if (queuedLate) {
        return {
          ok: true,
          sessionId: target.desc.id,
          observe: false,
          summary: `agent label '${label}' → ${queuedLate}`,
        }
      }
      return {
        ok: true,
        sessionId: target.desc.id,
        observe: false,
        summary:
          target.kind === "successor"
            ? `agent label '${label}' → session '${target.from.id}' is retired — ` +
                `re-prompted its successor '${target.desc.id}'`
            : `agent label '${label}' → re-prompted session ${target.desc.id}`,
      }
    }

    // ── Session-id target ────────────────────────────────────────
    const desc = registry.get(action.sessionId!)
    // An older job naming the id of a named agent whose session is gone: when
    // no successor of that id is alive, the job takes the agent's name.
    if (desc && (!isLive(desc) || desc.processAlive === false) && !appOfJob(job, registry)) {
      const heirId = successorOf(desc.id)
      const name = heirId && isLive(registry.get(heirId)) ? undefined : namedAgentOf(registry, desc)
      if (name && liveHoldersOf(registry, name).length > 0) {
        const byName: PromptSessionAction = { kind: "prompt-session", agent: name, fromSessionId: desc.id, prompt: action.prompt }
        const result = await run(job, byName)
        job.action = byName
        return result
      }
    }
    if (!desc) {
      throw new Error(
        `cron job '${job.id}': session '${action.sessionId}' not found`,
      )
    }
    const dead = desc.status !== "running" && desc.status !== "starting"
    const successorId = dead ? successorOf(desc.id) : undefined
    if (dead && (successorId !== undefined || isRetired(desc))) {
      // A gone session with a successor is never revived: follow it when it is
      // alive. A retired one without is never revived either: fail the tick.
      const successor = successorId ? registry.get(successorId) : undefined
      if (
        successorId &&
        successor &&
        (successor.status === "running" || successor.status === "starting")
      ) {
        action.sessionId = successorId
        const queued = await sendPromptOrQueue(job, successorId, action.prompt)
        return {
          ok: true,
          summary: `session '${desc.id}' is retired — ${queued ?? `re-prompted its successor '${successorId}'`}`,
        }
      }
      if (isRetired(desc)) throw new Error(`cron job '${job.id}': ${retiredTargetMessage(desc, successorId)}`)
    }
    if (desc.processAlive === false) {
      if (!resolveAgentAdapter) {
        throw new Error(
          `cron job '${job.id}': session '${action.sessionId}' is not alive and agent ` +
            "restart is not enabled (no resolveAgentAdapter)",
        )
      }
      const restarted = await restartSession(
        registry,
        resolveAgentAdapter,
        desc,
        // A cron `prompt-session` job needs `sendPrompt` on the
        // result, which only an agent-cli session has — never let
        // decideRestartStrategy hand back a PTY-native resume (e.g.
        // claude-code's `claude --resume`) here.
        cronRestartOptions(resolveSandboxProvider, daemonMcpUrl),
      )
      action.sessionId = restarted.desc.id
      await registry.sendPrompt(restarted.desc.id, action.prompt, { source: "cron" })
      return {
        ok: true,
        summary:
          `session '${desc.id}' was gone — resumed as '${restarted.desc.id}' ` +
          `(${restarted.resumeVia || "fresh spawn, no continuity"}) and re-prompted`,
      }
    }
    if (desc.busy) {
      return {
        ok: true,
        summary: await queueBusyTick(job, action.sessionId!, action.prompt),
      }
    }
    // Same underlying call as the agent_prompt MCP tool / POST
    // /sessions/:id/prompt — re-prompts the existing session in place
    // rather than spawning a new one.
    const queuedLate = await sendPromptOrQueue(job, action.sessionId!, action.prompt)
    if (queuedLate) return { ok: true, summary: queuedLate }
    return {
      ok: true,
      summary: `re-prompted session ${action.sessionId}`,
    }
  }

  /** The session a `prompt-session` job would prompt right now, without
   *  reviving anything: undefined for another kind, a dead label target, or
   *  an unknown label. */
  const promptTargetSessionId = (job: CronJob): string | undefined => {
    const action = job.action
    if (action.kind !== "prompt-session") return undefined
    const label = promptSessionLabel(action)
    if (!label) return action.sessionId
    try {
      const target = resolveLabelTarget(label, job.id, action.fromSessionId)
      return target.kind === "restart" || target.kind === "resume" ? undefined : target.desc.id
    } catch {
      return undefined
    }
  }

  /** The newest live session carrying `label` (or a live successor of a
   *  retired one); nothing is restarted or resumed. */
  const liveSessionIdForLabel = (label: string): string | undefined => {
    try {
      const target = resolveLabelTarget(label, "notifyTo")
      return target.kind === "restart" || target.kind === "resume" ? undefined : target.desc.id
    } catch {
      return undefined
    }
  }

  return { resolveLabelTarget, run, promptTargetSessionId, liveSessionIdForLabel }
}
