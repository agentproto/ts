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
 * Out of scope, by design:
 * - Typed envelopes (`message_send`) and non-string prompts (content-block
 *   arrays): an envelope carries a sender trace and an inbox copy bound to the
 *   recipient id, and a content block may not be text at all. Both run on the
 *   session as it is.
 * - Every automated prompt source (`isAutomatedPromptSource`: workflows,
 *   cron, supervisor policies, `agent_prompt` and other session senders,
 *   daemon wake-ups, tool jobs...) and the runtime's own prompts
 *   (`runtime:*`). Those callers keep state bound to the session id (a
 *   workflow run's turn-end wait and release, an MCP task, a supervisor's
 *   fan-in set), so moving the prompt to another session would strand it.
 *   The guarded prompts are the ones from outside the daemon: the HTTP
 *   prompt route (no source), the chat route (`http:chat`), channels; their
 *   callers follow `continuedTo` themselves.
 */

/** True for a prompt source the guard may redirect (see the module doc). */
export function isColdWakeGuardableSource(source: string | undefined): boolean {
  return !isAutomatedPromptSource(source) && !source?.startsWith("runtime:")
}

import { isAutomatedPromptSource } from "../automation/session-retirement.js"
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
  /** Continue `rt` fresh when the prompt would wake it cold. Resolves to the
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
      // Only a prompt from outside the daemon is guarded (see the module doc).
      if (!isColdWakeGuardableSource(source)) return undefined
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
