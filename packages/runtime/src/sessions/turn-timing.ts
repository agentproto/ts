import type { UsageDetail } from "../accounts/usage.js"
import type { AgentStreamEvent } from "./stream-event.js"

type TokenTotals = Pick<UsageDetail, "reasoningTokens"> & {
  tokensOut?: number
}

/** Interpret the output counters supplied by the known reader and stream sources. */
export function turnOutputIncludesReasoning(adapter: string | undefined, readerTokensOut?: number): boolean | undefined {
  if (readerTokensOut !== undefined) {
    if (adapter === "opencode") return false
    if (adapter === "claude-code") return true
  } else if (adapter === "codex") {
    return true
  }
  return undefined
}

export function createTurnTiming(start: number, usageAtStart: TokenTotals) {
  const tokensOutAtStart = usageAtStart.tokensOut ?? 0
  const reasoningAtStart = usageAtStart.reasoningTokens ?? 0
  const pending = new Map<string | undefined, number>()
  const intervals: Array<[number, number]> = []
  const text = { first: undefined as number | undefined, last: 0, total: 0 }
  const reasoning = { ...text }
  let end: number | undefined

  function closeSpan(span: typeof text) {
    if (span.first !== undefined) span.total += span.last - span.first
    span.first = undefined
  }

  return {
    observe(event: AgentStreamEvent, now: number) {
      if (end !== undefined) return
      if (event.kind === "turn-end") {
        end = now
      } else if (event.kind === "tool-call") {
        closeSpan(text)
        closeSpan(reasoning)
        // The last enrichment marks when streamed tool arguments are ready.
        if (!event.isUpdate || pending.has(event.toolCallId)) pending.set(event.toolCallId, now)
      } else if (event.kind === "tool-result") {
        const began = pending.get(event.toolCallId)
        if (began !== undefined) intervals.push([began, now])
        pending.delete(event.toolCallId)
      } else if ((event.kind === "text-delta" || event.kind === "thought") && event.text?.trim()) {
        for (const began of pending.values()) intervals.push([began, now])
        pending.clear()
        const span = event.kind === "thought" ? reasoning : text
        closeSpan(span === text ? reasoning : text)
        span.first ??= now
        span.last = now
      }
    },
    finish(now: number) {
      const turnEnd = end ?? now
      closeSpan(text)
      closeSpan(reasoning)
      const ranges = [...intervals, ...Array.from(pending.values(), (began): [number, number] => [began, turnEnd])]
      let toolWallMs = 0
      let coveredThrough = start
      for (const [began, stopped] of ranges.sort(([a], [b]) => a - b)) {
        toolWallMs += Math.max(0, stopped - Math.max(began, coveredThrough))
        coveredThrough = Math.max(coveredThrough, stopped)
      }
      const turnWallMs = Math.max(0, turnEnd - start)
      return {
        turnWallMs,
        toolWallMs,
        genWallMs: Math.max(0, turnWallMs - toolWallMs),
        textWallMs: text.total,
        reasoningWallMs: reasoning.total,
      }
    },
    accumulate(target: UsageDetail & TokenTotals, now: number, outputIncludesReasoning?: boolean) {
      const walls = this.finish(now)
      const output = Math.max(0, (target.tokensOut ?? 0) - tokensOutAtStart)
      const reasoningDelta = (target.reasoningTokens ?? 0) - reasoningAtStart
      if (output > 0) {
        target.genWallTokens = (target.genWallTokens ?? 0) + output
        target.genWallMs = (target.genWallMs ?? 0) + walls.genWallMs
      }
      if (reasoningDelta > 0 && walls.reasoningWallMs > 0) {
        target.reasoningWallTokens = (target.reasoningWallTokens ?? 0) + reasoningDelta
        target.reasoningWallMs = (target.reasoningWallMs ?? 0) + walls.reasoningWallMs
      }
      const textTokens = outputIncludesReasoning === false ? output
        : outputIncludesReasoning === true && target.reasoningTokens !== undefined
          ? output - Math.max(0, reasoningDelta) : 0
      if (textTokens > 0 && walls.textWallMs > 0) {
        target.textWallTokens = (target.textWallTokens ?? 0) + textTokens
        target.textWallMs = (target.textWallMs ?? 0) + walls.textWallMs
      }
    },
  }
}
