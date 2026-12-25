/**
 * `agentproto app setup`: usage errors are refused locally (exit 2), the flags
 * become the exact input `app_setup_run` takes, and the exit code follows the
 * app's readiness.
 */

import { describe, it, expect, afterEach, vi } from "vitest"
import { parseSetupRunInput } from "@agentproto/runtime/app-setup-input"
import { runAppSetupCommand, type DaemonCall } from "../commands/app-setup.js"

afterEach(() => {
  vi.restoreAllMocks()
})

async function run(args: string[], reply?: { code: number; texts: string[] }) {
  const err: string[] = []
  const out: string[] = []
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => (err.push(String(c)), true))
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => (out.push(String(c)), true))
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  const call: DaemonCall = async (_verb, tool, a) => {
    calls.push({ tool, args: a })
    return reply ?? { code: 0, texts: [JSON.stringify({ state: "ready" })] }
  }
  const code = await runAppSetupCommand(args, call)
  return { code, err: err.join(""), out: out.join(""), calls }
}

describe("agentproto app setup", () => {
  it("sends the flags as the tool's input", async () => {
    const r = await run(["@example/demo-app", "--only", "a", "--only", "b", "--force", "--yes", "--answer", "a=x", "--answer", "b=true", "--decline", "c", "--allow-setup-cmd", "--dry-run"])
    expect(r.code).toBe(0)
    expect(r.calls).toEqual([
      {
        tool: "app_setup_run",
        args: { appId: "@example/demo-app", only: ["a", "b"], force: true, dryRun: true, yes: true, answers: { a: "x", b: "true" }, decline: ["c"], allowSetupCmd: true },
      },
    ])
    // Whatever the command sends, the tool's own contract accepts.
    expect(parseSetupRunInput(r.calls[0]!.args).ok).toBe(true)
  })

  it("exits 1 while setup is still required, 0 once ready", async () => {
    expect((await run(["@example/demo-app"], { code: 0, texts: [JSON.stringify({ state: "required" })] })).code).toBe(1)
    expect((await run(["@example/demo-app"])).code).toBe(0)
  })

  it("passes a daemon failure through", async () => {
    expect((await run(["@example/demo-app"], { code: 1, texts: [] })).code).toBe(1)
  })

  it("refuses locally what the tool refuses: no appId, an unknown flag, a malformed answer", async () => {
    for (const args of [[], ["@example/demo-app", "--surprise"], ["@example/demo-app", "--answer", "novalue"], ["a", "b"]]) {
      const r = await run(args)
      expect(r.code, args.join(" ")).toBe(2)
      expect(r.calls).toEqual([])
    }
  })
})
