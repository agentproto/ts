/**
 * Direct coverage for `commands/sessions/speed-report.ts`: the exact text
 * `agentproto sessions speed` prints, and that a category the daemon did not
 * measure is left out (or reads `n.d.`) instead of being invented as 0.
 */
import { describe, expect, it } from "vitest"
import { formatSpeedReport } from "../commands/sessions/speed-report.js"

describe("formatSpeedReport", () => {
  it("renders rates, walls, volumes and turn time for a timed session", () => {
    const out = formatSpeedReport("sess_abc", {
      sessionId: "sess_abc",
      model: "some-model",
      tokensOut: 5_890,
      reasoningTokens: 1_200,
      turns: 14,
      toolCalls: 42,
      durationMs: 415_000,
      speed: {
        outputTokensPerSec: 45.6,
        textTokensPerSec: 52.3,
        reasoningTokensPerSec: 12.4,
        genShare: 0.31,
        genWallMs: 130_000,
        textWallMs: 95_000,
        reasoningWallMs: 12_000,
        textCoverage: 0.87,
        reasoningCoverage: 0.9,
      },
    })
    expect(out).toBe(
      [
        "sess_abc  some-model",
        "  speed:    45.6 tok/s out · 52.3 tok/s text (87% covered) · 12.4 tok/s reasoning (90% covered) · 31% of turn time generating",
        "  walls:    2m10s generating · 1m35s in text · 12s in reasoning",
        "  output:   5890 tokens out (1200 reasoning) · 14 turns",
        "  time:     6m55s inside turns · 42 tool calls",
        "",
      ].join("\n"),
    )
  })

  it("says a session's turns were never timed, and drops the walls line", () => {
    const out = formatSpeedReport("sess_old", { sessionId: "sess_old", tokensOut: 900, turns: 3 })
    expect(out).toBe(
      [
        "sess_old",
        "  speed:    not measured (this session's turns were never timed, or its adapter reported no tokens)",
        "  output:   900 tokens out · 3 turns",
        "",
      ].join("\n"),
    )
  })

  it("reads n.d. for a rate that could not be derived, never 0", () => {
    const out = formatSpeedReport("sess_x", {
      sessionId: "sess_x",
      reasoningTokens: 400,
      speed: { outputTokensPerSec: 0, reasoningTokensPerSec: undefined, reasoningCoverage: 0 },
    })
    // A measured zero rate stays 0.0; the unmeasured reasoning rate is n.d.
    expect(out.split("\n")[1]).toBe(
      "  speed:    0.0 tok/s out · n.d. text · n.d. reasoning (0% covered)",
    )
    expect(out).not.toContain("walls:")
  })

  it("falls back to the requested id, and skips a line whose every field is absent", () => {
    const out = formatSpeedReport("name-or-id", {})
    expect(out).toBe(
      ["name-or-id", "  speed:    not measured (this session's turns were never timed, or its adapter reported no tokens)", ""].join(
        "\n",
      ),
    )
  })

  it("singularises one turn and one tool call", () => {
    const out = formatSpeedReport("s", { turns: 1, toolCalls: 1, durationMs: 1_000 })
    expect(out).toContain("  output:   1 turn")
    expect(out).toContain("  time:     1s inside turns · 1 tool call")
  })
})
