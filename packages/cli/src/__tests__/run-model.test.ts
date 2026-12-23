/**
 * `agentproto run --model` / `--effort` (issue #5).
 *
 * `run` is the natural one-shot verb but had no `--model` flag — picking a
 * model forced you onto `sessions start`, and passing `--model` threw a raw
 * parseArgs error instead of a friendly message. These pin that `--model` /
 * `--effort` now reach the driver as manifest `model`/`effort` options (the
 * same channel `agent_start` / `sessions start` use), and that an unknown
 * flag is reported cleanly with exit 2.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import type { AgentCliStartOptions } from "@agentproto/harness"

const startSpy = vi.fn<(opts?: AgentCliStartOptions) => Promise<unknown>>()

vi.mock("@agentproto/harness", () => ({
  createAgentCliRuntime: () => ({
    definition: { id: "fake" },
    start: (opts?: AgentCliStartOptions) => startSpy(opts),
  }),
}))

vi.mock("../registry/resolve.js", () => ({
  resolveAdapter: vi.fn(async (slug: string) => ({
    handle: {
      id: slug,
      bin: "fake",
      ...(slug === "no-axis-agent"
        ? { options: [{ id: "model", type: "string" }] }
        : {
            options: [
              { id: "model", type: "string" },
              {
                id: "effort",
                type: "enum",
                enum: ["low", "medium", "high", "xhigh", "max", "ultracode"],
              },
            ],
          }),
      ...(slug === "old-agent" ? { deprecated: { replacedBy: "new-agent" } } : {}),
    },
  })),
}))

// No piped stdin — force the `--prompt` path.
vi.mock("../util/stdin.js", () => ({
  readStdinIfPiped: vi.fn(async () => null),
}))

const { runRun } = await import("../commands/run.js")

/** A fake session whose one turn ends immediately. */
function fakeSession() {
  return {
    async *send() {
      yield { kind: "turn-end", reason: "completed" as const }
    },
    async close() {},
  }
}

/** A fake session that records exactly what was passed to `send()`. */
function recordingSession(sent: unknown[]) {
  return {
    async *send(message: unknown) {
      sent.push(message)
      yield { kind: "turn-end", reason: "completed" as const }
    },
    async close() {},
  }
}

describe("agentproto run — --model / --effort", () => {
  beforeEach(() => {
    startSpy.mockReset()
    startSpy.mockResolvedValue(fakeSession())
  })

  it("warns before launching a deprecated harness", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    try {
      expect(await runRun(["old-agent", "--prompt", "hi"])).toBe(0)
      expect(stderr).toHaveBeenCalledWith(
        'agentproto run: warning: harness "old-agent" is deprecated; use "new-agent" instead.\n',
      )
      expect(startSpy).toHaveBeenCalledOnce()
    } finally {
      stderr.mockRestore()
    }
  })

  it("threads --model and --effort through as config.options", async () => {
    const code = await runRun([
      "claude-code",
      "--model",
      "claude-opus-4-8",
      "--effort",
      "high",
      "--prompt",
      "hi",
    ])
    expect(code).toBe(0)
    const opts = startSpy.mock.calls[0]?.[0]
    expect(opts?.config?.options).toEqual({
      model: "claude-opus-4-8",
      effort: "high",
    })
  })

  it("fails clearly when --effort is pinned on a harness with no effort axis", async () => {
    const stderr: string[] = []
    const spy = vi
      .spyOn(process.stderr as any, "write")
      .mockImplementation((chunk: unknown) => {
        stderr.push(String(chunk))
        return true
      })
    const code = await runRun([
      "no-axis-agent",
      "--effort",
      "high",
      "--prompt",
      "hi",
    ])
    spy.mockRestore()
    expect(code).toBe(2)
    expect(stderr.join("")).toContain("declares no effort option")
    expect(startSpy).not.toHaveBeenCalled()
  })

  it("omits config entirely when neither --model nor --effort is given", async () => {
    const code = await runRun(["claude-code", "--prompt", "hi"])
    expect(code).toBe(0)
    const opts = startSpy.mock.calls[0]?.[0]
    expect(opts?.config).toBeUndefined()
  })

  it("wraps --prompt into a ContentBlock, not a bare string", async () => {
    // The ACP arm's `send(message)` expects a ContentBlock (or array of
    // them) — a bare string gets wrapped into `[promptArg]` on the wire,
    // an array containing a plain string, which claude-agent-acp rejects
    // with "Invalid params" (issue: `agentproto run claude-code --prompt
    // "kikoo"` failing outright). `sessions start` / `agent_start` already
    // wrap correctly (packages/runtime/src/sessions/sessions.ts); this pins `run`
    // doing the same.
    const sent: unknown[] = []
    startSpy.mockResolvedValue(recordingSession(sent))
    const code = await runRun(["claude-code", "--prompt", "kikoo"])
    expect(code).toBe(0)
    expect(sent).toEqual([{ type: "text", text: "kikoo" }])
  })

  it("reports an unknown flag with exit 2 instead of throwing", async () => {
    const stderr: string[] = []
    const spy = vi
      .spyOn(process.stderr as any, "write")
      .mockImplementation((chunk: unknown) => {
        stderr.push(String(chunk))
        return true
      })
    const code = await runRun(["claude-code", "--bogus", "--prompt", "hi"])
    spy.mockRestore()
    expect(code).toBe(2)
    expect(stderr.join("")).toContain("agentproto run:")
    expect(startSpy).not.toHaveBeenCalled()
  })
})
