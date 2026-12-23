/**
 * Session rows recorded on a harness agentproto has since removed (the Gemini
 * CLI): they still load, list and read, and reviving one is refused with a
 * message naming the replacement instead of starting anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionsRegistry, type AgentSessionResumer, type SessionsRegistry } from "../sessions.js"

describe.each(["gemini", "gemini-cli"])("a stored session on the removed harness %s", slug => {
  let tmp: string
  let reg: SessionsRegistry
  const resumer = vi.fn<AgentSessionResumer>(async () => null)

  beforeEach(() => {
    resumer.mockClear()
    tmp = mkdtempSync(join(tmpdir(), "removed-harness-"))
    const persistPath = join(tmp, "sessions.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-07-23T00:00:00Z",
        sessions: [
          {
            id: "sess_old",
            kind: "agent-cli",
            workspaceSlug: "default",
            command: `${slug} (agent)`,
            pid: null,
            status: "running",
            busy: false,
            startedAt: "2026-07-23T00:00:00Z",
            adapterSlug: slug,
            adapterSessionId: "acp-old",
            cwd: tmp,
          },
        ],
      }),
    )
    reg = createSessionsRegistry({ persistPath, transcriptDir: join(tmp, "sessions"), resumeAgent: resumer })
  })

  afterEach(() => {
    reg.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  it("still lists and reads", () => {
    expect(reg.list().map(s => s.id)).toEqual(["sess_old"])
    expect(reg.get("sess_old")).toMatchObject({ adapterSlug: slug, command: `${slug} (agent)` })
  })

  it("refuses a prompt with the message, without starting the adapter", async () => {
    await expect(reg.sendPrompt("sess_old", "continue")).rejects.toThrow(
      `harness "${slug}" (the Gemini CLI) was removed from agentproto. Use harness "antigravity" instead.`,
    )
    expect(resumer).not.toHaveBeenCalled()
  })

  it("is skipped by the resume-on-boot pass", async () => {
    await expect(reg.resumeOnBoot("sess_old")).resolves.toEqual({ status: "skipped", reason: "not-resumable" })
    expect(resumer).not.toHaveBeenCalled()
  })
})
