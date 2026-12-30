/**
 * A permission parked the way the daemon really parks one: a session that holds its permission requests surfaces
 * an `agent-prompt`, and the prompt lands in the pending inbox. The scripted driver records how the held prompt was
 * answered, so a test reads the outcome the harness would have seen. `requestId` is the driver's own id; the daemon's is `pending.id`.
 */

import type { AgentSessionLike, SessionsRegistry } from "../../sessions/sessions.js"
import type { PendingPermission } from "../../sessions/types.js"

export const ALLOW_ONCE_REJECT_ONCE = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
]

/** What the harness saw: the option it was handed, or the cancellation. */
export type HeldOutcome =
  | { decision: "approve" | "deny"; optionId: string }
  | { decision: "cancelled"; reason: "session-ended" }

let counter = 0

export async function parkHeld(
  registry: SessionsRegistry,
  input: { toolName: string; text?: string; rawInput?: unknown; cwd: string; options?: ReadonlyArray<{ optionId: string; name: string; kind?: string }>; label?: string; harness?: string; requestId?: string; promptExtra?: Record<string, unknown> },
): Promise<{ pending: PendingPermission; outcome: Promise<HeldOutcome>; sessionId: string }> {
  const options = input.options ?? ALLOW_ONCE_REJECT_ONCE
  const requestId = input.requestId ?? `held-${++counter}`
  let settle!: (o: HeldOutcome) => void
  let answered = false
  const outcome = new Promise<HeldOutcome>(r => { settle = o => { answered = true; r(o) } })
  let release: (() => void) | undefined
  const session: AgentSessionLike = {
    sessionId: `acp-${requestId}`,
    pid: 4242,
    async *send() {
      yield { kind: "agent-prompt", toolCallId: requestId, toolName: input.toolName, resolvedToolName: input.toolName, text: input.text ?? `Allow "${input.toolName}"?`, options, ...(input.promptExtra ?? {}), ...(input.rawInput !== undefined ? { rawInput: input.rawInput } : {}) }
      await new Promise<void>(r => { release = r })
      yield { kind: "turn-end", reason: "completed" }
    },
    respondPermission(id, resolution) {
      if (id !== requestId) return false // a driver knows its own ids only
      if ("cancelled" in resolution) settle({ decision: "cancelled", reason: "session-ended" })
      else if (!("optionId" in resolution)) return false // an answer to a question with fields: not a permission option
      else settle({ decision: options.find(o => o.optionId === resolution.optionId)?.kind?.startsWith("allow") ? "approve" : "deny", optionId: resolution.optionId })
      release?.()
      return true
    },
    async cancel() {},
    async close() { release?.() },
  }
  const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: input.cwd, agentSession: session, adapterSlug: "claude-code", ...(input.harness ? { harness: input.harness } : {}), permissionHold: true, ...(input.label ? { label: input.label } : {}) })
  void registry.sendPrompt(desc.id, "go").catch(() => {})
  for (let i = 0; i < 400; i++) {
    const pending = registry.listPendingPermissions({ sessionId: desc.id })[0]
    if (pending) return { pending, outcome, sessionId: desc.id }
    // A rule that answers the prompt itself leaves nothing parked: the harness already has its answer.
    if (answered) return { pending: { id: requestId, sessionId: desc.id, toolCallId: requestId } as PendingPermission, outcome, sessionId: desc.id }
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("the held permission never parked")
}
