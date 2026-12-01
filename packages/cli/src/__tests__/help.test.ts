/**
 * `agentproto help <tool>` reads the same `docs/mcp-tools/<tool>.md` files
 * the `tool_help` MCP tool serves (see `@agentproto/runtime`'s `tool-help.ts`)
 * — this test only exercises the CLI's own argv handling and output
 * shaping, not the doc content itself (covered in the runtime package).
 */

import { describe, it, expect, vi, afterEach } from "vitest"

import { runHelp } from "../commands/help.js"

async function capture(args: readonly string[]): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = []
  const err: string[] = []
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    out.push(typeof chunk === "string" ? chunk : String(chunk))
    return true
  }) as typeof process.stdout.write)
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    err.push(typeof chunk === "string" ? chunk : String(chunk))
    return true
  }) as typeof process.stderr.write)
  try {
    const code = await runHelp(args)
    return { out: out.join(""), err: err.join(""), code }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("runHelp", () => {
  it("prints the full agent_start doc", async () => {
    const { out, code } = await capture(["agent_start"])
    expect(code).toBe(0)
    expect(out).toContain("agent_start")
    expect(out).toContain("## worktree")
  })

  it("--topic prints just that section", async () => {
    const { out, code } = await capture(["agent_start", "--topic", "worktree"])
    expect(code).toBe(0)
    expect(out).toContain("## worktree")
    expect(out).not.toContain("## sandbox")
  })

  it("errors with a topic list for an unknown tool", async () => {
    const { err, code } = await capture(["not_a_real_tool"])
    expect(code).toBe(1)
    expect(err).toContain("not_a_real_tool")
  })

  it("prints the family doc for a tool with no long doc", async () => {
    const { out, code } = await capture(["desktop_conversation_create"])
    expect(code).toBe(0)
    expect(out).toContain("## Workflow")
    expect(out).toContain('"tool":"desktop_conversation_create"')
  })

  it("suggests at most ten names and points at ap-tool-index", async () => {
    const { err, code } = await capture(["session"])
    expect(code).toBe(1)
    expect(err).toContain("ap-tool-index")
    const list = /Close names: ([^.]*)\./.exec(err)?.[1]?.split(", ") ?? []
    expect(list.length).toBeLessThanOrEqual(10)
  })

  it("says a real tool has no doc yet, exit 0, no suggestions", async () => {
    const { out, err, code } = await capture(["telegram_bot_token_status"])
    expect(code).toBe(0)
    expect(err).toBe("")
    expect(out).toContain("has no help doc yet")
    expect(out).not.toContain("Close names")
  })

  it("--topic selects a section of the family doc", async () => {
    const { out, code } = await capture(["desktop_conversation_create", "--topic", "Examples"])
    expect(code).toBe(0)
    expect(out).toContain("## Examples")
    expect(out).not.toContain("## Workflow")
  })

  it("with no args prints usage", async () => {
    const { out, code } = await capture([])
    expect(code).toBe(0)
    expect(out).toContain("agentproto help <tool>")
  })
})
