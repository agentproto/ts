/**
 * An app's bundled TOOL.md runs through its CLI driver under one ceiling per
 * call. Reaching it stops the command and its children and raises a timeout;
 * a call that may detach into a background job is not cut, because nobody is
 * waiting on it any more (`runWithDetachMode`, tool-call detach).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { defineApp } from "@agentproto/app"
import { runBundledAppTool } from "../bundled-tool.js"
import { runWithDetachMode, DETACHABLE_CALL_TIMEOUT_MS } from "../../tool-jobs/detach-context.js"

/** The script every case runs: answers on stdout after `ms`. */
function slowScript(ms: number): string {
  return `process.stderr.write("working\\n"); setTimeout(() => process.stdout.write("done"), ${ms})`
}

async function writeBundled(dir: string, kind: "tools" | "drivers", id: string, file: string, data: Record<string, unknown>) {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

async function buildSlowApp(dir: string, args: { timeoutMs: number; ms: number }) {
  await defineApp({ id: "@test/slow", name: "Slow", ui: { html: "<html>slow</html>", title: "Slow" } }).emit(dir)
  await writeBundled(dir, "tools", "slow", "TOOL.md", {
    schema: "agentproto/tool/v1",
    id: "slow",
    name: "Slow",
    description: "Answers after a while.",
    version: "1.0.0",
    timeout_ms: args.timeoutMs,
  })
  await writeBundled(dir, "drivers", "slow-cli", "DRIVER.md", {
    schema: "agentproto/driver/v1",
    id: "slow-cli",
    name: "Slow CLI Driver",
    description: "Runs a node script.",
    version: "1.0.0",
    kind: "cli",
    implements: [
      { tool: "slow", version: "*", metadata: { cli: { argv: ["-e", slowScript(args.ms)] } } },
    ],
    metadata: { cli: { bin: process.execPath } },
  })
}

describe("runBundledAppTool — one ceiling per call, a background call keeps its own", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bundled-deadline-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("stops a call that runs past its contract's timeout_ms, naming the tool and the delay", async () => {
    await buildSlowApp(dir, { timeoutMs: 400, ms: 5_000 })
    const failure = await runBundledAppTool(dir, "slow", {}).catch((err: Error) => err)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error & { code?: string }).code).toBe("timeout")
    expect((failure as Error).message).toContain("tool 'slow' timed out after 400 ms")
    expect((failure as Error).message).toContain("working")
  }, 20_000)

  it("does not cut that same call when it may detach into a background job", async () => {
    await buildSlowApp(dir, { timeoutMs: 400, ms: 900 })
    const controller = new AbortController()
    const output = await runWithDetachMode({ mode: "auto", signal: controller.signal }, () =>
      runBundledAppTool(dir, "slow", {}),
    )
    expect(output).toEqual({ found: true, output: "done" })
    // The bound is the one a detached call gets everywhere else, not "no bound".
    expect(DETACHABLE_CALL_TIMEOUT_MS).toBeGreaterThan(900)
  }, 20_000)
})
