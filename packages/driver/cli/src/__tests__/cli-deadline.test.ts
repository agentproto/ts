/**
 * One call, one deadline: a tool served by a CLI driver that never answers is
 * stopped at its ceiling, its whole process group with it, and its caller gets
 * an error it can act on — the tool, the delay, and the child's last words.
 * A tool that declares a longer ceiling is not cut, and neither is one whose
 * call is raised by the host (a background job).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { runTool, type ExecuteArgs } from "@agentproto/driver"
import { defineCliDriver, DEFAULT_CLI_CALL_TIMEOUT_MS } from "../index.js"

function tool(id: string, timeoutMs?: number) {
  return defineTool({
    id,
    description: "runs a node script",
    inputSchema: z.object({}),
    outputSchema: z.string(),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
}

/** A CLI driver whose one tool runs `script` through `node -e`, printing text. */
function driver(script: string, opts?: { timeoutOverrideMs?: number }) {
  return defineCliDriver({
    id: "node-cli",
    name: "node",
    description: "runs a script",
    kind: "cli",
    bin: process.execPath,
    ...(opts?.timeoutOverrideMs !== undefined ? { timeoutOverrideMs: opts.timeoutOverrideMs } : {}),
    implements: [
      {
        tool: "./tools/run-tool/TOOL.md",
        version: "^1",
        metadata: { cli: { argv: ["-e", script] } },
      },
    ],
  })
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cli-deadline-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("defineCliDriver — the call's ceiling", () => {
  it("stops the whole process group at the deadline and names the tool, the delay and the last output", async () => {
    const marker = join(dir, "survivor.txt")
    // The grandchild would land this file 2s after the call started: only a kill
    // that reaches the spawned child's whole process group prevents it.
    const script = `
      const { spawn } = require("node:child_process")
      spawn(process.execPath, ["-e", ${JSON.stringify(
        `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"), 2000)`,
      )}], { stdio: "ignore" })
      process.stderr.write("waiting on the network\\n")
      setTimeout(() => {}, 60000)
    `
    const started = Date.now()
    const failure = await runTool({ tool: tool("run-tool", 400), candidates: [driver(script)], input: {} }).catch(
      (err: Error) => err,
    )
    const elapsed = Date.now() - started

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("tool 'run-tool' timed out after 400 ms")
    expect((failure as Error).message).toContain("waiting on the network")
    expect(elapsed).toBeLessThan(4_000)

    await new Promise(resolve => setTimeout(resolve, 2_500))
    expect(existsSync(marker)).toBe(false)
  }, 20_000)

  it("keeps the last words a stopped child writes before the SIGKILL lands", async () => {
    const pidFile = join(dir, "late.pid")
    // The child survives SIGTERM, so it is still writing when the escalation comes 2 s
    // later: a burst first, then the line it dies on, ~100 ms before the SIGKILL. A call
    // that answers on the backstop timer instead of on the child's own exit destroys the
    // streams first and loses exactly the output the timeout message exists to show.
    const script = `
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      process.on("SIGTERM", () => {})
      process.stderr.write("ignoring SIGTERM\\n")
      setTimeout(() => {
        process.stderr.write("burst ".repeat(2000) + "\\n")
        process.stderr.write("final line before the kill\\n")
      }, 1900)
      setTimeout(() => {}, 60000)
    `
    const started = Date.now()
    const failure = await runTool({ tool: tool("run-tool", 300), candidates: [driver(script)], input: {} }).catch(
      (err: Error) => err,
    )
    const elapsed = Date.now() - started

    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("final line before the kill")
    // Answered by the child's exit after the escalation, not by the hard stop: the
    // backstop is deadline + SIGKILL grace + drain, and nothing here may reach it.
    expect(elapsed).toBeLessThan(300 + 2_000 + 1_800)

    const pid = Number(readFileSync(pidFile, "utf8"))
    expect(() => process.kill(pid, 0)).toThrow()
  }, 20_000)

  it("keeps its own diagnostic for a child that traps SIGTERM, and still kills it", async () => {
    const pidFile = join(dir, "child.pid")
    // `runTool` arms the same ceiling and aborts first; the child ignores SIGTERM, so
    // only SIGKILL stops it. What the caller must read is still the driver's report:
    // the tool, the delay and the child's last words — not the generic bound.
    const script = `
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      process.on("SIGTERM", () => {})
      process.stderr.write("ignoring SIGTERM\\n")
      setTimeout(() => {}, 60000)
    `
    const started = Date.now()
    const failure = await runTool({ tool: tool("run-tool", 300), candidates: [driver(script)], input: {} }).catch(
      (err: Error) => err,
    )
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("tool 'run-tool' timed out after 300 ms")
    expect((failure as Error).message).toContain("ignoring SIGTERM")
    expect(Date.now() - started).toBeLessThan(3_500)

    const pid = Number(readFileSync(pidFile, "utf8"))
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(() => process.kill(pid, 0)).toThrow()
  }, 20_000)

  it("does not cut a tool that declares a longer ceiling", async () => {
    const script = `setTimeout(() => { process.stdout.write("late but fine") }, 700)`
    const output = await runTool({ tool: tool("run-tool", 5_000), candidates: [driver(script)], input: {} })
    expect(output).toBe("late but fine")
  }, 20_000)

  it("applies no bound of its own when nobody declared one — only the driver's default", async () => {
    // A tool that declares no ceiling must not be cut by an invented 30 s. The driver's
    // own default (60 s) is the only clock, so a cancel is still a cancel, not a timeout.
    const controller = new AbortController()
    const script = `process.stderr.write("working\\n"); setTimeout(() => {}, 60000)`
    setTimeout(() => controller.abort(), 400)
    const failure = await runTool({
      tool: tool("run-tool"),
      candidates: [driver(script)],
      input: {},
      signal: controller.signal,
    }).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("upstream_error")
    expect((failure as Error).message).not.toContain("timed out")
  }, 20_000)

  it("reports a plain failure as one, not as a timeout", async () => {
    const failure = await runTool({
      tool: tool("run-tool", 5_000),
      candidates: [driver(`process.stderr.write("nope"); process.exit(3)`)],
      input: {},
    }).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("upstream_error")
    expect((failure as Error).message).toBe("nope")
  }, 20_000)
})

describe("defineCliDriver — a driver called outside runTool", () => {
  it("applies its own timeoutOverrideMs when the call carries no deadline", async () => {
    const provider = driver(`process.stderr.write("still here\\n"); setTimeout(() => {}, 60000)`, {
      timeoutOverrideMs: 300,
    })
    const execute = provider.execute["run-tool"] as (args: ExecuteArgs) => Promise<unknown>
    const started = Date.now()
    const failure = await execute({
      input: {},
      context: {},
      driverCtx: { secrets: {}, authState: "authed", providerId: provider.id, driverKind: "cli", implementsEntry: provider.implements[0]! },
      signal: new AbortController().signal,
    }).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("timed out after 300 ms")
    expect(Date.now() - started).toBeLessThan(4_000)
  }, 20_000)

  it("documents a default no shorter than the minute AIP-53 asks for", () => {
    expect(DEFAULT_CLI_CALL_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000)
  })

  it("keeps that default long enough that an undeclared call is never cut mid-work", () => {
    // The default is the only clock a call nobody bounded gets, and this driver
    // cannot see the work: a bundled tool, a tool `create_tool` generated and a
    // third-party tool all arrive with no `timeout_ms`, and AIP-53 forbids a
    // bundled id from declaring one in its APP.md. Anything shorter than the
    // order the host uses for an unbounded call would cut an install, a build or
    // a download that its author could not have asked more time for.
    expect(DEFAULT_CLI_CALL_TIMEOUT_MS).toBe(30 * 60_000)
  })

  it("names the declaration that lifts the ceiling when a call runs past it", async () => {
    const provider = driver(`process.stderr.write("indexing\\n"); setTimeout(() => {}, 60000)`)
    const execute = provider.execute["run-tool"] as (args: ExecuteArgs) => Promise<unknown>
    const failure = await execute({
      input: {},
      context: {},
      driverCtx: { secrets: {}, authState: "authed", providerId: provider.id, driverKind: "cli", implementsEntry: provider.implements[0]! },
      signal: new AbortController().signal,
      deadlineMs: 300,
    }).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    // An author whose tool is genuinely long must learn where to say so: the
    // error is the only place the operator sees, and it names the field.
    expect((failure as Error).message).toContain("declare 'timeout_ms' on the tool to let it run longer")
    expect((failure as Error).message).toContain("indexing")
  }, 20_000)

  it("is beaten by the ceiling a tool declares, even a short one", async () => {
    // The inverse of the default above: whoever knows the work bounds it, and the
    // declaration wins over this package's own clock.
    const failure = await runTool({
      tool: tool("run-tool", 300),
      candidates: [driver(`process.stderr.write("still here\\n"); setTimeout(() => {}, 60000)`)],
      input: {},
    }).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("timed out after 300 ms")
  }, 20_000)
})

describe("defineCliDriver — a cancel is not a timeout", () => {
  it("keeps reporting the stopped child the way it did before the deadline existed", async () => {
    const controller = new AbortController()
    const script = `setTimeout(() => {}, 60000)`
    setTimeout(() => controller.abort(), 100)
    const failure = await runTool({
      tool: tool("run-tool", 10_000),
      candidates: [driver(script)],
      input: {},
      signal: controller.signal,
    }).catch((err: Error) => err)
    expect((failure as Error & { code?: string }).code).toBe("upstream_error")
    expect((failure as Error).message).toContain("exit code")
  }, 20_000)
})
