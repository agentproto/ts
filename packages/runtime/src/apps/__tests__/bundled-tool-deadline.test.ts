/**
 * An app's bundled TOOL.md runs through its CLI driver under one ceiling per
 * call. Reaching it stops the command and its children and raises a timeout;
 * a call that may detach into a background job is not cut, because nobody is
 * waiting on it any more (`runWithDetachMode`, tool-call detach) — and the app
 * call token is minted on that same raised ceiling, so the tool's own calls
 * are not refused mid-work.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { defineApp } from "@agentproto/app"
import { runBundledAppTool } from "../bundled-tool.js"
import { runWithDetachMode, DETACHABLE_CALL_TIMEOUT_MS } from "../../tool-jobs/detach-context.js"
import { APP_CALL_TOKEN_ENV, clearCallTokens, verifyCallToken } from "../../approvals/app-calls/tokens.js"

/** The script every case runs: optionally drops the call token in `tokenSink`,
 *  says one word on stderr, then answers on stdout after `ms`. */
function slowScript(args: { ms: number; tokenSink?: string }): string {
  const steps: string[] = []
  if (args.tokenSink !== undefined) {
    steps.push(
      `require("node:fs").writeFileSync(${JSON.stringify(args.tokenSink)}, String(process.env.${APP_CALL_TOKEN_ENV} ?? ""))`,
    )
  }
  steps.push(`process.stderr.write("working\\n")`)
  steps.push(`setTimeout(() => process.stdout.write("done"), ${args.ms})`)
  return steps.join("; ")
}

async function writeBundled(dir: string, kind: "tools" | "drivers", id: string, file: string, data: Record<string, unknown>) {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

async function buildSlowApp(dir: string, args: { timeoutMs: number; ms: number; tokenSink?: string }) {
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
      {
        tool: "slow",
        version: "*",
        metadata: { cli: { argv: ["-e", slowScript({ ms: args.ms, ...(args.tokenSink !== undefined ? { tokenSink: args.tokenSink } : {}) })] } },
      },
    ],
    metadata: {
      cli: {
        bin: process.execPath,
        // A driver receives the call token only when it asks for it by name.
        ...(args.tokenSink !== undefined ? { sandbox: { env: { pass: [APP_CALL_TOKEN_ENV] } } } : {}),
      },
    },
  })
}

/** The token the child wrote, once it is there (it writes it before it works). */
async function tokenWritten(path: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const token = await readFile(path, "utf8").catch(() => "")
    if (token !== "") return token
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`the child never wrote its call token to '${path}'`)
}

describe("runBundledAppTool — one ceiling per call, a background call keeps its own", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bundled-deadline-"))
  })
  afterEach(async () => {
    clearCallTokens()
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

  it("mints the call token on the ceiling the call really runs under, not on the contract's", async () => {
    // The bug this guards: the token used to be minted on `timeout_ms` while the
    // detachable path ran up to DETACHABLE_CALL_TIMEOUT_MS, so everything the tool did
    // after that first ceiling was refused with `app_call_expired`.
    const readExpiry = async (appDir: string, sink: string, detach: boolean): Promise<number> => {
      const call = () => runBundledAppTool(appDir, "slow", {})
      const pending = detach
        ? runWithDetachMode({ mode: "auto", signal: new AbortController().signal }, call)
        : call()
      // The token ends with the call, so it is read while the call is still working.
      const check = verifyCallToken(await tokenWritten(sink))
      expect(check.ok).toBe(true)
      await pending
      if (!check.ok) throw new Error(check.message)
      return check.grant.expiresAt - Date.now()
    }

    const plainDir = join(dir, "plain")
    const plainSink = join(dir, "plain.token")
    // A ceiling wide enough that node's own startup cannot eat it under a loaded batch:
    // what is measured here is the token's TTL, not how fast a child boots.
    await buildSlowApp(plainDir, { timeoutMs: 2_000, ms: 600, tokenSink: plainSink })
    const plainTtl = await readExpiry(plainDir, plainSink, false)

    const detachDir = join(dir, "detach")
    const detachSink = join(dir, "detach.token")
    await buildSlowApp(detachDir, { timeoutMs: 400, ms: 900, tokenSink: detachSink })
    const detachTtl = await readExpiry(detachDir, detachSink, true)

    expect(plainTtl).toBeLessThan(5_000)
    expect(detachTtl).toBeGreaterThan(60_000)
    expect(detachTtl).toBeLessThanOrEqual(DETACHABLE_CALL_TIMEOUT_MS)
  }, 30_000)
})
