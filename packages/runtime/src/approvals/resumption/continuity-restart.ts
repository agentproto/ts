/**
 * Revive a stopped conversation so that an approval's answer can be written to it, and only when the
 * conversation itself comes back.
 *
 * The routing restart (`makeRestartForRouting`) may fall back to a blank session that wears the old
 * row's id chain: fine for a sentinel digest, wrong here, where the answer would land in a
 * conversation that never asked. This revival proves continuity or refuses:
 *
 *  - before anything is launched, it refuses a row whose conversation cannot be loaded again
 *    (no stored conversation id, an adapter that cannot restore it, or no native conversation home);
 *  - after the launch, it accepts the same row running again (`in-place`), or a new row the adapter
 *    resumed from the stored conversation, and refuses a blank fallback (`resumeFallback`).
 *
 * A deliberate end, an archived row and an external row are never revived.
 */

import { isRetired } from "../../automation/session-retirement.js"
import { hasRevivableEnd } from "./revivable.js"
import { hasNativeConversation, restoresConversation } from "../../lifecycle/resume-strategies.js"
import { ContinuityLostError } from "./continuity-error.js"
import { restartPreferInPlace } from "../../lifecycle/restart-core.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import type { SessionsRegistry } from "../../sessions/contract.js"

export type ContinuityRestartDeps = {
  sessions: SessionsRegistry
  resolveAgentAdapter: AgentAdapterResolver | undefined
  daemonMcpUrl?: string
}

/** Why a conversation cannot be revived with its history, or undefined when it can. Reads the row only. */
export function continuityRefusal(
  desc: ReturnType<SessionsRegistry["get"]>,
): string | undefined {
  if (!desc) return "the session is gone"
  if (desc.kind === "external") return "an external session has no process the daemon can restart"
  if (isRetired(desc)) return "the session is retired"
  if (!hasRevivableEnd(desc)) return `the session was stopped for a limit or a policy (${desc.endedReason})`
  // In place or under a new id, the conversation must be loadable again. An in-place resume of an adapter that
  // cannot restore it (`resumable: false`, a provider home that is gone) starts blank under the old id and
  // announces it itself ("resumed WITHOUT prior context"): same id is not proof of the conversation.
  if (!desc.adapterSessionId) return "no stored conversation to load"
  if (!restoresConversation(desc) || !hasNativeConversation(desc)) return "the adapter cannot load this conversation again"
  return undefined
}

/** Restart `id` and return the id that now runs the SAME conversation; throws when continuity cannot be shown. */
export async function reviveWithContinuity(deps: ContinuityRestartDeps, id: string): Promise<string> {
  const prev = deps.sessions.get(id)
  const refusal = continuityRefusal(prev)
  if (refusal !== undefined || !prev) throw new ContinuityLostError(`session ${id} not revived: ${refusal}`)
  if (!deps.resolveAgentAdapter) throw new ContinuityLostError(`session ${id} not revived: agent restart is not enabled`)
  const restarted = await restartPreferInPlace(deps.sessions, deps.resolveAgentAdapter, prev, {
    forceAgentResume: true,
    allowDeliberateEnd: false,
    ...(deps.daemonMcpUrl ? { daemonMcpUrl: deps.daemonMcpUrl } : {}),
  })
  if (!restarted.sameId && restarted.resumeFallback) {
    throw new ContinuityLostError(`session ${id} restarted as ${restarted.desc.id} without its conversation; nothing sent to it`, true)
  }
  // The row is checked before the launch; this is the same fact read once more on what came back. An adapter
  // that cannot load the conversation starts blank under the old id, which `sameId` alone does not show.
  if (!restoresConversation(restarted.desc)) {
    throw new ContinuityLostError(`session ${id} restarted without its conversation; nothing sent to it`, true)
  }
  return restarted.desc.id
}
