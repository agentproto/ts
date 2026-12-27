/**
 * The text form of `agentproto sessions speed <id-or-name>`: one session's
 * measured throughput — tokens per second generated, how much of the turn
 * went into generating rather than running tools or waiting, and the volumes
 * those rates were measured over.
 *
 * A pure formatter over the daemon's `GET /sessions/:id/usage` payload. The
 * rates themselves are derived once, in the runtime (`projectSessionSpeed`),
 * so this module can never disagree with `session_usage` or `sessions show`:
 * the `speed:` line is literally the same renderer `sessions show` prints.
 */
import type { SessionSpeed } from "@agentproto/runtime"
import { formatDuration } from "../../util/duration.js"
import { describeSessionSpeed } from "../_daemon-helpers.js"

/** The slice of the usage payload the report reads — everything here is
 *  optional, because a session reports only what it measured. */
export interface SpeedUsagePayload {
  sessionId?: string
  model?: string
  tokensOut?: number
  reasoningTokens?: number
  turns?: number
  toolCalls?: number
  /** Wall time spent inside turns, cumulative. */
  durationMs?: number
  speed?: SessionSpeed
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

function present(parts: readonly (string | undefined)[]): string[] {
  return parts.filter((p): p is string => p !== undefined && p !== "")
}

/**
 * Render the report. Never zero-fills: a category the daemon did not measure
 * is left out of the line it belongs to, and `describeSessionSpeed` reads
 * `n.d.` for a rate that could not be derived — a session that spent no wall
 * time in reasoning is not a session that reasoned at 0 tok/s.
 */
export function formatSpeedReport(id: string, usage: SpeedUsagePayload): string {
  const speed = usage.speed
  const lines = [`${usage.sessionId ?? id}${usage.model ? `  ${usage.model}` : ""}`]
  lines.push(`  speed:    ${describeSessionSpeed(speed)}`)

  const walls = present([
    speed?.genWallMs !== undefined ? `${formatDuration(speed.genWallMs)} generating` : undefined,
    speed?.textWallMs !== undefined ? `${formatDuration(speed.textWallMs)} in text` : undefined,
    speed?.reasoningWallMs !== undefined
      ? `${formatDuration(speed.reasoningWallMs)} in reasoning`
      : undefined,
  ])
  if (walls.length > 0) lines.push(`  walls:    ${walls.join(" · ")}`)

  const tokensOut = num(usage.tokensOut)
  const reasoningTokens = num(usage.reasoningTokens)
  const turns = num(usage.turns)
  const output = present([
    tokensOut !== undefined
      ? `${tokensOut} tokens out${reasoningTokens !== undefined ? ` (${reasoningTokens} reasoning)` : ""}`
      : undefined,
    turns !== undefined ? `${turns} ${turns === 1 ? "turn" : "turns"}` : undefined,
  ])
  if (output.length > 0) lines.push(`  output:   ${output.join(" · ")}`)

  const durationMs = num(usage.durationMs)
  const toolCalls = num(usage.toolCalls)
  const time = present([
    durationMs !== undefined ? `${formatDuration(durationMs)} inside turns` : undefined,
    toolCalls !== undefined ? `${toolCalls} tool ${toolCalls === 1 ? "call" : "calls"}` : undefined,
  ])
  if (time.length > 0) lines.push(`  time:     ${time.join(" · ")}`)

  return lines.join("\n") + "\n"
}
