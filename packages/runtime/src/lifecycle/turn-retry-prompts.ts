/**
 * Prompt wording of the turn retry: what the continuation prompt says, what a
 * retry puts back in front of the model when a turn produced nothing, and what
 * the transcript and the instruction's sender are told when the retries stop.
 * Moved verbatim out of `turn-retry.ts`, which re-exports the public names.
 */

import type { SessionDescriptor } from "../sessions/types.js"
import { classifyTurnError } from "./turn-error.js"

const MAX_ERROR_ECHO = 300

export function echo(message: string | undefined): string | undefined {
  if (!message) return undefined
  return message.length > MAX_ERROR_ECHO ? `${message.slice(0, MAX_ERROR_ECHO)}…` : message
}

/** The generic continuation prompt, for a row that does not know the
 *  instruction that died. A row that ran a plain prompt has it in
 *  `lastPrompt` and gets THAT replayed instead — see
 *  {@link turnRetryReplayTarget}. */
export function buildContinuationPrompt(error: string | undefined): string {
  return `Continue where you stopped; the previous turn failed with: ${error ?? "an unknown provider error"}`
}

/** The instruction a retry must put back in front of the model, with the
 *  identity that keeps it from being delivered twice.
 *
 *  A retry that sends "continue" after a turn produced nothing re-asks for
 *  work the instruction never asked: the caller's own prompt is what has to
 *  run. `lastPrompt.ts` is that prompt's identity, and it is stable across a
 *  replay (the registry keeps it while the text is unchanged), so
 *  `enqueuePrompt`'s 24-hour dedupe answers `duplicate` instead of handing the
 *  session a second copy of an instruction it already received. */
export function turnRetryReplayTarget(
  desc: Pick<SessionDescriptor, "lastPrompt">,
): { text: string; dedupeKey: string } | undefined {
  const prompt = desc.lastPrompt
  if (prompt === undefined || prompt.text.trim() === "") return undefined
  return { text: prompt.text, dedupeKey: `turn-retry:${prompt.ts}` }
}

/** The `[warning] empty turn` line the registry writes when a turn produced
 *  no assistant text and no tool call. The model-id hint only fits a turn
 *  that ended with no error: when the provider failed the turn, the line
 *  names that error instead (and says so when it is a transient one). */
export function emptyTurnWarningLine(opts: { costUsd?: number; errorMessage?: string }): string {
  const cost = opts.costUsd !== undefined ? `$${opts.costUsd}` : "unknown"
  let cause: string
  if (opts.errorMessage === undefined) {
    cause =
      `Likely an invalid model id or a provider that returned nothing; ` +
      `verify the model slug (agentproto models <adapter>).`
  } else {
    const errorClass = classifyTurnError(opts.errorMessage)
    const transient = errorClass === "rate-limit" || errorClass === "upstream-5xx" || errorClass === "no-output-stall"
    cause = transient
      ? `The provider refused the turn with a transient error (${errorClass}): ${echo(opts.errorMessage)}`
      : `The provider failed the turn: ${echo(opts.errorMessage)}`
  }
  return `\x1b[33m[warning] empty turn — no assistant output, no tool call, cost ${cost}. ${cause}\x1b[0m`
}

/** The `[turn-retry]` give-up notice, shared by every path that stops for
 *  good. `migrations` is passed when the `migrate` action was in play — the
 *  plain `exhausted` decision (retry budget spent, no migration involved)
 *  leaves it out, so its wording is unchanged. */
export function turnRetryGaveUpNotice(opts: {
  attempts: number
  errorClass: string
  migrations?: number
}): string {
  const migrations =
    opts.migrations === undefined ? "" : ` and ${opts.migrations} migration${opts.migrations === 1 ? "" : "s"}`
  return (
    `[turn-retry] gave up after ${opts.attempts} consecutive retries${migrations}` +
    ` (${opts.errorClass}) — leaving the session idle`
  )
}

/** What the instruction's SENDER is told when the retries are over: the turn
 *  it was told `delivered` for produced nothing and nothing will re-run it.
 *  Names the session, the spent budget, the failure class and the instruction
 *  itself (trimmed), so the sender can decide to re-send without reading the
 *  transcript. Sent as a typed `notice` through the registry's own message
 *  channel; a human sender has no inbox and keeps the transcript line. */
export function turnRetryGaveUpSenderNotice(opts: {
  sessionId: string
  attempts: number
  errorClass: string
  instruction?: string
}): string {
  const preview =
    opts.instruction === undefined
      ? undefined
      : opts.instruction.replace(/\s+/g, " ").trim().slice(0, 160)
  return (
    `[turn-retry] session ${opts.sessionId} gave up after ${opts.attempts} retries ` +
    `(${opts.errorClass}): the turn was accepted but never answered, and nothing will ` +
    `re-run it.` +
    (preview ? ` The unanswered instruction was: "${preview}${opts.instruction!.length > 160 ? "…" : ""}".` : "") +
    " Re-send it with agent_prompt if you still want it run."
  )
}
