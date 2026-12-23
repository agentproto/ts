/**
 * A harness that spawns and then never answers must not hold `start()`
 * forever, and must not leave anything running. Real processes throughout: the
 * stub starts a grandchild (the stand-in for a CLI blocked on a command it
 * runs at startup), which a signal to the direct child alone would orphan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAgentCliRuntime } from "../define-agent-cli.js"
import { agentCliFrontmatterSchema } from "../schema.js"
import { DEFAULT_START_TIMEOUT_MS, HarnessStartTimeoutError } from "../start-timeout.js"
import type { AgentCliDefinition } from "../types.js"

// With REFUSE it answers every request with an error and stays alive.
// Answers `initialize` and `session/new` only when ANSWER is set, and never a
// prompt. Writes both pids once the grandchild runs.
const STUB = `
const { spawn } = require("node:child_process")
const { writeFileSync } = require("node:fs")
const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
writeFileSync(process.env.PID_FILE, JSON.stringify([process.pid, kid.pid]))
console.error("fetching updates from origin")
let buf = ""
process.stdin.on("data", chunk => {
  if (!process.env.ANSWER) return
  buf += chunk
  for (let nl; (nl = buf.indexOf("\\n")) >= 0; ) {
    const msg = JSON.parse(buf.slice(0, nl))
    buf = buf.slice(nl + 1)
    if (process.env.REFUSE) {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "refused by stub" } }))
      continue
    }
    const result =
      msg.method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} }
      : msg.method === "session/new" ? { sessionId: "stub-1" }
      : undefined
    if (result) console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }))
  }
})
setInterval(() => {}, 1000)
`

let dir: string
let pidFile: string
let release: ReturnType<typeof vi.fn>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-start-timeout-"))
  pidFile = join(dir, "pids.json")
  writeFileSync(join(dir, "stub.cjs"), STUB)
  release = vi.fn(async () => {})
})

afterEach(() => {
  for (const pid of pids()) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // gone, the expected case
    }
  }
  rmSync(dir, { recursive: true, force: true })
})

function pids(): number[] {
  return existsSync(pidFile) ? (JSON.parse(readFileSync(pidFile, "utf8")) as number[]) : []
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function stub(extra: Partial<AgentCliDefinition> = {}): AgentCliDefinition {
  return {
    name: "stub",
    id: "stub",
    description: "never answers",
    version: "0.1.0",
    bin: "node",
    bin_args: [join(dir, "stub.cjs")],
    install: [{ method: "npm", package: "stub", global: true }],
    version_check: { cmd: "node --version", parse: "(.*)", range: "*", timeout_ms: 5000 },
    sandbox: "in-process",
    protocol: "acp",
    stateHome: { env: "STUB_HOME", defaultDir: ".stub-harness-test", isolate: "always", release },
    ...extra,
  } as unknown as AgentCliDefinition
}

async function failure(start: Promise<unknown>): Promise<Error> {
  return start.then(
    () => {
      throw new Error("start() resolved")
    },
    (err: Error) => err,
  )
}

async function expectNothingLeft(): Promise<void> {
  expect(pids()).toHaveLength(2)
  await vi.waitFor(() => expect(pids().filter(alive)).toEqual([]), 2000)
}

describe.skipIf(process.platform === "win32")("start time limit", () => {
  it("rejects a silent harness, stops its grandchild and releases the state home", async () => {
    const err = await failure(
      createAgentCliRuntime(stub()).start({ cwd: dir, env: { PID_FILE: pidFile }, startTimeoutMs: 1500 }),
    )
    expect(err.message).toContain("agent-cli 'stub': start timed out after 1500ms")
    expect(err.message).toContain("the protocol handshake")
    expect(err.message).toContain("fetching updates from origin")
    expect(err.cause).toBeInstanceOf(HarnessStartTimeoutError)
    expect(release).toHaveBeenCalledTimes(1)
    await expectNothingLeft()
  }, 15_000)

  it("uses the manifest's session.start_timeout_ms when the caller sets none", async () => {
    const err = await failure(
      createAgentCliRuntime(stub({ session: { start_timeout_ms: 1200 } })).start({
        cwd: dir,
        env: { PID_FILE: pidFile },
      }),
    )
    expect(err.message).toContain("timed out after 1200ms")
    await expectNothingLeft()
  }, 15_000)

  it("bounds the /model control turn, even when a failed switch is tolerated", async () => {
    const err = await failure(
      createAgentCliRuntime(
        stub({
          models: { apply: "command" },
          options: [{ id: "model", type: "string", description: "model" }],
        } as unknown as Partial<AgentCliDefinition>),
      ).start({
        cwd: dir,
        env: { PID_FILE: pidFile, ANSWER: "1" },
        config: { options: { model: "some-model" } },
        startTimeoutMs: 2000,
      }),
    )
    expect(err.message).toContain("timed out after 2000ms waiting for the '/model some-model' turn")
    expect(release).toHaveBeenCalledTimes(1)
    await expectNothingLeft()
  }, 15_000)

  it("lets the caller's startTimeoutMs win over the manifest", async () => {
    const err = await failure(
      createAgentCliRuntime(stub({ session: { start_timeout_ms: 60_000 } })).start({
        cwd: dir,
        env: { PID_FILE: pidFile },
        startTimeoutMs: 1300,
      }),
    )
    expect(err.message).toContain("timed out after 1300ms")
    await expectNothingLeft()
  }, 15_000)

  it("stops the grandchild too when the harness refuses the handshake", async () => {
    const err = await failure(
      createAgentCliRuntime(stub()).start({
        cwd: dir,
        env: { PID_FILE: pidFile, ANSWER: "1", REFUSE: "1" },
      }),
    )
    expect(err.message).toContain("refused by stub")
    expect(release).toHaveBeenCalledTimes(1)
    await expectNothingLeft()
  }, 15_000)

  it.each([0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])(
    "refuses startTimeoutMs %s before spawning anything",
    async startTimeoutMs => {
      const err = await failure(createAgentCliRuntime(stub()).start({ cwd: dir, env: { PID_FILE: pidFile }, startTimeoutMs }))
      expect(err).toBeInstanceOf(RangeError)
      expect(pids()).toEqual([])
    },
  )

  it("leaves a harness that answers in time running", async () => {
    const session = await createAgentCliRuntime(stub()).start({
      cwd: dir,
      env: { PID_FILE: pidFile, ANSWER: "1" },
      startTimeoutMs: 5000,
    })
    expect(session.sessionId).toBe("stub-1")
    expect(pids().every(alive)).toBe(true)
    await session.close()
    await expectNothingLeft()
  }, 15_000)
})

describe("session.start_timeout_ms", () => {
  const session = agentCliFrontmatterSchema.shape.session

  it("is accepted from one second up and has no schema default", () => {
    expect(session.parse({ start_timeout_ms: 1000 })).toMatchObject({ start_timeout_ms: 1000 })
    expect(session.safeParse({ start_timeout_ms: 999 }).success).toBe(false)
    expect(session.parse({})).not.toHaveProperty("start_timeout_ms")
    expect(DEFAULT_START_TIMEOUT_MS).toBe(300_000)
  })
})
