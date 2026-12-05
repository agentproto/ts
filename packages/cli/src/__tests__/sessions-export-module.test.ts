/**
 * `agentproto sessions export` / `story` live in `commands/sessions/export.ts`
 * (moved out of `commands/sessions.ts`, which re-exports `renderStory`).
 * Direct tests of the pure story renderer; output read off the code.
 */
import { describe, it, expect } from "vitest"
import type { Story } from "@agentproto/runtime/session-story"
import { renderStory } from "../commands/sessions/export.js"
import * as sessions from "../commands/sessions.js"

describe("renderStory", () => {
  it("is re-exported unchanged from commands/sessions.ts", () => {
    expect(sessions.renderStory).toBe(renderStory)
  })

  it("empty story", () => {
    expect(renderStory({ chapters: [], steps: [] }, "sess_1", "claude-code", false)).toBe(
      "STORY sess_1 · claude-code\n\n(no steps — empty transcript)\n",
    )
  })

  it("chapters, step badges, timestamps, counts and facts (no colour)", () => {
    const story: Story = {
      chapters: [
        { id: "c1", title: "Setup", status: "done" },
        { id: "c2", title: "Fix", status: "cur" },
      ],
      steps: [
        { chap: "c1", kind: "user", ts: "10:00:00", sum: "asked", raw1: "", count: 1, facts: [], items: [] },
        { chap: "c1", kind: "bash", ts: "", sum: "ran tests", raw1: "", count: 3, facts: ["exit 0"], items: [] },
        { chap: "c2", kind: "text", ts: "", sum: "explained", raw1: "", count: 1, facts: [], items: [] },
      ],
    }
    expect(renderStory(story, "worker", "codex", false)).toBe(
      [
        "STORY worker · codex",
        "",
        "✓ Setup  →  ▸ Fix",
        "",
        "── Setup ──",
        "  10:00:00 [user] asked",
        "  [bash] ran tests ×3",
        "      exit 0",
        "── Fix ──",
        "  [note] explained",
        "",
      ].join("\n") + "\n",
    )
  })

  it("colours badges when asked", () => {
    const story: Story = {
      chapters: [{ id: "c1", title: "A", status: "cur" }],
      steps: [{ chap: "c1", kind: "edit", ts: "", sum: "s", raw1: "", count: 1, facts: [], items: [] }],
    }
    const out = renderStory(story, "x", "y", true)
    expect(out).toContain("\x1b[32m[edit]\x1b[0m s")
    expect(out).toContain("\x1b[36m▸\x1b[0m A")
  })
})
