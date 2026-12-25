import { describe, it, expect, vi, beforeEach } from "vitest"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildContextCheckpoint,
  checkpointTaskState,
  persistCheckpoint,
  renderCheckpointPrompt,
} from "../lifecycle/context-checkpoint.js"
import { buildAutoCompactResumePrompt } from "../automation/auto-compact.js"
import { boundaryMeta, buildAppBoundary } from "../apps/boundary.js"
import { extractGoal } from "../lifecycle/checkpoint-extract.js"
import type { SessionDescriptor } from "../sessions/sessions.js"

vi.mock("../transcripts/transcript-export.js", () => ({
  exportDaemonEventsSession: vi.fn(),
  renderMarkdown: vi.fn((session: { messages: unknown[] }) =>
    session.messages.map((m: unknown) => JSON.stringify(m)).join("\n"),
  ),
}))

import { exportDaemonEventsSession } from "../transcripts/transcript-export.js"

const baseDesc = (overrides?: Partial<SessionDescriptor>): SessionDescriptor => ({
  id: "sess_test",
  kind: "agent-cli",
  workspaceSlug: "ws",
  command: "claude",
  pid: 123,
  status: "running",
  startedAt: new Date().toISOString(),
  title: "Implement feature",
  model: "claude-sonnet-5",
  effort: "high",
  harness: "claude-code",
  posture: "default",
  contextProfile: "full",
  cwd: "/tmp/repo",
  contextSize: 1000,
  contextUsed: 750,
  contextContinuity: {
    mode: "auto",
    warnAtPct: 55,
    compactAtPct: 65,
    continueFreshAtPct: 75,
    hardStopAtPct: 90,
    goal: true,
    plan: true,
    decisions: true,
    changedFiles: true,
    gitStatus: true,
    tests: true,
    errors: true,
    risks: true,
    nextStep: true,
    config: true,
    label: "auto",
  },
  ...overrides,
} as SessionDescriptor)

beforeEach(() => {
  vi.mocked(exportDaemonEventsSession).mockResolvedValue({
    meta: {},
    messages: [
      { role: "user", text: "hello" },
      { role: "assistant", text: "hi" },
    ],
  })
})

describe("buildContextCheckpoint", () => {

  it("produces a checkpoint with all requested sections", async () => {
    const desc = baseDesc()
    const checkpoint = await buildContextCheckpoint(desc, { contextPct: 75 })
    expect(checkpoint.sourceSessionId).toBe("sess_test")
    expect(checkpoint.contextPct).toBe(75)
    expect(checkpoint.schemaVersion).toBe(1)
    expect(checkpoint.sections.goal).toBe("hello")
    expect(checkpoint.sections.config).toContain("claude-sonnet-5")
    expect(checkpoint.sections.gitStatus).toBeDefined()
    expect(checkpoint.recentDigest).toContain("hello")
  })

  it("has no git status for the session of an app", async () => {
    const meta = boundaryMeta(buildAppBoundary({ app: { appId: "@acme/app", dir: "/tmp/repo" } }))
    const checkpoint = await buildContextCheckpoint(baseDesc({ meta }), { contextPct: 75 })
    expect(checkpoint.sections.gitStatus).toBeUndefined()
    expect(checkpoint.sections.changedFiles).toEqual((await buildContextCheckpoint(baseDesc(), { contextPct: 75 })).sections.changedFiles)
  })

  it("references the original transcript path rather than embedding it", async () => {
    const desc = baseDesc()
    const checkpoint = await buildContextCheckpoint(desc, { contextPct: 75 })
    expect(checkpoint.originalTranscriptPath).toContain("sess_test")
    expect(checkpoint.originalTranscriptPath).toContain("events.jsonl")
  })

  it("caps each section to a bounded size", async () => {
    vi.mocked(exportDaemonEventsSession).mockResolvedValue({
      meta: {},
      messages: [{ role: "user", text: "x".repeat(5000) }],
    })
    const checkpoint = await buildContextCheckpoint(baseDesc(), { contextPct: 75 })
    expect((checkpoint.sections.goal ?? "").length).toBeLessThanOrEqual(1300)
    const long = baseDesc({ lastError: "e".repeat(5000) })
    const withLongError = await buildContextCheckpoint(long, { contextPct: 75 })
    expect((withLongError.sections.errors ?? "").length).toBeLessThanOrEqual(1300)
  })

  it("gracefully handles missing transcript", async () => {
    vi.mocked(exportDaemonEventsSession).mockRejectedValue(new Error("no file"))
    const desc = baseDesc()
    const checkpoint = await buildContextCheckpoint(desc, { contextPct: 75 })
    expect(checkpoint.recentDigest).toContain("no daemon transcript")
    // Falls back to the descriptor title; nothing else is invented.
    expect(checkpoint.sections.goal).toBe("Implement feature")
    expect(checkpoint.sections.decisions).toBeUndefined()
    expect(checkpoint.sections.nextStep).toBeUndefined()
    expect(checkpoint.sections.tests).toBe("no test run recorded")
  })

  it("passes untilSeq to the export and records it as cutoffSeq", async () => {
    vi.mocked(exportDaemonEventsSession).mockClear()
    const checkpoint = await buildContextCheckpoint(baseDesc(), { contextPct: 75, untilSeq: 42 })
    expect(checkpoint.cutoffSeq).toBe(42)
    expect(vi.mocked(exportDaemonEventsSession)).toHaveBeenCalledWith("sess_test", undefined, undefined, {
      untilSeq: 42,
    })
    // The digest and the sections only see the head of the transcript.
    expect(checkpoint.recentDigest).toContain("hello")
  })

  it("reads the whole transcript (no cutoffSeq) when untilSeq is omitted", async () => {
    vi.mocked(exportDaemonEventsSession).mockClear()
    const checkpoint = await buildContextCheckpoint(baseDesc(), { contextPct: 75 })
    expect(checkpoint.cutoffSeq).toBeUndefined()
    expect(vi.mocked(exportDaemonEventsSession)).toHaveBeenCalledWith("sess_test", undefined, undefined, {})
  })
})

describe("persistCheckpoint", () => {
  it("writes checkpoint JSON to disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ctx-checkpoint-"))
    const desc = baseDesc()
    const checkpoint = await buildContextCheckpoint(desc, { contextPct: 75, baseDir: dir })
    await persistCheckpoint(checkpoint)
    const written = JSON.parse(readFileSync(checkpoint.checkpointPath, "utf8"))
    expect(written.checkpointId).toBe(checkpoint.checkpointId)
    expect(written.sourceSessionId).toBe("sess_test")
  })
})

describe("renderCheckpointPrompt", () => {
  it("renders a framed prompt with sections and digest", async () => {
    const desc = baseDesc()
    const checkpoint = await buildContextCheckpoint(desc, { contextPct: 75 })
    const prompt = renderCheckpointPrompt(checkpoint)
    expect(prompt).toContain("[continued session")
    expect(prompt).toContain("sess_test")
    expect(prompt).toContain("## goal")
    expect(prompt).toContain("## Recent turns digest")
    expect(prompt).toContain("hello")
  })

  // A fresh continuation must not take the original prompt as a new order:
  // the Vibe loop replayed "call agent_start ..." on every hop.
  it("a finished source renders status DONE and the goal only as reference, never as an instruction", async () => {
    const checkpoint = await buildContextCheckpoint(baseDesc(), { contextPct: 88 })
    const done = {
      ...checkpoint,
      sections: {
        ...checkpoint.sections,
        goal: "Call agent_start to create a sub-session labelled X",
        nextStep: "Last agent message (no open tasks recorded):\nAll done.",
      },
    }
    expect(checkpointTaskState(done)).toBe("done")
    const prompt = renderCheckpointPrompt(done)
    expect(prompt).toContain("## status: DONE")
    expect(prompt).toContain("Do NOT run it again")
    expect(prompt).toContain("## goal (reference only")
    // The status comes before the original task text.
    expect(prompt.indexOf("## status: DONE")).toBeLessThan(prompt.indexOf("Call agent_start"))
    expect(prompt).toContain("never re-execute the original task")
  })

  it("an unfinished source renders status IN PROGRESS with the remaining work, goal still reference only", async () => {
    const checkpoint = await buildContextCheckpoint(baseDesc(), { contextPct: 88 })
    const open = {
      ...checkpoint,
      sections: { ...checkpoint.sections, nextStep: "Open tasks:\n- finish the review" },
    }
    expect(checkpointTaskState(open)).toBe("in-progress")
    const prompt = renderCheckpointPrompt(open)
    expect(prompt).toContain("## status: IN PROGRESS")
    expect(prompt).toContain("finish the review")
    expect(prompt).toContain("## goal (reference only")
  })

  // The automatic continuation path passes no `sources` and no handoff reply.
  // With no ledger consulted the state is unknown, which must not read as DONE.
  it("an automatic continuation (no sources, no reply) renders IN PROGRESS with the goal", async () => {
    vi.mocked(exportDaemonEventsSession).mockResolvedValue({
      meta: {},
      messages: [
        { role: "user", text: "Refactor the parser module" },
        { role: "assistant", text: "Working on the tokenizer now." },
      ],
    })
    const checkpoint = await buildContextCheckpoint(baseDesc(), { contextPct: 80 })
    expect(checkpointTaskState(checkpoint)).toBe("in-progress")
    const prompt = renderCheckpointPrompt(checkpoint)
    expect(prompt).toContain("## status: IN PROGRESS")
    expect(prompt).not.toContain("status: DONE")
    expect(prompt).toContain("Refactor the parser module")
  })

  it("a consulted, empty task ledger still proves DONE", async () => {
    const checkpoint = await buildContextCheckpoint(baseDesc(), {
      contextPct: 80,
      sources: { openTasks: () => [] },
    })
    expect(checkpointTaskState(checkpoint)).toBe("done")
    expect(renderCheckpointPrompt(checkpoint)).toContain("## status: DONE")
  })

  it("extractGoal does not treat a `## goals` heading as the goal section", () => {
    const text = "[continued session x]\n## goals\nnot this\n\n## goal (reference only: done)\nreal goal\n\n## other\nx"
    expect(extractGoal([{ role: "user", text }])).toBe("real goal")
  })

  describe("agent-manifest sessions", () => {
    const LAUNCH = "Triage the inbox and answer every customer politely."
    const bound = () => baseDesc({ meta: { agentManifestPath: "/ws/.agents/a/AGENT.md" } })
    const launched = (extra: { role: "user" | "assistant"; text: string }[] = []) =>
      vi.mocked(exportDaemonEventsSession).mockResolvedValue({
        meta: {},
        messages: [
          { role: "user", text: LAUNCH },
          { role: "assistant", text: "Replied to 3 tickets, the refund one is pending." },
          ...extra,
        ],
      })

    it("an automatic continuation does not carry the launch prompt as the goal", async () => {
      launched()
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, askSource: false })
      expect(checkpoint.sections.goal).not.toContain("Triage the inbox")
      expect(checkpoint.sections.goal).toContain("refund one is pending")
      const withTasks = await buildContextCheckpoint(bound(), {
        contextPct: 80,
        askSource: false,
        sources: {
          openTasks: () => [{ taskId: "t1", title: "Finish refund ticket", status: "in_progress" }],
        },
      })
      expect(withTasks.sections.goal).toContain("Finish refund ticket")
      expect(withTasks.sections.goal).not.toContain("Triage the inbox")
    })

    it("uses the handoff answer when there is one", async () => {
      launched()
      const handoffAsker = async () =>
        JSON.stringify({ goal: "Close the refund ticket", decisions: [], openRisks: [] })
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, handoffAsker })
      expect(checkpoint.sections.goal).toBe("Close the refund ticket")
    })

    it("the compaction resume prompt has no launch prompt after Mission:", async () => {
      launched()
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, askSource: false })
      const prompt = buildAutoCompactResumePrompt({
        goal: checkpoint.sections.goal,
        transcriptPath: "/t/events.jsonl",
      })
      expect(prompt).toContain("Mission:")
      expect(prompt).not.toContain("Triage the inbox")
    })

    it("a first message that is a resume block stays the goal", async () => {
      const block = "[continued session x]\n## goal\nShip the report\n\n## plan\nx"
      vi.mocked(exportDaemonEventsSession).mockResolvedValue({
        meta: {},
        messages: [{ role: "user", text: block }, { role: "assistant", text: "ok" }],
      })
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, askSource: false })
      expect(checkpoint.sections.goal).toContain("Ship the report")
      expect(extractGoal([{ role: "user", text: "[resumed session — x" }], { agentBound: true })).toContain(
        "[resumed session",
      )
    })

    it("a restart handoff first message stays the goal and the digest", async () => {
      const frame =
        "[restart handoff — the session was relaunched. This is a structured handoff reconstructed from the daemon transcript.]\n"
      const block = `${frame}# checkpoint\n## goal\nShip the report\n\n## plan\nx\n\n## Most recent turns\nTURNMARK`
      vi.mocked(exportDaemonEventsSession).mockResolvedValue({
        meta: {},
        messages: [{ role: "user", text: block }, { role: "assistant", text: "ok" }],
      })
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, askSource: false })
      expect(checkpoint.sections.goal).toContain("Ship the report")
      expect(checkpoint.sections.goal).not.toContain("restart handoff")
      expect(checkpoint.recentDigest).toContain("TURNMARK")
      expect(extractGoal([{ role: "user", text: block }], { agentBound: true })).toBe("Ship the report")
    })

    it("the goal fallback has no next-step framing", async () => {
      launched()
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, askSource: false })
      expect(checkpoint.sections.goal).toBe("Replied to 3 tickets, the refund one is pending.")
      expect(checkpoint.sections.goal).not.toContain("Last agent message")
    })

    it("the goal falls back to the handoff next step when it has no goal", async () => {
      launched()
      const handoffAsker = async () =>
        JSON.stringify({ nextStep: "Answer the refund ticket", decisions: [], openRisks: [] })
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, handoffAsker })
      expect(checkpoint.sections.goal).toBe("Answer the refund ticket")
    })

    it("a plain-message session keeps the first message as the goal", async () => {
      launched()
      const checkpoint = await buildContextCheckpoint(baseDesc(), { contextPct: 80, askSource: false })
      expect(checkpoint.sections.goal).toBe(LAUNCH)
    })

    it("a role marker appears once in the successor context", async () => {
      const MARK = "zebrafinch"
      vi.mocked(exportDaemonEventsSession).mockResolvedValue({
        meta: {},
        messages: [
          { role: "user", text: `${LAUNCH} (role: ${MARK})` },
          { role: "assistant", text: "Working." },
        ],
      })
      const checkpoint = await buildContextCheckpoint(bound(), { contextPct: 80, askSource: false })
      const resume = buildAutoCompactResumePrompt({ goal: checkpoint.sections.goal, transcriptPath: "/t" })
      const manifestRole = `You are the inbox agent (${MARK}).`
      const successor = [manifestRole, renderCheckpointPrompt(checkpoint), resume].join("\n")
      expect(successor.split(MARK).length - 1).toBe(1)
    })
  })
})
