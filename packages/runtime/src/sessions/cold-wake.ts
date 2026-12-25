/**
 * Cold-wake guard (`contextContinuity.coldWakeGuard`).
 *
 * A prompt reaching an idle session whose context is large and whose
 * provider prompt cache has gone cold would replay the whole history at full
 * price. With `mode: "auto"` the session is checkpointed and continued fresh
 * first, and the caller delivers the prompt to the continuation.
 *
 * The guard only decides WHERE a prompt runs. When the continuation is
 * refused (the rapid-continuation cap included), the session stays alive, the
 * prompt runs on it, and the guard stops trying on that session: a refused
 * session would otherwise retry (and log the same refusal) on every prompt.
 * A refusal is written to the session's transcript; the parent is not
 * notified, because nothing is blocked: the session keeps working as it would
 * without the guard.
 *
 * Opt-in per prompt: only a prompt whose caller passes `coldWakeGuard: true`
 * is ever redirected. The daemon sets it on the HTTP prompt route
 * (`POST /sessions/:id/prompt`, both arms) and nowhere else: an outside
 * caller of that route follows the old session's `continuedTo` itself, while
 * every in-daemon caller (`agent_prompt`, workflows, cron, supervisors,
 * conversation seats, reviewers, the chat route whose stream is bound to the
 * id...) keeps state bound to the session id and would be stranded by a move.
 * Typed envelopes and non-string prompts (content blocks) are never guarded.
 */

import { resolveColdWakeGuard, type ContextContinuityColdWakeGuard } from "../lifecycle/context-continuity.js"

/** The descriptor fields the guard reads. */
export interface ColdWakeSession {
  desc: {
    id: string
    kind: string
    status: string
    contextContinuity?: { coldWakeGuard?: ContextContinuityColdWakeGuard }
    lastTurnEndedAt?: string
    lastActivityAt?: string
  }
}

export interface ColdWakeGuardDeps<RT extends ColdWakeSession> {
  /** Clock (ms since epoch) idleness is measured with. */
  nowMs: () => number
  /** True when the session is mid-turn, holds its prompts, or is already being rescued. */
  isBusy: (rt: RT) => boolean
  /** Current context use in percent, `null` when unknown. */
  contextPct: (rt: RT) => number | null
  /** True for a prompt that must run on the session as it is (a compaction
   *  prompt, a handoff prompt, the answer to a parked question). */
  keepsSession: (rt: RT, message: string, source: string | undefined) => boolean
  /** Transcript note on the session. */
  log: (rt: RT, line: string) => void
  /** Checkpoint and continue fresh. Resolves to the continuation id, or
   *  `undefined` when refused; a refusal leaves the session alive. */
  continueFresh: (rt: RT) => Promise<string | undefined>
}

export interface ColdWakeGuard<RT extends ColdWakeSession> {
  /** Continue `rt` fresh when the prompt would wake it cold. Only called for
   *  a prompt that opted in (see the module doc). Resolves to the
   *  continuation id; `undefined` = the prompt stays on `rt`. */
  maybeContinue(rt: RT, message: unknown, source: string | undefined): Promise<string | undefined>
}

export function createColdWakeGuard<RT extends ColdWakeSession>(deps: ColdWakeGuardDeps<RT>): ColdWakeGuard<RT> {
  /** Sessions whose continuation was refused: never retried by the guard. */
  const refused = new Set<string>()
  return {
    async maybeContinue(rt, message, source) {
      const guard = resolveColdWakeGuard(rt.desc.contextContinuity)
      if (guard.mode !== "auto" || refused.has(rt.desc.id)) return undefined
      if (rt.desc.kind !== "agent-cli" || rt.desc.status !== "running") return undefined
      if (typeof message !== "string" || deps.isBusy(rt)) return undefined
      const lastTurn = Date.parse(rt.desc.lastTurnEndedAt ?? rt.desc.lastActivityAt ?? "")
      if (!Number.isFinite(lastTurn)) return undefined
      const idleMs = deps.nowMs() - lastTurn
      if (idleMs <= guard.idleMinutes * 60_000) return undefined
      const pct = deps.contextPct(rt)
      if (pct === null || !Number.isFinite(pct) || pct < guard.atPct) return undefined
      if (deps.keepsSession(rt, message, source)) return undefined
      deps.log(
        rt,
        `[context] cold wake: idle ${Math.round(idleMs / 60_000)} min at ${pct}% context; trying to continue fresh before delivering the prompt`,
      )
      const continuedTo = await deps.continueFresh(rt)
      if (continuedTo) return continuedTo
      refused.add(rt.desc.id)
      deps.log(rt, "[context] cold wake: continuation refused; the prompt runs on this session, and the guard stays off for it")
      return undefined
    },
  }
}
