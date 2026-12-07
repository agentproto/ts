import type { JuryRequest, JurorCall, JurorPort, JurorReply } from "../types.js"

export const SUBJECT_TEXT = "The cat sat on the mat. Water boils at 90 degrees at sea level."

export const criteria = [
  { id: "accuracy", label: "Accuracy", scale: { min: 0, max: 5, step: 1 }, evidence: "quote" as const },
  { id: "clarity", label: "Clarity", scale: { min: 0, max: 5, step: 1 }, evidence: "none" as const },
]

export function makeRequest(
  jurorIds: string[],
  protocol: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
): JuryRequest {
  return {
    subject: {
      title: "Sample",
      parts: [{ id: "p1", kind: "text", text: SUBJECT_TEXT }],
      sensitivity: "public",
    },
    criteria,
    jurors: jurorIds.map((id) => ({ id, exposure: "local" as const })),
    protocol: protocol as never,
    ...extra,
  } as JuryRequest
}

export function ballotText(scores: Record<string, number>, reason = "because", quote = "The cat sat on the mat."): string {
  return JSON.stringify({
    scores: Object.entries(scores).map(([criterion, score]) => ({
      criterion,
      score,
      reason: criterion === "accuracy" ? `${reason}` : reason,
      ...(criterion === "accuracy" ? { quotes: [quote] } : {}),
    })),
  })
}

/** Criteria ids listed as open in a reveal prompt. */
export function openIds(prompt: string): string[] {
  return [...prompt.matchAll(/^([a-z]+) \(/gm)].map((m) => m[1] as string)
}

export type Move = { action: "keep" | "revise"; score: number; argument?: string; replyTo?: string }

export function debateText(prompt: string, decide: (cid: string) => Move): string {
  return JSON.stringify({ responses: openIds(prompt).map((criterion) => ({ criterion, ...decide(criterion) })) })
}

export type Script = (call: JurorCall) => string | JurorReply | Promise<string | JurorReply>

export function fakePort(scripts: Record<string, Script>): JurorPort & { calls: JurorCall[] } {
  const calls: JurorCall[] = []
  return {
    calls,
    async call(call) {
      calls.push(call)
      const script = scripts[call.jurorId]
      if (!script) return { ok: false, class: "spawn", message: "no script" }
      const out = await script(call)
      return typeof out === "string" ? { ok: true, text: out } : out
    },
  }
}
