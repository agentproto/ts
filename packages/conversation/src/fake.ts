import type { ParticipantCall, ParticipantCost, ParticipantPort, ParticipantReply } from "./turns.js"
import type { DropClass } from "./types.js"

export type FakeStep =
  | string
  | { readonly text: string; readonly cost?: ParticipantCost; readonly sessionId?: string }
  | { readonly fail: DropClass; readonly message?: string }
  | { readonly hang: true }

export type FakeScript = Readonly<Record<string, readonly FakeStep[] | ((call: ParticipantCall) => FakeStep)>>

export interface FakeParticipant extends ParticipantPort {
  /** Every call received, in order (what a real participant would have been sent). */
  readonly calls: readonly ParticipantCall[]
}

/**
 * A scripted participant port for tests: each participant id has a list of
 * steps (one per call, a retry counts as a call) or a function. Past the end of
 * a list the participant answers nothing (`empty`).
 */
export function createFakeParticipant(script: FakeScript): FakeParticipant {
  const calls: ParticipantCall[] = []
  const used = new Map<string, number>()
  return {
    calls,
    call(call): Promise<ParticipantReply> {
      calls.push(call)
      const entry = script[call.participantId]
      const n = used.get(call.participantId) ?? 0
      used.set(call.participantId, n + 1)
      const step: FakeStep | undefined = typeof entry === "function" ? entry(call) : entry?.[n]
      if (step === undefined) return Promise.resolve({ ok: false, class: "empty" })
      if (typeof step === "string") return Promise.resolve({ ok: true, text: step })
      if ("hang" in step) return new Promise(() => {})
      if ("fail" in step) {
        return Promise.resolve({ ok: false, class: step.fail, ...(step.message ? { message: step.message } : {}) })
      }
      return Promise.resolve({
        ok: true,
        text: step.text,
        ...(step.cost ? { cost: step.cost } : {}),
        ...(step.sessionId ? { sessionId: step.sessionId } : {}),
      })
    },
  }
}
